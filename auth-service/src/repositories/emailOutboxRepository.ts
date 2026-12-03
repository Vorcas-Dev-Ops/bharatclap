import { getDb } from '../config/db';

/**
 * Persistence for the auth-service transactional-email OUTBOX.
 *
 * This is the producer-side durability layer that closes the fire-and-forget
 * gap: an intended send is written here FIRST (surviving an auth-service
 * restart), then delivered to notification-service by the poller in
 * services/emailOutboxService.ts. It is deliberately the mirror of
 * notification.email_deliveries one hop earlier.
 */

export type EmailOutboxStatus = 'pending' | 'sent' | 'dead';

export interface EmailOutboxRow {
  id: string;
  idempotency_key: string | null;
  destination: string;
  payload: any;
  status: EmailOutboxStatus;
  attempts: number;
  max_attempts: number;
  last_error: string | null;
  next_attempt_at: string;
}

/** Empty string is normalised to NULL so keyless sends never collide. */
function normKey(key?: string | null): string | null {
  const k = (key || '').trim();
  return k ? k : null;
}

export const EmailOutboxRepository = {
  /**
   * Record an intended send. ON CONFLICT DO NOTHING makes a retried/duplicate
   * enqueue collapse onto the existing row instead of queueing a second email;
   * we then read the winner back so the caller always has a stable row + status.
   * Returns isNew=false (and the existing row) when the key already existed.
   */
  async enqueue(input: {
    idempotencyKey?: string | null;
    destination?: string;
    payload: Record<string, any>;
  }): Promise<{ row: EmailOutboxRow; isNew: boolean }> {
    const key = normKey(input.idempotencyKey);
    const db = getDb();

    const inserted = await db.query(
      `INSERT INTO auth.email_outbox (idempotency_key, destination, payload, status)
       VALUES ($1, $2, $3::jsonb, 'pending')
       ON CONFLICT (idempotency_key) WHERE idempotency_key IS NOT NULL AND idempotency_key <> ''
       DO NOTHING
       RETURNING *`,
      [key, input.destination || '/api/notifications/email', JSON.stringify(input.payload)],
    );

    if (inserted.rows[0]) {
      return { row: inserted.rows[0] as EmailOutboxRow, isNew: true };
    }

    // Duplicate: return the existing row. If it is already 'sent' the caller
    // must not re-dispatch; if still 'pending' the poller owns the retry.
    const existing = await db.query(
      `SELECT * FROM auth.email_outbox
        WHERE idempotency_key = $1
        ORDER BY created_at DESC LIMIT 1`,
      [key],
    );
    return { row: existing.rows[0] as EmailOutboxRow, isNew: false };
  },

  /** Pending rows whose backoff window has elapsed, oldest first. */
  async listDue(limit = 25): Promise<EmailOutboxRow[]> {
    const res = await getDb().query(
      `SELECT * FROM auth.email_outbox
        WHERE status = 'pending' AND next_attempt_at <= NOW()
        ORDER BY next_attempt_at ASC
        LIMIT $1`,
      [Math.min(Number(limit) || 25, 100)],
    );
    return res.rows as EmailOutboxRow[];
  },

  async markSent(id: string): Promise<void> {
    await getDb().query(
      `UPDATE auth.email_outbox
          SET status = 'sent', sent_at = NOW(), attempts = attempts + 1,
              last_error = NULL, updated_at = NOW()
        WHERE id = $1`,
      [id],
    );
  },

  /**
   * Record a failed attempt: bump attempts, store the error, and reschedule at
   * next_attempt_at. The caller decides the jittered backoff window; when
   * attempts reach max_attempts the row becomes 'dead' (operator surface).
   */
  async markFailure(id: string, error: string, nextAttemptAt: Date, dead: boolean): Promise<void> {
    await getDb().query(
      `UPDATE auth.email_outbox
          SET status = $2, attempts = attempts + 1, last_error = $3,
              next_attempt_at = $4, updated_at = NOW()
        WHERE id = $1`,
      [id, dead ? 'dead' : 'pending', error, nextAttemptAt],
    );
  },
};
