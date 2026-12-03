import { getDb } from '../config/db';

export interface AccountDeletionRequestEntity {
  id: string;
  _id: string;
  user_id: string;
  status: 'pending' | 'processing' | 'completed' | 'cancelled';
  reason?: string;
  scheduled_at?: Date;
  processed_at?: Date;
  created_at: Date;
  updated_at: Date;
}

export interface AccountDeletionProofEntity {
  id: string;
  user_id: string;
  expires_at: Date;
  consumed_at?: Date | null;
  request_id?: string | null;
  created_at: Date;
}

export interface AccountDeletionOutboxEntity {
  id: string;
  _id: string;
  event_id: string;
  user_id: string;
  event_type: string;
  payload: any;
  status: 'PENDING' | 'PROCESSING' | 'PUBLISHED' | 'DLQ';
  attempts: number;
  created_at: Date;
  updated_at: Date;
}

export class AccountDeletionRepository {
  static async createRequest(
    userId: string,
    reason?: string,
    scheduledAt?: Date,
    client?: any
  ): Promise<AccountDeletionRequestEntity> {
    const db = client || getDb();
    const res = await db.query(
      `INSERT INTO auth.account_deletion_requests (user_id, status, reason, scheduled_at)
       VALUES ($1, 'pending', $2, $3)
       RETURNING *`,
      [userId, reason || null, scheduledAt || null]
    );
    const row = res.rows[0];
    return { ...row, _id: row.id };
  }

  static async findActiveRequest(userId: string, client?: any): Promise<AccountDeletionRequestEntity | null> {
    const db = client || getDb();
    const res = await db.query(
      `SELECT * FROM auth.account_deletion_requests
       WHERE user_id = $1 AND status IN ('pending', 'processing')
       ORDER BY created_at DESC LIMIT 1`,
      [userId]
    );
    if (res.rows.length === 0) return null;
    const row = res.rows[0];
    return { ...row, _id: row.id };
  }

  static async findById(id: string, client?: any): Promise<AccountDeletionRequestEntity | null> {
    const db = client || getDb();
    const res = await db.query(
      `SELECT * FROM auth.account_deletion_requests WHERE id = $1`,
      [id]
    );
    if (res.rows.length === 0) return null;
    const row = res.rows[0];
    return { ...row, _id: row.id };
  }

  static async updateStatus(
    id: string,
    status: 'pending' | 'processing' | 'completed' | 'cancelled',
    processedAt?: Date,
    client?: any
  ): Promise<AccountDeletionRequestEntity | null> {
    const db = client || getDb();
    const res = await db.query(
      `UPDATE auth.account_deletion_requests
       SET status = $1, processed_at = $2, updated_at = NOW()
       WHERE id = $3
       RETURNING *`,
      [status, processedAt || null, id]
    );
    if (res.rows.length === 0) return null;
    const row = res.rows[0];
    return { ...row, _id: row.id };
  }

