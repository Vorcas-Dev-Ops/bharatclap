import { Request, Response } from 'express';
import { getDb } from '../../config/db';
import { withTransaction } from '@bharatclap/shared';
import { sendProviderNotification } from '../../utils/internalApi';

/**
 * Per-partner dispatch eligibility pause.
 *
 * This is the partner-level counterpart of the GLOBAL subscription-eligibility
 * switch that migration 088 introduced (provider.dispatch_settings ->
 * 'subscriptionEligibilityEnforcement'). The two are independent:
 *
 *   * the global switch skips the wallet-balance-vs-lead-fee gate for everyone;
 *   * this flag removes ONE partner from every automatic dispatch tier.
 *
 * SCOPE — what a pause does and does not do:
 *
 *   does    stop new offers (every automatic tier), and
 *           make an already-outstanding offer unacceptable (stale offer);
 *   does NOT cancel an accepted booking, touch the wallet, a payout, a
 *           settlement, provider.status, access_status, kyc_status or the COD
 *           dispatch block, and does NOT remove app access.
 *
 * AUDIT — the flag write and the audit row are written in ONE transaction, so
 * a pause can never exist without its record. The audit row lives in
 * provider.subscription_audit_logs, which is append-only (migration 009
 * installs a BEFORE UPDATE OR DELETE trigger on it) and already scoped to one
 * provider. It carries the acting admin (performed_by), the timestamp
 * (created_at) and the reason.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Only a real UUID is stored in the UUID audit column; anything else is null. */
const asUuid = (value: unknown): string | null =>
  typeof value === 'string' && UUID_RE.test(value) ? value : null;

interface Actor {
  id: string | null;
  email: string | null;
}

/** Read the acting admin off the request without depending on the Express typing. */
const readActor = (req: Request): Actor => {
  const user = (req as unknown as { user?: { id?: string; _id?: string; email?: string } }).user;
  return {
    id: asUuid(user?._id || user?.id),
    email: typeof user?.email === 'string' ? user.email : null,
  };
};

export const DISPATCH_PAUSE_ACTION = {
  PAUSE: 'admin_dispatch_pause',
  RESUME: 'admin_dispatch_resume',
} as const;

/**
 * Current dispatch-pause state for one partner (or a short list of partners).
 *
 * GET /api/providers/admin/dispatch-paused
 * GET /api/providers/admin/:id/dispatch-pause
 */
