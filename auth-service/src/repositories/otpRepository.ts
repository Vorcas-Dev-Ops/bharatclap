import { Pool, PoolClient } from 'pg';
import { getDb } from '../config/db';
import { withTransaction } from '@bharatclap/shared';
import { safeEqualHex } from '../utils/otpHash';

export interface OtpChallengeRecord {
  id: string;
  identifier: string;
  purpose: string;
  otp_hash: string;
  role: string;
  status: 'active' | 'consumed' | 'locked';
  attempts: number;
  consumed_at?: Date | null;
  locked_at?: Date | null;
  expires_at: Date;
  created_at: Date;
  delivery_channel?: 'sms' | 'email' | null;
  delivery_status?: 'pending' | 'accepted' | 'failed' | 'skipped';
  delivery_provider_id?: string | null;
  delivery_provider_code?: string | null;
  delivery_error?: string | null;
  delivery_attempts?: number;
  delivered_at?: Date | null;
  correlation_id?: string | null;
}

export class OtpRepository {
  private static get pool(): Pool {
    return getDb();
  }

  static async createChallenge(data: {
    identifier: string;
    purpose?: string;
    otpHash: string;
    role?: string;
    expiresAt: Date;
    correlationId?: string | null;
  }): Promise<OtpChallengeRecord> {
    const purpose = data.purpose || 'LOGIN_REGISTRATION';
    // Consume any existing active challenge for this identifier + purpose.
    // The superseded challenge is scrubbed as well: its code is dead the moment
    // the new challenge exists, so keeping the hash would only widen the window
    // in which it can be recovered offline.
    await this.pool.query(
      `UPDATE auth.otp_challenges
       SET status = 'consumed', consumed_at = NOW(), otp_hash = NULL
       WHERE identifier = $1 AND purpose = $2 AND status = 'active'`,
      [data.identifier, purpose]
    );

    const res = await this.pool.query(
      `INSERT INTO auth.otp_challenges (
        identifier, purpose, otp_hash, role, status, expires_at, correlation_id
      ) VALUES ($1, $2, $3, $4, 'active', $5, $6)
      RETURNING *`,
      [
        data.identifier,
        purpose,
        data.otpHash,
        data.role || 'customer',
        data.expiresAt,
        data.correlationId ?? null,
      ]
    );
    return res.rows[0];
  }

  static async findActive(identifier: string, purpose: string = 'LOGIN_REGISTRATION'): Promise<OtpChallengeRecord | null> {
    const res = await this.pool.query(
      `SELECT * FROM auth.otp_challenges
       WHERE identifier = $1
         AND purpose = $2
         AND status = 'active'
         AND expires_at > NOW()
       ORDER BY created_at DESC
       LIMIT 1`,
      [identifier, purpose]
    );
    return res.rows[0] || null;
  }

  static async findLatest(identifier: string, purpose: string = 'LOGIN_REGISTRATION'): Promise<OtpChallengeRecord | null> {
    const res = await this.pool.query(
      `SELECT * FROM auth.otp_challenges
       WHERE identifier = $1
         AND purpose = $2
       ORDER BY created_at DESC
       LIMIT 1`,
      [identifier, purpose]
    );
    return res.rows[0] || null;
  }

  /**
   * Record a failed attempt. The hash is scrubbed the moment the challenge
   * locks: a locked challenge can never be verified again, so its code is
   * already worthless and leaving the hash behind would only give someone who
   * holds the row something to recover offline.
   */
  static async incrementAttempts(id: string, maxAttempts: number = 5): Promise<number> {
    const res = await this.pool.query(
      `UPDATE auth.otp_challenges
       SET attempts = attempts + 1,
           otp_hash = CASE WHEN attempts + 1 >= $2 THEN NULL ELSE otp_hash END
       WHERE id = public.try_uuid($1)
       RETURNING attempts`,
      [id, maxAttempts]
    );
    return res.rows[0]?.attempts ?? 0;
  }

  /**
   * Consume a challenge after a successful verification.
   *
   * The hash is scrubbed in the same statement: once the code has been used
   * there is nothing left to protect, and a spent code that can still be
   * recovered offline is a code an attacker can replay against any flow that
   * only checks the hash.
   */
  static async consume(id: string): Promise<void> {
    await this.pool.query(
      `UPDATE auth.otp_challenges
       SET status = 'consumed', consumed_at = NOW(), otp_hash = NULL
       WHERE id = public.try_uuid($1)`,
      [id]
    );
  }

