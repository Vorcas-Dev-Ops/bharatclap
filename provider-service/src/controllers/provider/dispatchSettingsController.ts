import { Request, Response } from 'express';
import { getDb } from '../../config/db';
import {
  invalidateSubscriptionEnforcementCache,
  invalidateDispatchConfigCache,
} from '../../utils/dispatchExpiry';
import { withTransaction } from '@bharatclap/shared';
import {
  SUBSCRIPTION_ENFORCEMENT,
  DEFAULT_DAILY_BOOKING_LIMIT,
  DEFAULT_DISPATCH_WEIGHTS,
  DEFAULT_NEW_PARTNER_BOOST,
  normalizeNewPartnerBoost,
  type SubscriptionEnforcementState,
} from '@bharatclap/shared';

export const DEFAULT_SETTINGS = {
  // ── The D12 weight set ───────────────────────────────────────────────
  // The five required signals (distance, rating, acceptance rate, load
  // balancing, review volume) carry 90 % of the score. They sum to 100.
  distanceWeight: DEFAULT_DISPATCH_WEIGHTS.distanceWeight,
  ratingWeight: DEFAULT_DISPATCH_WEIGHTS.ratingWeight,
  acceptanceRateWeight: DEFAULT_DISPATCH_WEIGHTS.acceptanceRateWeight,
  loadBalancingWeight: DEFAULT_DISPATCH_WEIGHTS.loadBalancingWeight,
  reviewVolumeWeight: DEFAULT_DISPATCH_WEIGHTS.reviewVolumeWeight,
  recencyWeight: DEFAULT_DISPATCH_WEIGHTS.recencyWeight,
  priorityPackageWeight: DEFAULT_DISPATCH_WEIGHTS.priorityPackageWeight,
  // ── The daily booking quota (D5) ─────────────────────────────────────
  // Replaces the dead `maxJobsPerDay` knob (nothing read it, its default was
  // 20, and its admin label already said "Max Jobs Per Day Per Provider").
  // There is now exactly ONE daily-limit concept in the system.
  dailyBookingLimit: DEFAULT_DAILY_BOOKING_LIMIT,
  // ── The ranking kill switch (D13) ───────────────────────────────────
  dispatchRankingEnabled: true,
  // ── The Bayesian priors (D9 / D10) ──────────────────────────────────
  ratingPriorMean: 4.0,
  ratingPriorStrength: 10,
  acceptancePriorRate: 0.7,
  acceptancePriorStrength: 10,
  maxConcurrentJobs: 3,
  responseTimeoutSeconds: 600,
  dispatchRadiusMeters: 10000,
  subscriptionEligibilityEnforcement: SUBSCRIPTION_ENFORCEMENT.ACTIVE,
  // ── The New Partner Boost ──────────────────────────────────────────────
  // A flat ranking bonus for partners with few GENUINE completed-job reviews.
  // It lives inside the score, so it never bypasses an eligibility rule.
  newPartnerBoost: normalizeNewPartnerBoost(DEFAULT_NEW_PARTNER_BOOST),
};

/**
 * Keys managed by the generic settings endpoint. Each key that actually
 * changes gets its own audit row, so the trail names exactly what moved.
 *
 * `subscriptionEligibilityEnforcement` is deliberately NOT in this list: it
 * has its own endpoint with its own audit actions, and it must not be
 * reachable through the generic settings save.
 */
const AUDITED_SETTING_KEYS = [
  'distanceWeight',
  'ratingWeight',
  'acceptanceRateWeight',
  'loadBalancingWeight',
  'reviewVolumeWeight',
  'recencyWeight',
  'priorityPackageWeight',
  'dailyBookingLimit',
  'dispatchRankingEnabled',
  'ratingPriorMean',
  'ratingPriorStrength',
  'acceptancePriorRate',
  'acceptancePriorStrength',
  'maxConcurrentJobs',
  'responseTimeoutSeconds',
  'dispatchRadiusMeters',
  'newPartnerBoost',
] as const;

/** A weight or a limit must never be negative. */
const clampWeight = (value: unknown, fallback: number): number => {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(100, Math.round(n)));
};

/** The daily limit is a whole number of bookings. */
const clampDailyLimit = (value: unknown, fallback: number): number => {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.floor(n));
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Only a real UUID is stored in the UUID audit column; anything else is null. */
const asUuid = (value: unknown): string | null =>
  typeof value === 'string' && UUID_RE.test(value) ? value : null;

/** Read the acting admin off the request without depending on the Express typing. */
const readActor = (req: Request): { id: string | null; email: string | null } => {
  const user = (req as unknown as { user?: { id?: string; _id?: string; email?: string } }).user;
  return {
    id: asUuid(user?._id || user?.id),
    email: typeof user?.email === 'string' ? user.email : null,
  };
};

