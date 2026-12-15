import { Pool, PoolClient } from 'pg';
import { getDb } from '../config/db';
import { encrypt } from '@bharatclap/shared';

export interface AdminHandoverRow {
  id: string;
  admin_id: string;
  code_hash: string;
  new_name: string | null;
  new_email: string | null;
  new_password_hash: string | null;
  pending_totp_secret: string | null;
  status: 'pending' | 'accepted' | 'completed' | 'cancelled' | 'expired';
  initiated_by_ip: string | null;
  initiated_user_agent: string | null;
  initiated_at: Date;
  expires_at: Date;
  accepted_at: Date | null;
  completed_at: Date | null;
  cancelled_at: Date | null;
}

/**
 * Ownership transfer (handover) records.
 *
 * A handover is the only supported way to move an admin credential to a
 * different person: the outgoing admin proves possession of the current TOTP
 * code, the incoming admin supplies their own identity, password and
 * authenticator, and the auth.admins row is rotated in place so the
 * token_version bump revokes every session held by the previous owner.
 */
export class AdminHandoverRepository {
  private static get pool(): Pool {
    return getDb();
  }

  static async create(data: {
    adminId: string;
    codeHash: string;
    expiresAt: Date;
    ipAddress?: string | null;
    userAgent?: string | null;
  }): Promise<AdminHandoverRow> {
    const res = await this.pool.query(
      `INSERT INTO auth.admin_handovers (
         admin_id, code_hash, expires_at, initiated_by_ip, initiated_user_agent
       ) VALUES ($1, $2, $3, $4, $5)
       RETURNING *`,
      [data.adminId, data.codeHash, data.expiresAt, data.ipAddress || null, data.userAgent || null]
    );
    return res.rows[0];
  }

  static async findByCodeHash(codeHash: string): Promise<AdminHandoverRow | null> {
    const res = await this.pool.query(
      `SELECT * FROM auth.admin_handovers WHERE code_hash = $1 LIMIT 1`,
      [codeHash]
    );
    return res.rows[0] || null;
  }

  static async findActiveForAdmin(adminId: string): Promise<AdminHandoverRow | null> {
    const res = await this.pool.query(
      `SELECT * FROM auth.admin_handovers
        WHERE admin_id = $1 AND status IN ('pending', 'accepted')
        ORDER BY initiated_at DESC
        LIMIT 1`,
      [adminId]
    );
    return res.rows[0] || null;
  }

  static async cancelActiveForAdmin(adminId: string): Promise<number> {
    const res = await this.pool.query(
      `UPDATE auth.admin_handovers
          SET status = 'cancelled', cancelled_at = NOW()
        WHERE admin_id = $1 AND status IN ('pending', 'accepted')`,
      [adminId]
    );
    return res.rowCount ?? 0;
  }

  static async markExpired(id: string): Promise<void> {
    await this.pool.query(
      `UPDATE auth.admin_handovers
          SET status = 'expired'
        WHERE id = $1 AND status IN ('pending', 'accepted')`,
      [id]
    );
  }

  /** Step 2: the incoming admin records their identity and a fresh TOTP secret. */
  static async attachIdentity(
    id: string,
    data: {
      name: string;
      email: string;
      passwordHash: string;
      pendingTotpSecret: string;
    }
  ): Promise<AdminHandoverRow | null> {
    const res = await this.pool.query(
      `UPDATE auth.admin_handovers
          SET new_name = $2,
              new_email = $3,
              new_password_hash = $4,
              pending_totp_secret = $5,
              status = 'accepted',
              accepted_at = COALESCE(accepted_at, NOW())
        WHERE id = $1 AND status IN ('pending', 'accepted')
        RETURNING *`,
      [id, data.name, data.email, data.passwordHash, data.pendingTotpSecret]
    );
    return res.rows[0] || null;
  }

  /**
   * Step 3: rotate the credential in place.
   * Runs in one transaction so the admin row and the handover status can never
   * diverge. token_version + 1 immediately invalidates every access token that
   * the outgoing owner still holds.
   */
  static async complete(data: {
    handoverId: string;
    adminId: string;
    name: string;
    email: string;
    passwordHash: string;
    totpSecret: string;
    recoveryHashes: string[];
  }): Promise<boolean> {
    const client: PoolClient = await this.pool.connect();
    try {
      await client.query('BEGIN');

      const claim = await client.query(
        `UPDATE auth.admin_handovers
            SET status = 'completed', completed_at = NOW()
          WHERE id = $1 AND admin_id = $2 AND status IN ('pending', 'accepted')
          RETURNING id`,
        [data.handoverId, data.adminId]
      );
      if (claim.rows.length === 0) {
        await client.query('ROLLBACK');
        return false;
      }

      const updated = await client.query(
        `UPDATE auth.admins
            SET name = $2,
                email = $3,
                password_hash = $4,
                totp_secret = $5,
                phone = NULL,
                pending_totp_secret = NULL,
                pending_totp_expires_at = NULL,
                two_factor_recovery = $6,
                failed_otp_attempts = 0,
                otp_locked_until = NULL,
                token_version = token_version + 1,
                updated_at = NOW()
          WHERE id = $1 AND deleted_at IS NULL
          RETURNING id`,
        [
          data.adminId,
          data.name,
          data.email,
          data.passwordHash,
          encrypt(data.totpSecret),
          data.recoveryHashes,
        ]
      );
      if (updated.rows.length === 0) {
        await client.query('ROLLBACK');
        return false;
      }

      await client.query('COMMIT');
      return true;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }
}