  static async lock(id: string): Promise<void> {
    await this.pool.query(
      `UPDATE auth.otp_challenges
       SET status = 'locked', locked_at = NOW(), otp_hash = NULL
       WHERE id = public.try_uuid($1)`,
      [id]
    );
  }

  /**
   * Deletion OTPs authorize a destructive workflow, so comparison, attempt
   * accounting and consumption must be one serialized operation. The row lock
   * prevents two concurrent correct requests from both consuming the challenge.
   */
  static async consumeDeletionChallenge(
    identifier: string,
    submittedHash: string,
    maxAttempts: number = 5,
    client?: PoolClient
  ): Promise<{ status: 'consumed' | 'invalid' | 'locked' | 'expired' | 'not_found'; challengeId?: string }> {
    const consume = async (db: Pool | PoolClient) => {
      const res = await db.query(
        `SELECT id, otp_hash, attempts, status, expires_at
         FROM auth.otp_challenges
         WHERE identifier = $1 AND purpose = 'ACCOUNT_DELETION'
         ORDER BY created_at DESC
         LIMIT 1
         FOR UPDATE`,
        [identifier]
      );
      const row = res.rows[0];
      if (!row) return { status: 'not_found' as const };
      if (row.status === 'locked') {
        await db.query(`UPDATE auth.otp_challenges SET otp_hash = NULL WHERE id = $1`, [row.id]);
        return { status: 'locked' as const, challengeId: row.id };
      }
      if (row.status !== 'active') return { status: 'not_found' as const, challengeId: row.id };
      if (new Date(row.expires_at).getTime() <= Date.now()) {
        // Expired: the code can never be accepted again, so the hash goes too.
        await db.query(`UPDATE auth.otp_challenges SET otp_hash = NULL WHERE id = $1`, [row.id]);
        return { status: 'expired' as const, challengeId: row.id };
      }

      if (!safeEqualHex(String(row.otp_hash), submittedHash)) {
        const attempts = Number(row.attempts || 0) + 1;
        const locked = attempts >= maxAttempts;
        await db.query(
          `UPDATE auth.otp_challenges
           SET attempts = $2,
               status = CASE WHEN $3 THEN 'locked' ELSE status END,
               locked_at = CASE WHEN $3 THEN NOW() ELSE locked_at END,
               otp_hash = CASE WHEN $3 THEN NULL ELSE otp_hash END
           WHERE id = $1`,
          [row.id, attempts, locked]
        );
        return { status: locked ? 'locked' as const : 'invalid' as const, challengeId: row.id };
      }

      const consumed = await db.query(
        `UPDATE auth.otp_challenges
         SET status = 'consumed', consumed_at = NOW(), otp_hash = NULL
         WHERE id = $1 AND status = 'active' AND expires_at > NOW()
         RETURNING id`,
        [row.id]
      );
      return consumed.rowCount
        ? { status: 'consumed' as const, challengeId: row.id }
        : { status: 'expired' as const, challengeId: row.id };
    };

    return client ? consume(client) : withTransaction(getDb(), consume);
  }

  /**
   * Record what the provider finally said about delivering this challenge.
   *
   * Best-effort by design: a failed write must never turn into a failed OTP
   * request, so errors are reported to the caller rather than thrown into the
   * HTTP path. The delivery accounting is worth a log line, not a 500.
   */
  static async recordDelivery(data: {
    id: string;
    channel: 'sms' | 'email';
    status: 'pending' | 'accepted' | 'failed' | 'skipped';
    providerRequestId?: string | null;
    providerCode?: string | null;
    error?: string | null;
    attempts: number;
  }): Promise<boolean> {
    const res = await this.pool.query(
      // $3 is used twice (assignment and the delivered_at guard), so it is cast
      // identically at both sites: "inconsistent types deduced for parameter"
      // is a hard error, and an UPDATE that never ran is exactly the silence we
      // are trying to get rid of.
      `UPDATE auth.otp_challenges
          SET delivery_channel       = $2,
              delivery_status        = $3::text,
              delivery_provider_id   = $4,
              delivery_provider_code = $5,
              delivery_error         = $6,
              delivery_attempts      = $7,
              delivered_at           = CASE WHEN $3::text = 'accepted' THEN NOW() ELSE delivered_at END
        WHERE id = public.try_uuid($1)`,
      [
        data.id,
        data.channel,
        data.status,
        data.providerRequestId ?? null,
        data.providerCode ?? null,
        // Bound the column: a provider HTML error page must not bloat the row.
        data.error ? String(data.error).slice(0, 500) : null,
        data.attempts,
      ]
    );
    return res.rowCount ? res.rowCount > 0 : false;
  }

