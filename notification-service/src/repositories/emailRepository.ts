import { getDb } from '../config/db';

/**
 * Persistence for outbound transactional email.
 *
 * Every email has exactly one row, keyed by an optional idempotency key. The
 * status transitions mirror migration 084 (queued → accepted | failed | skipped,
 * plus bounced/complained from a provider webhook). Like the OTP delivery table,
 * "accepted" means the provider took it, not that it reached the inbox.
 */

export type EmailDeliveryStatus =
  | 'queued'
  | 'accepted'
  | 'failed'
  | 'skipped'
  | 'bounced'
  | 'complained';

export interface QueueEmailInput {
  idempotencyKey?: string | null;
  to: string;
  from?: string | null;
  subject: string;
  templateKey?: string | null;
  metadata?: Record<string, any>;
}

export interface QueuedDelivery {
  id: string;
  /** false when an identical idempotency key already existed (duplicate). */
  isNew: boolean;
}

/** Empty string is normalised to null so keyless sends never collide. */
function normKey(key?: string | null): string | null {
  const k = (key || '').trim();
  return k ? k : null;
}

export const EmailRepository = {
  /**
   * Insert a 'queued' delivery, or return the existing one for the same
   * idempotency key. Returns isNew=false when a prior row won the race, which
   * is how the producer suppresses duplicate emails.
   */
  async recordQueued(input: QueueEmailInput): Promise<QueuedDelivery> {
    const key = normKey(input.idempotencyKey);
    const db = getDb();

    // ON CONFLICT DO NOTHING makes concurrent producers safe; we then read back
    // the winner either way so the caller always has a stable row id.
    const inserted = await db.query(
      `INSERT INTO notification.email_deliveries
         (idempotency_key, to_email, from_email, subject, template_key, status, metadata)
       VALUES ($1, $2, $3, $4, $5, 'queued', $6::jsonb)
       ON CONFLICT (idempotency_key) WHERE idempotency_key IS NOT NULL AND idempotency_key <> ''
       DO NOTHING
       RETURNING id`,
      [
        key,
        input.to,
        input.from ?? null,
        input.subject,
        input.templateKey ?? null,
        JSON.stringify(input.metadata || {}),
      ],
    );

    if (inserted.rows[0]) {
      return { id: inserted.rows[0].id, isNew: true };
    }

    const existing = await db.query(
      `SELECT id FROM notification.email_deliveries
        WHERE idempotency_key = $1
        ORDER BY created_at DESC LIMIT 1`,
      [key],
    );
    return { id: existing.rows[0]?.id, isNew: false };
  },

  async markAccepted(id: string, providerMessageId?: string | null): Promise<void> {
    await getDb().query(
      `UPDATE notification.email_deliveries
          SET status = 'accepted',
              provider_message_id = COALESCE($2, provider_message_id),
              sent_at = NOW(),
              delivered_at = NOW(),
              attempts = attempts + 1,
              last_error = NULL,
              updated_at = NOW()
        WHERE id = $1`,
      [id, providerMessageId ?? null],
    );
  },

  async markSkipped(id: string, reason: string): Promise<void> {
    await getDb().query(
      `UPDATE notification.email_deliveries
          SET status = 'skipped', last_error = $2, updated_at = NOW()
        WHERE id = $1`,
      [id, reason],
    );
  },

  /** A single failed attempt (job will be retried): bump attempts, stay queued. */
  async recordAttemptFailure(id: string, error: string, providerCode?: string | null): Promise<void> {
    await getDb().query(
      `UPDATE notification.email_deliveries
          SET attempts = attempts + 1, last_error = $2,
              provider_code = COALESCE($3, provider_code), updated_at = NOW()
        WHERE id = $1`,
      [id, error, providerCode ?? null],
    );
  },

  /** Terminal failure after all retries (lands in the BullMQ failed / DLQ set). */
  async markFailed(id: string, error: string, providerCode?: string | null): Promise<void> {
    await getDb().query(
      `UPDATE notification.email_deliveries
          SET status = 'failed', last_error = $2,
              provider_code = COALESCE($3, provider_code),
              failed_at = NOW(), updated_at = NOW()
        WHERE id = $1`,
      [id, error, providerCode ?? null],
    );
  },

  /** Provider webhook verdicts (bounce / complaint) — reputation signal. */
  async markWebhook(id: string, status: 'bounced' | 'complained'): Promise<void> {
    await getDb().query(
      `UPDATE notification.email_deliveries
          SET status = $2, updated_at = NOW() WHERE id = $1`,
      [id, status],
    );
  },

  async findByIdempotencyKey(key: string): Promise<any | null> {
    const k = normKey(key);
    if (!k) return null;
    const res = await getDb().query(
      `SELECT * FROM notification.email_deliveries WHERE idempotency_key = $1
        ORDER BY created_at DESC LIMIT 1`,
      [k],
    );
    return res.rows[0] || null;
  },

  /** Recent failed/stuck sends for the admin health surface. */
  async listStuck(limit = 50): Promise<any[]> {
    const res = await getDb().query(
      `SELECT id, to_email, subject, status, attempts, last_error, provider_message_id, created_at
         FROM notification.email_deliveries
        WHERE status IN ('queued', 'failed')
        ORDER BY created_at DESC LIMIT $1`,
      [Math.min(Number(limit) || 50, 200)],
    );
    return res.rows;
  },
};