export const getProviderDispatchPauseAdmin = async (req: Request, res: Response): Promise<void> => {
  try {
    const db = getDb();
    const providerId = (req.params as Record<string, string>).id;

    if (!providerId) {
      // List every paused partner — the admin "paused partners" filter.
      const listRes = await db.query(
        `SELECT id, user_id, provider_code, dispatch_paused, dispatch_paused_at,
                dispatch_paused_reason, dispatch_paused_by
           FROM provider.providers
          WHERE dispatch_paused = TRUE AND deleted_at IS NULL
          ORDER BY dispatch_paused_at DESC NULLS LAST
          LIMIT 200`
      );
      res.json({
        paused: listRes.rows.map((r: any) => ({
          provider_id: String(r.id),
          user_id: r.user_id ? String(r.user_id) : null,
          provider_code: r.provider_code || null,
          dispatch_paused: true,
          dispatch_paused_at: r.dispatch_paused_at,
          dispatch_paused_reason: r.dispatch_paused_reason,
          dispatch_paused_by: r.dispatch_paused_by,
        })),
      });
      return;
    }

    const rowRes = await db.query(
      `SELECT id, user_id, provider_code, dispatch_paused, dispatch_paused_at,
              dispatch_paused_reason, dispatch_paused_by
         FROM provider.providers
        WHERE (id = public.try_uuid($1) OR legacy_mongo_id = $1) AND deleted_at IS NULL
        LIMIT 1`,
      [providerId]
    );
    const row = rowRes.rows[0];
    if (!row) {
      res.status(404).json({ message: 'Provider not found' });
      return;
    }
    res.json({
      provider_id: String(row.id),
      user_id: row.user_id ? String(row.user_id) : null,
      provider_code: row.provider_code || null,
      dispatch_paused: Boolean(row.dispatch_paused),
      dispatch_paused_at: row.dispatch_paused_at,
      dispatch_paused_reason: row.dispatch_paused_reason,
      dispatch_paused_by: row.dispatch_paused_by,
    });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

/**
 * Pause or resume the dispatch eligibility of ONE partner.
 *
 * POST /api/providers/admin/:id/dispatch-pause
 * Body: { paused: boolean, reason: string }
 *
 * The reason is mandatory: the audit row has to explain why a partner was
 * taken out of dispatch (or put back in).
 */
export const setProviderDispatchPauseAdmin = async (req: Request, res: Response): Promise<void> => {
  try {
    const db = getDb();
    const providerId = (req.params as Record<string, string>).id;
    const body = (req.body || {}) as { paused?: unknown; reason?: unknown };

    if (typeof body.paused !== 'boolean') {
      res.status(400).json({ message: 'paused must be a boolean (true = pause, false = resume)' });
      return;
    }
    const nextPaused = body.paused;

    const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
    if (reason.length < 3) {
      res.status(400).json({ message: 'A reason (min 3 characters) is required for every pause / resume.' });
      return;
    }

    const currentRes = await db.query(
      `SELECT id, user_id, provider_code, dispatch_paused, dispatch_paused_at,
              dispatch_paused_reason
         FROM provider.providers
        WHERE (id = public.try_uuid($1) OR legacy_mongo_id = $1) AND deleted_at IS NULL
        LIMIT 1`,
      [providerId]
    );
    const current = currentRes.rows[0];
    if (!current) {
      res.status(404).json({ message: 'Provider not found' });
      return;
    }

    const wasPaused = Boolean(current.dispatch_paused);

    // Nothing to do — never write a no-op audit row.
    if (wasPaused === nextPaused) {
      res.json({
        success: true,
        changed: false,
        dispatch_paused: wasPaused,
        provider_id: String(current.id),
      });
      return;
    }

    const actor = readActor(req);
    const action = nextPaused ? DISPATCH_PAUSE_ACTION.PAUSE : DISPATCH_PAUSE_ACTION.RESUME;

    // Flag + audit row in one transaction: a pause without its record (or a
    // record without its pause) must not be possible.
    const updated = await withTransaction(db, async (client) => {
      const upd = await client.query(
        `UPDATE provider.providers
            SET dispatch_paused = $2,
                dispatch_paused_at = CASE WHEN $2::boolean THEN NOW() ELSE NULL END,
                dispatch_paused_reason = CASE WHEN $2::boolean THEN $3 ELSE NULL END,
                dispatch_paused_by = CASE WHEN $2::boolean THEN $4::uuid ELSE NULL END,
                updated_at = NOW()
          WHERE id = $1
          RETURNING id, user_id, provider_code, dispatch_paused, dispatch_paused_at,
                    dispatch_paused_reason, dispatch_paused_by`,
        [current.id, nextPaused, reason, actor.id]
      );

      const row = upd.rows[0];

      await client.query(
        `INSERT INTO provider.subscription_audit_logs (
           provider_id, action, old_value, new_value, performed_by
         ) VALUES ($1, $2, $3::jsonb, $4::jsonb, $5)`,
        [
          current.id,
          action,
          JSON.stringify({
            dispatch_paused: wasPaused,
            dispatch_paused_at: current.dispatch_paused_at,
            dispatch_paused_reason: current.dispatch_paused_reason,
          }),
          JSON.stringify({
            dispatch_paused: nextPaused,
            dispatch_paused_at: nextPaused ? new Date().toISOString() : null,
            dispatch_paused_reason: nextPaused ? reason : null,
            reason,
            scope: 'dispatch_eligibility_only',
            actor_email: actor.email,
          }),
          actor.id,
        ]
      );

      return row;
    });

    // Best effort partner notification: the pause is visible in the app, but
    // the app itself keeps working (existing bookings, wallet, payouts).
    const notifyUserId = updated?.user_id ? String(updated.user_id) : null;
    if (notifyUserId) {
      const title = nextPaused ? 'Dispatch paused by BharatClap' : 'Dispatch resumed';
      const message = nextPaused
        ? 'New job offers are paused for your account for now. Your existing bookings, earnings and wallet are unaffected.'
        : 'New job offers are active again for your account. Welcome back.';
      sendProviderNotification(notifyUserId, title, message, 'system_alert', {
        dispatch_paused: nextPaused,
        reason,
      }).catch((err: any) => console.error('[DISPATCH PAUSE] notification failed:', err?.message));
    }

    res.json({
      success: true,
      changed: true,
      dispatch_paused: nextPaused,
      previous_state: wasPaused,
      provider_id: String(updated?.id || current.id),
      provider: {
        id: String(updated?.id || current.id),
        dispatch_paused: nextPaused,
        dispatch_paused_at: updated?.dispatch_paused_at ?? null,
        dispatch_paused_reason: updated?.dispatch_paused_reason ?? null,
      },
    });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};