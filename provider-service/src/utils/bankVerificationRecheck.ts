import { Pool } from 'pg';
import { getDb } from '../config/db';
import { razorpayXService, isRazorpayXConfigured } from '../services/razorpayXService';
import { applyValidationOutcome, recordValidationAttempt } from './bankVerification';
import { onboardMissingFundAccounts } from './bankOnboardingBackfill';
import { sendProviderNotification } from './internalApi';

/**
 * Re-checks bank-account verifications whose webhook never arrived (or was
 * missed while the service was down). Any provider still UNDER_REVIEW 30+
 * minutes after submitting bank details is polled directly:
 *  - validation was never triggered (no fav id)   -> re-trigger penny-drop
 *  - validation triggered but result missing      -> fetch it and apply verdict
 *
 * Re-triggering a penny-drop costs money and can fail permanently (closed
 * account, wrong IFSC), so attempts are metered: at most
 * MAX_VALIDATION_ATTEMPTS triggers, spaced by ATTEMPT_BACKOFF_MINUTES, and a
 * row that still has no verdict is flagged for manual attention and told to the
 * provider. Nothing is retried forever.
 *
 * Runs every 15 minutes; safe to run alongside the webhook because
 * applyValidationOutcome is idempotent.
 */

const CHECK_INTERVAL_MS = 15 * 60 * 1000; // 15 min
const STALE_AFTER_MIN = 30; // Razorpay penny-drop results arrive within minutes
const BATCH_LIMIT = 25;
// Session advisory-lock key so only one provider-service replica does the work.
const RECHECK_LOCK_KEY = 2080115; // "080" + "15" (minutes)

const MAX_VALIDATION_ATTEMPTS = 3;
// Wait before attempt #1, #2 and #3. The first lines up with STALE_AFTER_MIN.
const ATTEMPT_BACKOFF_MINUTES = [30, 120, 720];
// Grace after the final attempt for a webhook/poll to still land a verdict.
const CAP_RESOLVE_GRACE_HOURS = 12;
// A row parked UNDER_REVIEW this long is escalated even when polling it is free
// (a validation Razorpay never finishes must not be polled forever).
const STALE_ESCALATION_HOURS = (() => {
  const configured = Number(process.env.BANK_VALIDATION_STALE_HOURS);
  return Number.isFinite(configured) && configured > 0 ? configured : 72;
})();

/**
 * Every replica schedules the same tick; a PG session advisory lock makes only
 * the instance that grabs it first run the batch. The lock lives on a dedicated
 * client that is released back to the pool afterwards, so a crashed process
 * drops it with the session instead of blocking the job forever.
 */
const runRecheckOnOneInstanceOnly = async (): Promise<void> => {
  const client = await getDb().connect();
  try {
    const lockRes = await client.query('SELECT pg_try_advisory_lock($1) AS acquired', [RECHECK_LOCK_KEY]);
    if (!lockRes.rows[0]?.acquired) {
      console.log('[BANK_RECHECK] Another instance holds the recheck lock - skipping this tick.');
      return;
    }
    await recheckStuckBankVerifications();
  } finally {
    try {
      await client.query('SELECT pg_advisory_unlock($1)', [RECHECK_LOCK_KEY]);
    } catch {
      // session is going away; the lock dies with it
    }
    client.release();
  }
};

/**
 * Final stop of the retry ladder: rows that burned all attempts (plus a grace
 * window for a late verdict) or that have sat UNDER_REVIEW far too long are
 * flagged for an admin and told to the provider to re-enter bank details.
 * Flipping the flag is what makes the notification fire exactly once - only the
 * UPDATE that changed FALSE -> TRUE returns rows.
 */
