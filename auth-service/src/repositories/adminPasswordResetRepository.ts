import { Pool } from 'pg';
import { getDb } from '../config/db';

/** How long an issued reset code stays valid. */
export const RESET_CODE_TTL_MS = 10 * 60 * 1000;

/** Failed verifications allowed per issued code before the code is burned. */
export const MAX_RESET_ATTEMPTS = 5;

export interface OpenResetChallenge {
  /** BIGSERIAL arrives as a string from pg. */
  id: string;
  admin_id: string;
  otp_hash: string;
  attempts: number;
  expires_at: Date;
  /** Live admin state, joined so confirm can refuse a deactivated account. */
  admin_status: string;
  admin_deleted_at: Date | null;
  token_version: number;
}

export class AdminPasswordResetRepository {
  private static get pool(): Pool {
    return getDb();
  }

  /**
   * Issue a fresh code and invalidate any code still open for this admin, in
   * one transaction. A resend must never leave two valid codes behind, and a
   * code must not be replayable after it has been superseded.
   */
  static async issue(data: {
    adminId: string;
    otpHash: string;
    expiresAt: Date;
    requestedIp?: string | null;
  }): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `UPDATE auth.admin_password_resets
            SET used_at = NOW()
          WHERE admin_id = $1 AND used_at IS NULL`,
        [data.adminId]
      );
      await client.query(
        `INSERT INTO auth.admin_password_resets (admin_id, otp_hash, expires_at, requested_ip)
         VALUES ($1, $2, $3, $4)`,
        [data.adminId, data.otpHash, data.expiresAt, data.requestedIp || null]
      );
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Newest still-open challenge for an email address, joined to the admin row.
   * Matching is case-insensitive because `auth.admins.email` is plain TEXT with
   * a case-sensitive unique index.
   */
  static async findOpenByEmail(email: string): Promise<OpenResetChallenge | null> {
    const res = await this.pool.query(
      `SELECT r.id, r.admin_id, r.otp_hash, r.attempts, r.expires_at,
              a.status AS admin_status, a.deleted_at AS admin_deleted_at, a.token_version
         FROM auth.admin_password_resets r
         JOIN auth.admins a ON a.id = r.admin_id
        WHERE LOWER(a.email) = LOWER($1)
          AND r.used_at IS NULL
        ORDER BY r.id DESC
        LIMIT 1`,
      [email]
    );
    return res.rows[0] || null;
  }

  /**
   * Record a wrong code. The challenge is burned on the Nth failure rather than
   * being left in place, so attempts cannot be reset by waiting.
   */
  static async registerFailure(id: string, maxAttempts: number = MAX_RESET_ATTEMPTS): Promise<number> {
    const res = await this.pool.query(
      `UPDATE auth.admin_password_resets
          SET attempts = attempts + 1,
              used_at = CASE WHEN attempts + 1 >= $2 THEN NOW() ELSE used_at END
        WHERE id = $1
        RETURNING attempts`,
      [id, maxAttempts]
    );
    return res.rows[0]?.attempts ?? maxAttempts;
  }

  /**
   * Atomic claim. Returns false when another request already consumed the code,
   * which makes two concurrent confirms resolve to exactly one success.
   */
  static async consume(id: string): Promise<boolean> {
    const res = await this.pool.query(
      `UPDATE auth.admin_password_resets
          SET used_at = NOW()
        WHERE id = $1 AND used_at IS NULL
        RETURNING id`,
      [id]
    );
    return (res.rowCount ?? 0) === 1;
  }
}