const readReason = (req: Request): string | null => {
  const reason = (req as unknown as { body?: { reason?: unknown } }).body?.reason;
  return typeof reason === 'string' && reason.trim().length > 0 ? reason.trim() : null;
};

/**
 * Write one audit row. `oldValue` / `newValue` are JSON-encoded on the way in
 * so a numeric weight and a string state share the same JSONB columns.
 */
const writeAuditRow = async (
  client: { query: (text: string, values?: any[]) => Promise<any> },
  opts: {
    settingKey: string;
    oldValue: unknown;
    newValue: unknown;
    action: string;
    performedBy: string | null;
    performedByEmail: string | null;
    reason: string | null;
  }
): Promise<void> => {
  await client.query(
    `INSERT INTO provider.dispatch_settings_audit_logs
       (setting_key, old_value, new_value, action, performed_by, performed_by_email, reason)
     VALUES ($1, $2::jsonb, $3::jsonb, $4, $5, $6, $7)`,
    [
      opts.settingKey,
      JSON.stringify(opts.oldValue ?? null),
      JSON.stringify(opts.newValue ?? null),
      opts.action,
      opts.performedBy,
      opts.performedByEmail,
      opts.reason,
    ]
  );
};

export const getDispatchSettingsAdmin = async (req: Request, res: Response): Promise<void> => {
  try {
    const pool = getDb();
    const result = await pool.query(`SELECT settings FROM provider.dispatch_settings LIMIT 1`);
    if (result.rowCount === 0) {
      await pool.query(
        `INSERT INTO provider.dispatch_settings (settings) VALUES ($1)`,
        [JSON.stringify(DEFAULT_SETTINGS)]
      );
      res.json(DEFAULT_SETTINGS);
      return;
    }
    // The stored row is merged over the defaults, so a settings row that was
    // written before a key existed still exposes that key to the admin panel.
    res.json({ ...DEFAULT_SETTINGS, ...(result.rows[0].settings || {}) });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

export const updateDispatchSettingsAdmin = async (req: Request, res: Response): Promise<void> => {
  try {
    const {
      distanceWeight,
      ratingWeight,
      acceptanceRateWeight,
      loadBalancingWeight,
      reviewVolumeWeight,
      recencyWeight,
      priorityPackageWeight,
      dailyBookingLimit,
      dispatchRankingEnabled,
      ratingPriorMean,
      ratingPriorStrength,
      acceptancePriorRate,
      acceptancePriorStrength,
      maxConcurrentJobs,
      responseTimeoutSeconds,
      dispatchRadiusMeters,
      newPartnerBoost,
    } = req.body;

    const pool = getDb();
    const existing = await pool.query(`SELECT id, settings FROM provider.dispatch_settings LIMIT 1`);

    const storedSettings = existing.rows[0]?.settings || DEFAULT_SETTINGS;

    // The boost is normalised on the way IN and on the way OUT, so a stored
    // config that is merely out of canonical shape (band order, string
    // numbers) does not show up as a change on every save.
    const current = {
      ...storedSettings,
      newPartnerBoost: normalizeNewPartnerBoost(storedSettings.newPartnerBoost),
    };

    // `maxJobsPerDay` is dropped from the stored row: it is superseded by
    // `dailyBookingLimit`, and leaving two daily-limit knobs in place would
    // create two competing concepts (D5).
    const { maxJobsPerDay: _deadKnob, ...currentWithoutDeadKnob } = current as Record<string, any>;

    const newSettings = {
      ...currentWithoutDeadKnob,
      distanceWeight: clampWeight(distanceWeight, current.distanceWeight ?? DEFAULT_SETTINGS.distanceWeight),
      ratingWeight: clampWeight(ratingWeight, current.ratingWeight ?? DEFAULT_SETTINGS.ratingWeight),
      acceptanceRateWeight: clampWeight(
        acceptanceRateWeight,
        current.acceptanceRateWeight ?? DEFAULT_SETTINGS.acceptanceRateWeight
      ),
      loadBalancingWeight: clampWeight(
        loadBalancingWeight,
        current.loadBalancingWeight ?? DEFAULT_SETTINGS.loadBalancingWeight
      ),
      reviewVolumeWeight: clampWeight(
        reviewVolumeWeight,
        current.reviewVolumeWeight ?? DEFAULT_SETTINGS.reviewVolumeWeight
      ),
      recencyWeight: clampWeight(recencyWeight, current.recencyWeight ?? DEFAULT_SETTINGS.recencyWeight),
      priorityPackageWeight: clampWeight(
        priorityPackageWeight,
        current.priorityPackageWeight ?? DEFAULT_SETTINGS.priorityPackageWeight
      ),
      dailyBookingLimit: clampDailyLimit(
        dailyBookingLimit,
        current.dailyBookingLimit ?? DEFAULT_SETTINGS.dailyBookingLimit
      ),
      dispatchRankingEnabled:
        dispatchRankingEnabled === undefined
          ? (current.dispatchRankingEnabled ?? DEFAULT_SETTINGS.dispatchRankingEnabled)
          : dispatchRankingEnabled !== false,
      ratingPriorMean: Number(ratingPriorMean ?? current.ratingPriorMean ?? DEFAULT_SETTINGS.ratingPriorMean),
      ratingPriorStrength: Number(
        ratingPriorStrength ?? current.ratingPriorStrength ?? DEFAULT_SETTINGS.ratingPriorStrength
      ),
      acceptancePriorRate: Number(
        acceptancePriorRate ?? current.acceptancePriorRate ?? DEFAULT_SETTINGS.acceptancePriorRate
      ),
      acceptancePriorStrength: Number(
        acceptancePriorStrength ?? current.acceptancePriorStrength ?? DEFAULT_SETTINGS.acceptancePriorStrength
      ),
      maxConcurrentJobs: maxConcurrentJobs ?? current.maxConcurrentJobs ?? 3,
      responseTimeoutSeconds: responseTimeoutSeconds ?? current.responseTimeoutSeconds ?? 600,
      dispatchRadiusMeters: dispatchRadiusMeters ?? current.dispatchRadiusMeters ?? 10000,
      // The enforcement switch is owned by its own endpoint. It is carried
      // through untouched so a generic settings save can never change it.
      subscriptionEligibilityEnforcement:
        current.subscriptionEligibilityEnforcement ?? SUBSCRIPTION_ENFORCEMENT.ACTIVE,
      // The New Partner Boost bands. A body that omits the key keeps the
      // stored bands; a malformed body falls back to the documented defaults.
      newPartnerBoost: normalizeNewPartnerBoost(
        newPartnerBoost === undefined || newPartnerBoost === null
          ? current.newPartnerBoost
          : newPartnerBoost
      ),
    };

    const actor = readActor(req);
    const reason = readReason(req);

    const changedKeys = AUDITED_SETTING_KEYS.filter(
      (key) => JSON.stringify(current[key] ?? null) !== JSON.stringify(newSettings[key] ?? null)
    );

    // The settings row and its audit rows are written in one transaction, so
    // a setting can never move without its audit record.
    await withTransaction(pool, async (client) => {
      if (existing.rowCount && existing.rowCount > 0) {
        await client.query(
          `UPDATE provider.dispatch_settings
             SET settings = $1, updated_at = NOW()
           WHERE id = $2`,
          [JSON.stringify(newSettings), existing.rows[0].id]
        );
      } else {
        await client.query(
          `INSERT INTO provider.dispatch_settings (settings) VALUES ($1)`,
          [JSON.stringify(newSettings)]
        );
      }

      for (const key of changedKeys) {
        await writeAuditRow(client, {
          settingKey: key,
          oldValue: current[key] ?? null,
          newValue: newSettings[key] ?? null,
          action: 'DISPATCH_SETTINGS_UPDATED',
          performedBy: actor.id,
          performedByEmail: actor.email,
          reason,
        });
      }
    });

    // Drop the cached dispatch configuration so a new daily limit, a new
    // weight set or the ranking kill switch applies to the very next
    // dispatch instead of after the 60 second TTL.
    invalidateDispatchConfigCache();

    res.json({ success: true, settings: newSettings, changedKeys });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// ── Subscription eligibility enforcement (Pause / Resume) ───────────────
//
// The global switch that decides whether a provider's wallet must be able to
// cover the lead fee before they are offered a job.
//
//   ACTIVE (default) — enforcement on.
//   PAUSED           — the balance-vs-lead-fee gate is skipped.
//
// Pausing does NOT disable wallet accounting and does NOT lift an
// account-level freeze (is_wallet_blocked). It only skips the eligibility
// gate itself. Every change is written to the audit trail with the actor,
// the timestamp, the previous value and the new value.

const ENFORCEMENT_SETTING_KEY = 'subscriptionEligibilityEnforcement';

/**
 * Current enforcement state plus the recent changes for that setting.
 */
export const getSubscriptionEnforcementAdmin = async (req: Request, res: Response): Promise<void> => {
  try {
    const pool = getDb();
    const settingsRes = await pool.query(
      `SELECT settings, updated_at
         FROM provider.dispatch_settings
        ORDER BY created_at ASC
        LIMIT 1`
    );
    const row = settingsRes.rows[0];

    const auditRes = await pool.query(
      `SELECT id, setting_key, old_value, new_value, action,
              performed_by, performed_by_email, reason, created_at
         FROM provider.dispatch_settings_audit_logs
        WHERE setting_key = $1
        ORDER BY created_at DESC
        LIMIT 20`,
      [ENFORCEMENT_SETTING_KEY]
    );

    res.json({
      state: row?.settings?.[ENFORCEMENT_SETTING_KEY] ?? SUBSCRIPTION_ENFORCEMENT.ACTIVE,
      updatedAt: row?.updated_at ?? null,
      recentChanges: auditRes.rows,
    });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

/**
 * Pause or Resume subscription eligibility enforcement.
 *
 * Requires `providers:update` (enforced by the route guard) and records an
 * audit row for the change.
 */
export const setSubscriptionEnforcementAdmin = async (req: Request, res: Response): Promise<void> => {
  try {
    const rawState = (req as unknown as { body?: { state?: unknown } }).body?.state;
    const requested = typeof rawState === 'string' ? rawState.trim().toUpperCase() : '';

    // Strict validation: an unrecognised value must not be silently stored as
    // ACTIVE, because the caller would believe enforcement was changed.
    if (requested !== SUBSCRIPTION_ENFORCEMENT.ACTIVE && requested !== SUBSCRIPTION_ENFORCEMENT.PAUSED) {
      res.status(400).json({
        message: `state must be either '${SUBSCRIPTION_ENFORCEMENT.ACTIVE}' or '${SUBSCRIPTION_ENFORCEMENT.PAUSED}'`,
      });
      return;
    }
    const nextState = requested as SubscriptionEnforcementState;

    const pool = getDb();
    const existing = await pool.query(
      `SELECT id, settings FROM provider.dispatch_settings ORDER BY created_at ASC LIMIT 1`
    );
    const currentSettings = existing.rows[0]?.settings || {};
    const previousState: SubscriptionEnforcementState =
      currentSettings[ENFORCEMENT_SETTING_KEY] === SUBSCRIPTION_ENFORCEMENT.PAUSED
        ? SUBSCRIPTION_ENFORCEMENT.PAUSED
        : SUBSCRIPTION_ENFORCEMENT.ACTIVE;

    // Nothing to do — do not write a no-op audit row.
    if (previousState === nextState) {
      res.json({ success: true, state: previousState, changed: false });
      return;
    }

    const actor = readActor(req);
    const reason = readReason(req);
    const action =
      nextState === SUBSCRIPTION_ENFORCEMENT.PAUSED
        ? 'SUBSCRIPTION_ENFORCEMENT_PAUSED'
        : 'SUBSCRIPTION_ENFORCEMENT_RESUMED';

    await withTransaction(pool, async (client) => {
      if (existing.rows[0]?.id) {
        await client.query(
          `UPDATE provider.dispatch_settings
              SET settings = COALESCE(settings, '{}'::jsonb)
                            || jsonb_build_object($1::text, $2::text),
                  updated_at = NOW()
            WHERE id = $3`,
          [ENFORCEMENT_SETTING_KEY, nextState, existing.rows[0].id]
        );
      } else {
        await client.query(
          `INSERT INTO provider.dispatch_settings (settings)
           VALUES (jsonb_build_object($1::text, $2::text))`,
          [ENFORCEMENT_SETTING_KEY, nextState]
        );
      }

      await writeAuditRow(client, {
        settingKey: ENFORCEMENT_SETTING_KEY,
        oldValue: previousState,
        newValue: nextState,
        action,
        performedBy: actor.id,
        performedByEmail: actor.email,
        reason,
      });
    });

    // Drop the cached enforcement state so the change applies now instead of
    // after the reader's TTL.
    invalidateSubscriptionEnforcementCache();

    res.json({ success: true, state: nextState, previousState, changed: true });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

/**
 * Recent audit rows for every global dispatch setting.
 */
export const getDispatchSettingsAuditAdmin = async (req: Request, res: Response): Promise<void> => {
  try {
    const pool = getDb();
    const requestedLimit = Number((req as unknown as { query?: { limit?: string } }).query?.limit);
    const limit = Math.min(Number.isFinite(requestedLimit) && requestedLimit > 0 ? requestedLimit : 50, 200);

    const result = await pool.query(
      `SELECT id, setting_key, old_value, new_value, action,
              performed_by, performed_by_email, reason, created_at
         FROM provider.dispatch_settings_audit_logs
        ORDER BY created_at DESC
        LIMIT $1`,
      [limit]
    );

    res.json({ logs: result.rows });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};