const escalateStuckVerifications = async (pool: Pool): Promise<number> => {
  const res = await pool.query(
    `WITH candidates AS (
       SELECT p.id AS provider_id, p.user_id,
              (b.validation_attempt_count >= $1) AS attempts_exhausted,
              b.validation_attempt_count
       FROM provider.providers p
       JOIN provider.provider_bank_details b ON b.provider_id = p.id
       WHERE p.razorpay_account_status = 'UNDER_REVIEW'
         AND b.manual_attention_required = FALSE
         AND (
              (b.validation_attempt_count >= $1
               AND b.last_validation_attempt_at < NOW() - make_interval(hours => $2::int))
           OR COALESCE(b.details_changed_at, b.updated_at) < NOW() - make_interval(hours => $3::int)
         )
       ORDER BY COALESCE(b.details_changed_at, b.updated_at) ASC
       LIMIT $4
     ), flagged AS (
       UPDATE provider.provider_bank_details b
          SET manual_attention_required = TRUE,
              manual_attention_reason = CASE
                WHEN c.attempts_exhausted
                  THEN 'Stopped after ' || c.validation_attempt_count || ' automatic verification attempts; the bank never returned a result.'
                ELSE 'Bank verification stayed under review for over ' || $3 || ' hours.'
              END,
              updated_at = NOW()
         FROM candidates c
        WHERE b.provider_id = c.provider_id
       RETURNING b.provider_id, c.user_id, c.attempts_exhausted, b.manual_attention_reason
     )
     SELECT provider_id, user_id, attempts_exhausted, manual_attention_reason FROM flagged`,
    [MAX_VALIDATION_ATTEMPTS, CAP_RESOLVE_GRACE_HOURS, STALE_ESCALATION_HOURS, BATCH_LIMIT]
  );

  for (const row of res.rows) {
    console.warn(`[BANK_RECHECK] Provider ${row.provider_id} needs manual attention: ${row.manual_attention_reason}`);
    if (!row.user_id) continue;
    sendProviderNotification(
      String(row.user_id),
      'Bank account needs your attention',
      `${row.manual_attention_reason} Please re-enter your bank details in the app - payouts stay on hold until the account is verified.`,
      'payment_alert',
      { bank_manual_attention_required: true }
    ).catch(err => console.error('[BANK_RECHECK] Escalation notification failed:', err?.message));
  }

  return res.rowCount || 0;
};

