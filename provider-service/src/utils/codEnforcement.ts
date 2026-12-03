/**
 * COD Dues Enforcement
 *
 * Production state machine that manages a provider's lifecycle when they hold
 * un-deposited Cash-on-Delivery (COD) collections that belong to the platform.
 *
 * Transitions (per provider, driven by provider.cod_due_balance + pending COD
 * settlement age/count):
 *   NULL    -> warning      : outstanding dues exist, still inside grace. One gentle reminder.
 *   any     -> cod_overdue  : dues NOT cleared AND (oldest pending > OVERDUE_DAYS
 *                             OR pending order count > PENDING_ORDER_LIMIT).
 *                             Provider is SUSPENDED (providers.status = 'suspended',
 *                             which dispatch candidate selection + job acceptance already honor).
 *   cod_overdue -> (re-warn): suspension reached its expiry but dues still uncleared.
 *                             Stays suspended, timer + warning are re-armed (no silent auto-lift).
 *   cod_overdue -> NULL      : dues cleared (<= UNBLOCK_THRESHOLD). Reinstate immediately.
 *
 * Safety:
 *   - Never overrides an ADMIN block. If a provider is already status='blocked'/'suspended'
 *     without our 'cod_overdue' marker, we record the COD marker but leave status to admin,
 *     and reinstate ONLY when we are the one who suspended them.
 */
import { Pool } from 'pg';
import { sendProviderNotification } from './internalApi';

// Fixed business rules chosen for production: 1 day overdue OR more than 6 pending COD orders.
const OVERDUE_DAYS = 1;
const PENDING_ORDER_LIMIT = 6;

/**
 * Reconciliation tolerance only. Provider dues are collectible in full — a
 * non-zero threshold would let a partner owe money indefinitely, which is what
 * the old ₹2,000 default did. Values above ₹1 (sub-paisa rounding) are ignored
 * even if an older dispatch_settings row still carries one.
 */
const MAX_UNBLOCK_TOLERANCE = 1;

export interface CodEnforcementConfig {
  blockHours: number;        // suspension re-evaluation / re-warning cadence
  unblockThreshold: number;  // rounding tolerance at-or-below which dues count as "cleared" (never a credit line)
}

const DEFAULT_CONFIG: CodEnforcementConfig = { blockHours: 24, unblockThreshold: 0 };

const DAY_MS = 24 * 60 * 60 * 1000;

export const readCodEnforcementConfig = async (db: Pool): Promise<CodEnforcementConfig> => {
  try {
    const res = await db.query('SELECT settings FROM provider.dispatch_settings LIMIT 1');
    const cfg = res.rows[0]?.settings || {};
    const rawTolerance = typeof cfg.codUnblockThreshold === 'number' ? cfg.codUnblockThreshold : 0;
    if (rawTolerance > MAX_UNBLOCK_TOLERANCE) {
      console.warn(
        `[COD-ENFORCEMENT] Ignoring codUnblockThreshold=${rawTolerance} — dues are collectible in full (tolerance capped at ₹${MAX_UNBLOCK_TOLERANCE}).`
      );
    }
    return {
      blockHours: typeof cfg.codBlockHours === 'number' && cfg.codBlockHours > 0 ? cfg.codBlockHours : DEFAULT_CONFIG.blockHours,
      unblockThreshold: Math.min(Math.max(rawTolerance, 0), MAX_UNBLOCK_TOLERANCE),
    };
  } catch (_) {
    return DEFAULT_CONFIG;
  }
};

const rupee = (n: number) => `₹${Math.round(n).toLocaleString('en-IN')}`;

/**
 * Evaluate + enforce COD state for a single provider. Safe to call from the cron
 * sweep and from deposit/remit handlers (immediate reinstatement when dues clear).
 */