  /**
   * Read path for the admin OTP audit log. Returns one row per issued challenge
   * with the delivery trace, newest first, server-side paginated.
   *
   * SECURITY: the column list is explicit and deliberately OMITS otp_hash, so a
   * hash (or any derivable code) can never reach the audit serializer or the
   * browser even by accident. The identifier is returned raw here and masked at
   * the service layer, because search must match against the underlying value.
   */
  static async listForAudit(options: {
    page: number;
    limit: number;
    audience?: string;
    purpose?: string;
    status?: string;
    channel?: string;
    deliveryStatus?: string;
    from?: string;
    to?: string;
    search?: string;
  }): Promise<{ rows: OtpChallengeRecord[]; total: number }> {
    const conditions: string[] = ['1 = 1'];
    const values: any[] = [];
    const add = (clause: string, value: any) => {
      values.push(value);
      conditions.push(clause.replace('?', `$${values.length}`));
    };

    if (options.audience) add('role = ?', options.audience);
    if (options.purpose) add('purpose = ?', options.purpose);
    if (options.status) add('status = ?', options.status);
    if (options.channel) add('delivery_channel = ?', options.channel);
    if (options.deliveryStatus) add('delivery_status = ?', options.deliveryStatus);
    if (options.from) add('created_at >= ?::timestamptz', options.from);
    if (options.to) add('created_at <= ?::timestamptz', options.to);
    if (options.search) {
      // Match the underlying identifier OR a safe reference (provider request
      // id / correlation id). Results are masked on the way out regardless.
      values.push(`%${options.search.trim()}%`);
      const idx = values.length;
      conditions.push(
        `(identifier ILIKE $${idx} OR delivery_provider_id ILIKE $${idx} OR correlation_id ILIKE $${idx})`,
      );
    }

    const whereClause = `WHERE ${conditions.join(' AND ')}`;

    const countRes = await this.pool.query(
      `SELECT COUNT(*)::int AS total FROM auth.otp_challenges ${whereClause}`,
      values,
    );
    const total = countRes.rows[0]?.total ?? 0;

    values.push(options.limit, (options.page - 1) * options.limit);
    const res = await this.pool.query(
      `SELECT
          id, identifier, purpose, role, status, attempts,
          consumed_at, locked_at, expires_at, created_at,
          delivery_channel, delivery_status, delivery_provider_id,
          delivery_provider_code, delivery_error, delivery_attempts, delivered_at,
          correlation_id
        FROM auth.otp_challenges
        ${whereClause}
        ORDER BY created_at DESC
        LIMIT $${values.length - 1} OFFSET $${values.length}`,
      values,
    );

    return { rows: res.rows, total };
  }

  /**
   * Sweep: null the hash of every challenge that can no longer be used.
   *
   * The write paths already scrub as they go, so this only catches the rows
   * that were never verified (the user never typed the code) and that expired
   * quietly. It is the backstop that stops an abandoned challenge from leaving
   * a recoverable hash behind for the whole audit-retention window.
   */
  static async scrubUnusableHashes(): Promise<number> {
    const res = await this.pool.query(
      `UPDATE auth.otp_challenges
          SET otp_hash = NULL
        WHERE otp_hash IS NOT NULL
          AND (status <> 'active' OR expires_at <= NOW())`,
    );
    return res.rowCount ?? 0;
  }

  /**
   * Retention sweep: delete challenges whose created_at is older than the cutoff.
   * Challenges are ephemeral (no cross-schema FK depends on them once expired),
   * so this is a bounded, safe delete. Returns the number of rows removed.
   */
  static async purgeOlderThan(cutoff: Date): Promise<number> {
    const res = await this.pool.query(
      `DELETE FROM auth.otp_challenges WHERE created_at < $1`,
      [cutoff],
    );
    return res.rowCount ?? 0;
  }
}