export const recheckStuckBankVerifications = async (): Promise<{ checked: number; resolved: number; escalated: number; onboarded: number }> => {
  // Mock keys must never hit the live Razorpay API.
  if (razorpayXService.isMockMode()) return { checked: 0, resolved: 0, escalated: 0, onboarded: 0 };

  // Without a RazorpayX account number there is nothing to poll and no
  // penny-drop to trigger. Re-triggering anyway would burn the attempt ladder
  // and escalate a platform misconfiguration into a "your bank account is
  // wrong" message for the partner.
  if (!isRazorpayXConfigured('VALIDATION')) {
    console.warn(
      '[BANK_RECHECK] RazorpayX validation account_number is not configured — skipping this tick (no attempts are burned).'
    );
    return { checked: 0, resolved: 0, escalated: 0, onboarded: 0 };
  }

  const pool = getDb();

  // Partners who saved their bank details through PUT /api/providers/me own a
  // bank row but no fund account, so the poll below (which only looks at
  // UNDER_REVIEW rows) can never see them. They are onboarded first: the
  // missing contact + fund account are created and the account is parked in
  // UNDER_REVIEW, which puts it back on the ladder this job polls.
  const onboarding = await onboardMissingFundAccounts(pool);

  const res = await pool.query(
    `SELECT p.id, p.user_id, p.razorpay_fund_account_id,
            b.account_holder_name, b.status AS bank_status, b.razorpay_validation_id,
            b.validation_attempt_count
     FROM provider.providers p
     JOIN provider.provider_bank_details b ON b.provider_id = p.id
     WHERE p.razorpay_account_status = 'UNDER_REVIEW'
       AND b.manual_attention_required = FALSE
       AND COALESCE(b.details_changed_at, b.updated_at) < NOW() - make_interval(mins => $1::int)
       -- A row with a validation id is polled for free; a row without one pays a
       -- penny-drop, so it waits for its backoff step or the attempt cap.
       AND (
            b.razorpay_validation_id IS NOT NULL
         OR b.last_validation_attempt_at IS NULL
         OR b.last_validation_attempt_at < NOW() - make_interval(mins =>
              CASE b.validation_attempt_count
                WHEN 1 THEN $3::int
                WHEN 2 THEN $4::int
                ELSE $5::int
              END))
       ORDER BY COALESCE(b.details_changed_at, b.updated_at) ASC
       LIMIT $2`,
    [STALE_AFTER_MIN, BATCH_LIMIT,
      ATTEMPT_BACKOFF_MINUTES[1], ATTEMPT_BACKOFF_MINUTES[2], ATTEMPT_BACKOFF_MINUTES[0]]
  );

  let resolved = 0;
  for (const row of res.rows) {
    try {
      if (!row.razorpay_validation_id) {
        // The original validateFundAccount call failed before persisting an id
        // (or before the request went out) — re-trigger it now. Once the cap is
        // reached this branch stops firing and the escalation sweep takes over.
        if (!row.razorpay_fund_account_id) continue;
        if (Number(row.validation_attempt_count) >= MAX_VALIDATION_ATTEMPTS) continue;
        await recordValidationAttempt(pool, row.id);
        const trigger = await razorpayXService.validateFundAccount(row.razorpay_fund_account_id);
        if (trigger?.id) {
          await pool.query(
            `UPDATE provider.provider_bank_details
             SET razorpay_validation_id = $1, failure_reason = NULL, updated_at = NOW()
             WHERE provider_id = $2`,
            [trigger.id, row.id]
          );
          console.log(`[BANK_RECHECK] Re-triggered validation for provider ${row.id}: ${trigger.id} (attempt ${Number(row.validation_attempt_count) + 1}/${MAX_VALIDATION_ATTEMPTS})`);
        }
        continue;
      }

      const validation = await razorpayXService.getValidation(String(row.razorpay_validation_id));
      const status = String(validation?.status || '').toLowerCase();
      if (status === 'completed' || status === 'failed') {
        await applyValidationOutcome(pool, row, validation);
        resolved++;
      } else {
        // Still in-flight at Razorpay; next tick re-polls. updated_at bump keeps
        // ordering fair without clearing the UNDER_REVIEW anchor (details_changed_at).
        await pool.query(
          `UPDATE provider.provider_bank_details SET updated_at = NOW() WHERE provider_id = $1`,
          [row.id]
        );
      }
    } catch (err: any) {
      console.error(`[BANK_RECHECK] Provider ${row.id} failed:`, err?.response?.data?.error?.description || err.message);
    }
  }

  const escalated = await escalateStuckVerifications(pool);

  if (res.rowCount || escalated || onboarding.onboarded) {
    console.log(`[BANK_RECHECK] Checked ${res.rowCount} stuck verification(s), resolved ${resolved}, escalated ${escalated}, onboarded ${onboarding.onboarded}.`);
  }
  return {
    checked: res.rowCount || 0,
    resolved,
    escalated,
    onboarded: onboarding.onboarded,
  };
};

export const startBankVerificationRecheck = () => {
  // Kill-switch for deployments that want the job on a designated worker only.
  if (String(process.env.BANK_VERIFICATION_RECHECK_DISABLED || '').toLowerCase() === 'true') {
    console.log('[BANK_RECHECK] Disabled via BANK_VERIFICATION_RECHECK_DISABLED - this instance will not poll.');
    return;
  }

  // Give webhooks their chance first; then poll quarterly-ish.
  setTimeout(() => {
    runRecheckOnOneInstanceOnly().catch(err =>
      console.error('[BANK_RECHECK] Run failed:', err.message)
    );
    setInterval(() => {
      runRecheckOnOneInstanceOnly().catch(err =>
        console.error('[BANK_RECHECK] Run failed:', err.message)
      );
    }, CHECK_INTERVAL_MS);
  }, 60 * 1000);
};