export const evaluateProviderCodState = async (
  db: Pool,
  providerId: string,
  cfg: CodEnforcementConfig = DEFAULT_CONFIG
): Promise<void> => {
  const now = new Date();

  const provRes = await db.query(
    `SELECT id, user_id, status, cod_due_balance, is_dispatch_blocked_by_cod,
            cod_block_reason, cod_blocked_until
     FROM provider.providers
     WHERE id = $1 AND deleted_at IS NULL
     FOR UPDATE`,
    [providerId]
  );
  const provider = provRes.rows[0];
  if (!provider) return;

  const aggRes = await db.query(
    `SELECT COUNT(*)::int AS pending_count, MIN(created_at) AS oldest_pending
     FROM provider.provider_settlements
     WHERE provider_id = $1 AND payment_type IN ('cod', 'provider_upi')
       AND status = 'cod_pending' AND cod_due_amount > 0`,
    [providerId]
  );
  const pendingCount: number = aggRes.rows[0]?.pending_count || 0;
  const oldestPending: Date | null = aggRes.rows[0]?.oldest_pending ? new Date(aggRes.rows[0].oldest_pending) : null;

  const balance = Number(provider.cod_due_balance) || 0;
  const cleared = balance <= cfg.unblockThreshold;
  const overdueByTime = !!oldestPending && (now.getTime() - oldestPending.getTime()) >= OVERDUE_DAYS * DAY_MS;
  const overdueByCount = pendingCount > PENDING_ORDER_LIMIT;
  const breach = !cleared && (overdueByTime || overdueByCount);

  const suspendedByCod = Boolean(provider.is_dispatch_blocked_by_cod) && provider.cod_block_reason === 'cod_overdue';
  const reason: string | null = provider.cod_block_reason;
  const userId = provider.user_id ? String(provider.user_id) : null;

  // ── Dues cleared → reinstate (if we suspended them) and reset markers ──────────
  if (cleared) {
    if (suspendedByCod) {
      await db.query(
        `UPDATE provider.providers
         SET status = 'active', is_dispatch_blocked_by_cod = FALSE,
             cod_block_reason = NULL, cod_blocked_until = NULL, updated_at = NOW()
         WHERE id = $1`,
        [providerId]
      );
      if (userId) {
        await sendProviderNotification(userId, 'Account Reinstated',
          `Thank you — your COD dues are cleared. Your account is active again and you will resume receiving jobs.`,
          'system_alert', { provider_id: providerId, action: 'cod_reinstated', amount: balance });
      }
    } else if (reason !== null) {
      await db.query(
        `UPDATE provider.providers SET cod_block_reason = NULL, updated_at = NOW() WHERE id = $1`,
        [providerId]
      );
    }
    return;
  }

  // ── Breach → suspend (transition once) or re-warn on expiry ────────────────────
  if (breach) {
    if (!suspendedByCod) {
      const until = new Date(now.getTime() + cfg.blockHours * 60 * 60 * 1000);
      // Don't flip an admin-imposed status; only set 'suspended' when currently active.
      const newStatus = provider.status === 'active' ? 'suspended' : provider.status;
      await db.query(
        `UPDATE provider.providers
         SET status = $2, is_dispatch_blocked_by_cod = TRUE,
             cod_block_reason = 'cod_overdue', cod_blocked_until = $3, updated_at = NOW()
         WHERE id = $1`,
        [providerId, newStatus, until]
      );
      if (userId) {
        await sendProviderNotification(userId, 'Account Suspended — COD Dues',
          `Your account has been temporarily suspended because ${rupee(balance)} of COD collections across ${pendingCount} order(s) remain un-deposited beyond the allowed period. Deposit at the nearest BharatClap Hub or remit online to reactivate instantly.`,
          'system_alert', { provider_id: providerId, action: 'cod_suspended', amount: balance, pending_count: pendingCount });
      }
    } else if (provider.cod_blocked_until && now.getTime() >= new Date(provider.cod_blocked_until).getTime()) {
      // Still suspended, expiry reached and dues NOT cleared → re-arm timer + re-warn (no auto-lift).
      const until = new Date(now.getTime() + cfg.blockHours * 60 * 60 * 1000);
      await db.query(
        `UPDATE provider.providers SET cod_blocked_until = $2, updated_at = NOW() WHERE id = $1`,
        [providerId, until]
      );
      if (userId) {
        await sendProviderNotification(userId, 'COD Dues Still Outstanding',
          `Your account remains suspended. ${rupee(balance)} of COD dues are still un-deposited. Please deposit or remit to reactivate.`,
          'system_alert', { provider_id: providerId, action: 'cod_rewarned', amount: balance, pending_count: pendingCount });
      }
    }
    return;
  }

  // ── Within grace but dues outstanding → gentle warning once (throttled by marker) ─
  if (!suspendedByCod && reason === null && provider.status === 'active' && (overdueByTime || overdueByCount || balance > 0)) {
    await db.query(
      `UPDATE provider.providers SET cod_block_reason = 'warning', updated_at = NOW() WHERE id = $1`,
      [providerId]
    );
    if (userId) {
      await sendProviderNotification(userId, 'COD Dues Reminder',
        `You have ${rupee(balance)} in un-deposited COD dues across ${pendingCount} order(s). Please deposit at the nearest BharatClap Hub or remit online to avoid account suspension.`,
        'system_alert', { provider_id: providerId, action: 'cod_warning', amount: balance, pending_count: pendingCount });
    }
  }
};

/**
 * Periodic sweep: evaluate every provider that currently holds COD exposure
 * (outstanding balance, pending COD settlements, or an existing COD block).
 */
export const runCodEnforcementSweep = async (db: Pool): Promise<{ evaluated: number; suspended: number }> => {
  const cfg = await readCodEnforcementConfig(db);

  const atRiskRes = await db.query(
    `SELECT p.id AS provider_id
     FROM provider.providers p
     LEFT JOIN (
       SELECT provider_id, COUNT(*) AS pending_count
       FROM provider.provider_settlements
       WHERE payment_type IN ('cod', 'provider_upi') AND status = 'cod_pending' AND cod_due_amount > 0
       GROUP BY provider_id
     ) agg ON agg.provider_id = p.id
     WHERE p.deleted_at IS NULL
       AND (p.cod_due_balance > 0 OR COALESCE(agg.pending_count, 0) > 0 OR p.is_dispatch_blocked_by_cod = TRUE)`
  );

  let suspended = 0;
  for (const row of atRiskRes.rows) {
    try {
      const before = await db.query(
        `SELECT is_dispatch_blocked_by_cod FROM provider.providers WHERE id = $1`,
        [row.provider_id]
      );
      await evaluateProviderCodState(db, String(row.provider_id), cfg);
      const after = await db.query(
        `SELECT is_dispatch_blocked_by_cod FROM provider.providers WHERE id = $1`,
        [row.provider_id]
      );
      if (!before.rows[0]?.is_dispatch_blocked_by_cod && after.rows[0]?.is_dispatch_blocked_by_cod) suspended++;
    } catch (e: any) {
      console.error(`[COD-ENFORCEMENT] provider ${row.provider_id} eval failed:`, e.message);
    }
  }

  return { evaluated: atRiskRes.rowCount || 0, suspended };
};
