import crypto from 'crypto';
import { Pool } from 'pg';

export interface CollectionVpaRow {
  id: string;
  provider_id: string;
  vpa: string;
  vpa_hash: string;
  status: 'pending' | 'verified' | 'rejected' | 'revoked';
  verification_ref: string | null;
  verification_note: string | null;
  verified_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

/**
 * Hash the VPA so uniqueness checks do not require storing a second plaintext
 * copy, and so log lines can reference it safely.
 */
export const hashVpa = (vpa: string): string =>
  crypto.createHash('sha256').update(vpa.trim().toLowerCase()).digest('hex');

export class CollectionVpaRepository {
  constructor(private pool: Pool) {}

  async findVerified(providerId: string): Promise<CollectionVpaRow | null> {
    const res = await this.pool.query(
      `SELECT * FROM provider.provider_collection_vpas
       WHERE provider_id = $1 AND status = 'verified'
       LIMIT 1`,
      [providerId]
    );
    return res.rows[0] || null;
  }

  async findLatest(providerId: string): Promise<CollectionVpaRow | null> {
    const res = await this.pool.query(
      `SELECT * FROM provider.provider_collection_vpas
       WHERE provider_id = $1
       ORDER BY created_at DESC
       LIMIT 1`,
      [providerId]
    );
    return res.rows[0] || null;
  }

  async findById(id: string): Promise<CollectionVpaRow | null> {
    const res = await this.pool.query(
      `SELECT * FROM provider.provider_collection_vpas WHERE id = public.try_uuid($1) LIMIT 1`,
      [id]
    );
    return res.rows[0] || null;
  }

  async findPendingByRef(verificationRef: string): Promise<CollectionVpaRow | null> {
    const res = await this.pool.query(
      `SELECT * FROM provider.provider_collection_vpas
       WHERE verification_ref = $1 AND status = 'pending'
       LIMIT 1`,
      [verificationRef]
    );
    return res.rows[0] || null;
  }

  /**
   * One row per (provider, vpa). Re-submitting the same handle resets it to
   * pending; a previously verified handle keeps its verification unless revoked.
   */
  async upsertPending(providerId: string, vpa: string): Promise<CollectionVpaRow> {
    const res = await this.pool.query(
      `INSERT INTO provider.provider_collection_vpas (provider_id, vpa, vpa_hash, status)
       VALUES ($1, $2, $3, 'pending')
       ON CONFLICT (provider_id, vpa_hash) DO UPDATE
         SET status = CASE WHEN provider.provider_collection_vpas.status = 'verified'
                           THEN 'verified' ELSE 'pending' END,
             updated_at = NOW()
       RETURNING *`,
      [providerId, vpa, hashVpa(vpa)]
    );
    return res.rows[0];
  }

  async setVerificationRef(id: string, verificationRef: string | null): Promise<void> {
    await this.pool.query(
      `UPDATE provider.provider_collection_vpas
       SET verification_ref = $2, updated_at = NOW()
       WHERE id = $1`,
      [id, verificationRef]
    );
  }

  async finalise(
    id: string,
    status: 'verified' | 'rejected',
    note?: string | null
  ): Promise<CollectionVpaRow | null> {
    const res = await this.pool.query(
      `UPDATE provider.provider_collection_vpas
       SET status = $2,
           verification_note = $3,
           verified_at = CASE WHEN $2 = 'verified' THEN NOW() ELSE verified_at END,
           updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [id, status, note || null]
    );
    return res.rows[0] || null;
  }

  async revoke(providerId: string): Promise<void> {
    await this.pool.query(
      `UPDATE provider.provider_collection_vpas
       SET status = 'revoked', updated_at = NOW()
       WHERE provider_id = $1 AND status IN ('verified', 'pending')`,
      [providerId]
    );
  }
}