  static async listRequests(
    limit: number = 20,
    offset: number = 0,
    filters: { status?: string; accountType?: string } = {}
  ): Promise<{ data: any[]; total: number }> {
    const pool = getDb();
    const conditions: string[] = [];
    const values: any[] = [];
    if (filters.status) {
      values.push(filters.status.toLowerCase());
      conditions.push(`d.status = $${values.length}`);
    }
    if (filters.accountType) {
      values.push(filters.accountType.toLowerCase());
      conditions.push(`u.role = $${values.length}`);
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const countRes = await pool.query(
      `SELECT COUNT(*)::int AS total
       FROM auth.account_deletion_requests d
       LEFT JOIN auth.users u ON u.id = d.user_id
       ${where}`,
      values
    );
    const total = countRes.rows[0].total;

    const res = await pool.query(
      `SELECT d.*, u.role AS account_type
       FROM auth.account_deletion_requests d
       LEFT JOIN auth.users u ON u.id = d.user_id
       ${where}
       ORDER BY d.created_at DESC
       LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
      [...values, limit, offset]
    );
    const data = res.rows.map(r => ({
      ...r,
      _id: r.id,
      request_id: r.id,
      requested_at: r.created_at,
      account_type: r.account_type ? String(r.account_type).toUpperCase() : 'UNKNOWN',
    }));
    return { data, total };
  }

  static async createProof(
    userId: string,
    tokenHash: string,
    expiresAt: Date,
    client?: any
  ): Promise<AccountDeletionProofEntity> {
    const db = client || getDb();
    await db.query(
      `UPDATE auth.account_deletion_proofs
       SET consumed_at = NOW()
       WHERE user_id = $1 AND consumed_at IS NULL`,
      [userId]
    );
    const res = await db.query(
      `INSERT INTO auth.account_deletion_proofs (user_id, token_hash, expires_at)
       VALUES ($1, $2, $3)
       RETURNING id, user_id, expires_at, consumed_at, request_id, created_at`,
      [userId, tokenHash, expiresAt]
    );
    return res.rows[0];
  }

  static async findActiveProof(tokenHash: string, client?: any): Promise<AccountDeletionProofEntity | null> {
    const db = client || getDb();
    const res = await db.query(
      `SELECT id, user_id, expires_at, consumed_at, request_id, created_at
       FROM auth.account_deletion_proofs
       WHERE token_hash = $1 AND consumed_at IS NULL AND expires_at > NOW()
       LIMIT 1`,
      [tokenHash]
    );
    return res.rows[0] || null;
  }

  static async consumeProof(tokenHash: string, client?: any): Promise<AccountDeletionProofEntity | null> {
    const db = client || getDb();
    const res = await db.query(
      `UPDATE auth.account_deletion_proofs
       SET consumed_at = NOW()
       WHERE token_hash = $1 AND consumed_at IS NULL AND expires_at > NOW()
       RETURNING id, user_id, expires_at, consumed_at, request_id, created_at`,
      [tokenHash]
    );
    return res.rows[0] || null;
  }

  static async attachProofToRequest(proofId: string, requestId: string, client?: any): Promise<void> {
    const db = client || getDb();
    await db.query(
      `UPDATE auth.account_deletion_proofs SET request_id = $2 WHERE id = $1`,
      [proofId, requestId]
    );
  }

  static async findConsumedProofByRequest(tokenHash: string, requestId: string): Promise<boolean> {
    const res = await getDb().query(
      `SELECT 1 FROM auth.account_deletion_proofs
       WHERE token_hash = $1 AND request_id = $2 AND consumed_at IS NOT NULL
       LIMIT 1`,
      [tokenHash, requestId]
    );
    return res.rowCount ? res.rowCount > 0 : false;
  }

  static async lockUserForDeletion(userId: string, client: any): Promise<{ id: string; role: string; status: string; deleted_at: Date | null } | null> {
    const res = await client.query(
      `SELECT id, role, status, deleted_at FROM auth.users WHERE id = $1 FOR UPDATE`,
      [userId]
    );
    return res.rows[0] || null;
  }

  static async createOutboxEvent(
    eventId: string,
    userId: string,
    eventType: string,
    payload: any,
    client?: any
  ): Promise<AccountDeletionOutboxEntity> {
    const db = client || getDb();
    const res = await db.query(
      `INSERT INTO auth.account_deletion_outbox (event_id, user_id, event_type, payload, status, attempts)
       VALUES ($1, $2, $3, $4, 'PENDING', 0)
       ON CONFLICT (event_id) DO UPDATE SET updated_at = NOW()
       RETURNING *`,
      [eventId, userId, eventType, JSON.stringify(payload)]
    );
    const row = res.rows[0];
    return { ...row, _id: row.id };
  }

  static async findPendingOutbox(limit: number = 10): Promise<AccountDeletionOutboxEntity[]> {
    const pool = getDb();
    const res = await pool.query(
      `SELECT * FROM auth.account_deletion_outbox
       WHERE status = 'PENDING' AND attempts < 5
       ORDER BY created_at ASC
       LIMIT $1`,
      [limit]
    );
    return res.rows.map(r => ({ ...r, _id: r.id }));
  }

  static async updateOutboxStatus(
    id: string,
    status: 'PENDING' | 'PROCESSING' | 'PUBLISHED' | 'DLQ',
    attempts?: number,
    client?: any
  ): Promise<void> {
    const db = client || getDb();
    if (attempts !== undefined) {
      await db.query(
        `UPDATE auth.account_deletion_outbox
         SET status = $1, attempts = $2, updated_at = NOW()
         WHERE id = $3`,
        [status, attempts, id]
      );
    } else {
      await db.query(
        `UPDATE auth.account_deletion_outbox
         SET status = $1, updated_at = NOW()
         WHERE id = $2`,
        [status, id]
      );
    }
  }
}
