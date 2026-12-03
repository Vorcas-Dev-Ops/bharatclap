import { Pool, PoolClient } from 'pg';
import { postRemittanceVerified } from '@bharatclap/shared';
import { getDb } from '../config/db';

export interface ProviderCollectionEntity {
  id: string;
  _id: string;
  provider_id: string;
  providerId: string;
  booking_id: string;
  bookingId: string;
  customer_id?: string;
  customerId?: string;
  method: string;
  status: string;
  qr_reference?: string;
  qr_payload?: string;
  qr_expires_at?: Date;
  amount_snapshot: any;
  amount: number;
  provider_upi_id?: string;
  customer_transaction_reference?: string;
  verified_transaction_reference?: string;
  dispute?: any;
  collection_data: any;
  created_at: Date;
  createdAt: Date;
  updated_at: Date;
  updatedAt: Date;
}

export interface CashRemittanceEntity {
  id: string;
  _id: string;
  provider_id: string;
  providerId: string;
  amount: number;
  currency: string;
  status: string;
  remittance_reference?: string;
  /** Only meaningful once the partner actually submitted proof of transfer. */
  utr?: string | null;
  receiving_account?: string | null;
  submitted_at?: Date | null;
  submitted_by?: string | null;
  verified_at?: Date | null;
  verified_by?: string | null;
  verification_ref?: string | null;
  notes?: string | null;
  /** Canonical collection this remittance clears (platform COD due, not gross cash). */
  collection_id?: string | null;
  booking_id?: string | null;
  created_at: Date;
  createdAt: Date;
  updated_at: Date;
  updatedAt: Date;
}

const mapCollectionRow = (r: any): ProviderCollectionEntity => {
  const d = r.collection_data || {};
  return {
    id: String(r.id),
    _id: String(r.id),
    provider_id: String(r.provider_id),
    providerId: String(r.provider_id),
    booking_id: r.booking_id ? String(r.booking_id) : (d.booking_id || ''),
    bookingId: r.booking_id ? String(r.booking_id) : (d.booking_id || ''),
    customer_id: d.customer_id,
    customerId: d.customer_id,
    method: d.method || 'PROVIDER_UPI',
    status: r.status || d.status || 'INITIATED',
    qr_reference: d.qr_reference,
    qr_payload: d.qr_payload,
    qr_expires_at: d.qr_expires_at ? new Date(d.qr_expires_at) : undefined,
    amount_snapshot: d.amount_snapshot || { amount: Number(r.amount || 0) },
    amount: Number(r.amount || d.amount_snapshot?.amount || 0),
    provider_upi_id: d.provider_upi_id,
    customer_transaction_reference: d.customer_transaction_reference,
    verified_transaction_reference: d.verified_transaction_reference,
    dispute: d.dispute,
    collection_data: d,
    created_at: new Date(r.created_at),
    createdAt: new Date(r.created_at),
    updated_at: new Date(r.updated_at),
    updatedAt: new Date(r.updated_at),
  };
};

const mapRemittanceRow = (r: any): CashRemittanceEntity => ({
  id: String(r.id),
  _id: String(r.id),
  provider_id: String(r.provider_id),
  providerId: String(r.provider_id),
  amount: Number(r.amount),
  currency: r.currency || 'INR',
  status: r.status,
  remittance_reference: r.legacy_mongo_id,
  utr: r.utr || null,
  receiving_account: r.receiving_account || null,
  submitted_at: r.submitted_at ? new Date(r.submitted_at) : null,
  submitted_by: r.submitted_by ? String(r.submitted_by) : null,
  verified_at: r.verified_at ? new Date(r.verified_at) : null,
  verified_by: r.verified_by ? String(r.verified_by) : null,
  verification_ref: r.verification_ref || null,
  notes: r.notes || r.reconcile_notes || null,
  collection_id: r.collection_id ? String(r.collection_id) : null,
  booking_id: r.booking_id ? String(r.booking_id) : null,
  created_at: new Date(r.created_at),
  createdAt: new Date(r.created_at),
  updated_at: new Date(r.updated_at),
  updatedAt: new Date(r.updated_at),
});

export class CollectionRepository {
  private static get pool(): Pool {
    return getDb();
  }

  static async findActiveByBookingId(bookingId: string): Promise<ProviderCollectionEntity | null> {
    const res = await this.pool.query(
      `SELECT * FROM payment.provider_collections
       WHERE (booking_id::text = $1 OR booking_id IN (SELECT id FROM booking.bookings WHERE legacy_mongo_id = $1)
              OR collection_data->>'booking_id' = $1)
         AND status IN ('INITIATED', 'AWAITING_CUSTOMER', 'CUSTOMER_CONFIRMED', 'PROVIDER_CONFIRMED', 'pending')
       ORDER BY created_at DESC
       LIMIT 1`,
      [bookingId]
    );
    return res.rows[0] ? mapCollectionRow(res.rows[0]) : null;
  }

  /**
   * Provider apps authenticate as an auth user, while collections, remittances
   * and settlements all carry provider.providers.id. Comparing those two ids
   * directly denies every real partner, so callers resolve through this first.
   */
  static async resolveProviderId(identifier: string): Promise<string | null> {
    const value = String(identifier || '').trim();
    if (!value) return null;
    const res = await this.pool.query(
      `SELECT id FROM provider.providers
        WHERE id = public.try_uuid($1) OR legacy_mongo_id = $1 OR user_id = public.try_uuid($1)
        LIMIT 1`,
      [value]
    );
    return res.rows[0] ? String(res.rows[0].id) : null;
  }

  static async findById(id: string): Promise<ProviderCollectionEntity | null> {
    const res = await this.pool.query(
      `SELECT * FROM payment.provider_collections
       WHERE id = public.try_uuid($1) OR legacy_mongo_id = $1
       LIMIT 1`,
      [id]
    );
    return res.rows[0] ? mapCollectionRow(res.rows[0]) : null;
  }

  static async createCollection(data: {
    bookingId: string;
    providerId: string;
    customerId?: string;
    method: string;
    status: string;
    amount: number;
    amountSnapshot: any;
    qrReference?: string;
    qrPayload?: string;
    qrExpiresAt?: Date;
    providerUpiId?: string;
    idempotencyKey?: string;
  }): Promise<ProviderCollectionEntity> {
    const collectionData = {
      booking_id: data.bookingId,
      customer_id: data.customerId,
      method: data.method,
      status: data.status,
      amount_snapshot: data.amountSnapshot,
      qr_reference: data.qrReference,
      qr_payload: data.qrPayload,
      qr_expires_at: data.qrExpiresAt ? data.qrExpiresAt.toISOString() : undefined,
      provider_upi_id: data.providerUpiId,
      idempotency_key: data.idempotencyKey,
    };

    const res = await this.pool.query(
      `INSERT INTO payment.provider_collections (
         provider_id,
         booking_id,
         collection_data,
         amount,
         currency,
         status
       ) VALUES (
         COALESCE(
           (SELECT id FROM provider.providers WHERE id = public.try_uuid($1) OR legacy_mongo_id = $1 LIMIT 1),
           '00000000-0000-0000-0000-000000000000'::uuid
         ),
         (SELECT id FROM booking.bookings WHERE id = public.try_uuid($2) OR legacy_mongo_id = $2 LIMIT 1),
         $3::jsonb,
         $4,
         'INR',
         $5
       ) RETURNING *`,
      [data.providerId, data.bookingId, JSON.stringify(collectionData), data.amount, data.status]
    );

    return mapCollectionRow(res.rows[0]);
  }

  static async updateCollection(
    id: string,
    updates: {
      status?: string;
      customerTxnRef?: string;
      verifiedTxnRef?: string;
      dispute?: any;
      method?: string;
      auditEntry?: any;
    }
  ): Promise<ProviderCollectionEntity | null> {
    const existing = await this.findById(id);
    if (!existing) return null;

    const data = { ...existing.collection_data };
    if (updates.status) data.status = updates.status;
    if (updates.method) data.method = updates.method;
    if (updates.customerTxnRef) data.customer_transaction_reference = updates.customerTxnRef;
    if (updates.verifiedTxnRef) data.verified_transaction_reference = updates.verifiedTxnRef;
    if (updates.dispute) data.dispute = updates.dispute;
    if (updates.auditEntry) {
      data.audit_trail = [...(data.audit_trail || []), updates.auditEntry];
    }

    const res = await this.pool.query(
      `UPDATE payment.provider_collections
       SET status = COALESCE($2, status),
           collection_data = $3::jsonb,
           updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [existing.id, updates.status || null, JSON.stringify(data)]
    );

    return res.rows[0] ? mapCollectionRow(res.rows[0]) : null;
  }

  static async findCollections(params: {
    method?: string;
    status?: string;
    search?: string;
    providerId?: string;
    page?: number;
    limit?: number;
  }): Promise<{ collections: ProviderCollectionEntity[]; total: number }> {
    const conditions: string[] = [];
    const values: any[] = [];
    let idx = 1;

    if (params.method) {
      conditions.push(`collection_data->>'method' = $${idx}`);
      values.push(params.method);
      idx++;
    }

    if (params.status) {
      conditions.push(`status = $${idx}`);
      values.push(params.status);
      idx++;
    }

    if (params.providerId) {
      conditions.push(
        `(provider_id = public.try_uuid($${idx}) OR provider_id IN (SELECT id FROM provider.providers WHERE legacy_mongo_id = $${idx}))`
      );
      values.push(params.providerId);
      idx++;
    }

    if (params.search) {
      conditions.push(
        `(collection_data->>'qr_reference' ILIKE $${idx} OR
          collection_data->>'customer_transaction_reference' ILIKE $${idx} OR
          collection_data->>'verified_transaction_reference' ILIKE $${idx} OR
          collection_data->>'provider_upi_id' ILIKE $${idx})`
      );
      values.push(`%${params.search}%`);
      idx++;
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const page = params.page || 1;
    const limit = params.limit || 20;
    const offset = (page - 1) * limit;

    const countRes = await this.pool.query(
      `SELECT COUNT(*)::int as count FROM payment.provider_collections ${whereClause}`,
      values
    );
    const total = countRes.rows[0]?.count || 0;

    const query = `
      SELECT * FROM payment.provider_collections
      ${whereClause}
      ORDER BY created_at DESC
      LIMIT $${idx} OFFSET $${idx + 1}
    `;
    values.push(limit, offset);

    const res = await this.pool.query(query, values);
    return {
      collections: res.rows.map(mapCollectionRow),
      total,
    };
  }

  // ── Cash Remittances ───────────────────────────────────────────────
  static async findRemittances(providerId?: string): Promise<CashRemittanceEntity[]> {
    if (providerId) {
      const res = await this.pool.query(
        `SELECT * FROM payment.cash_remittances
         WHERE provider_id = public.try_uuid($1) OR provider_id IN (SELECT id FROM provider.providers WHERE legacy_mongo_id = $1)
         ORDER BY created_at DESC`,
        [providerId]
      );
      return res.rows.map(mapRemittanceRow);
    }
    const res = await this.pool.query(
      `SELECT * FROM payment.cash_remittances ORDER BY created_at DESC`
    );
    return res.rows.map(mapRemittanceRow);
  }

  /**
   * Cash the partner collected on the platform's behalf, minus their own share,
   * is a deposit owed to BharatClap — the COD due (commission + GST + fees),
   * never the gross cash. One collection has at most one remittance, so a
   * replayed event returns the existing row instead of asking for the money
   * twice.
   */
  static async createRemittance(data: {
    providerId: string;
    amount: number;
    currency?: string;
    status?: string;
    collectionId?: string | null;
    bookingId?: string | null;
  }): Promise<CashRemittanceEntity> {
    const rawStatus = (data.status || 'pending').toLowerCase();
    const validStatus = ['pending', 'submitted', 'collected', 'verified', 'disputed'].includes(rawStatus)
      ? rawStatus
      : 'pending';

    // No placeholder provider ids: an unresolvable partner means the caller has
    // the wrong identity, and a silently orphaned deposit request is worse.
    const providerRes = await this.pool.query(
      `SELECT id FROM provider.providers
        WHERE id = public.try_uuid($1) OR legacy_mongo_id = $1 OR user_id = public.try_uuid($1)
        LIMIT 1`,
      [String(data.providerId)]
    );
    const providerUuid = providerRes.rows[0]?.id;
    if (!providerUuid) {
      const err: any = new Error(`PROVIDER_NOT_FOUND: cannot raise a remittance for provider ${data.providerId}`);
      err.statusCode = 404;
      throw err;
    }

    const insertRes = await this.pool.query(
      `INSERT INTO payment.cash_remittances (
         provider_id,
         amount,
         currency,
         status,
         collection_id,
         booking_id
       ) VALUES (
         $1,
         $2,
         $3,
         $4,
         $5::uuid,
         $6::uuid
       )
       ON CONFLICT (collection_id) WHERE collection_id IS NOT NULL DO NOTHING
       RETURNING *`,
      [providerUuid, data.amount, data.currency || 'INR', validStatus, data.collectionId || null, data.bookingId || null]
    );

    if (insertRes.rows[0]) return mapRemittanceRow(insertRes.rows[0]);

    // Already exists for this collection (retried outbox delivery).
    const existing = await this.pool.query(
      `SELECT * FROM payment.cash_remittances WHERE collection_id = $1 LIMIT 1`,
      [data.collectionId]
    );
    return mapRemittanceRow(existing.rows[0]);
  }

  static async findRemittanceById(id: string): Promise<CashRemittanceEntity | null> {
    const res = await this.pool.query(
      `SELECT * FROM payment.cash_remittances
       WHERE id = public.try_uuid($1) OR legacy_mongo_id = $1
       LIMIT 1`,
      [id]
    );
    return res.rows[0] ? mapRemittanceRow(res.rows[0]) : null;
  }

  /**
   * The partner states they have transferred the cash. This is evidence, not a
   * verification: the money is only cleared when an admin (or a bank statement
   * feed) matches the UTR. Amount, UTR, timestamp, receiving account and the
   * submitter are all recorded so the reconciliation is auditable.
   */
  static async submitRemittanceEvidence(data: {
    remittanceId: string;
    utr: string;
    receivingAccount?: string | null;
    notes?: string | null;
    submittedBy?: string | null;
  }): Promise<CashRemittanceEntity | null> {
    const res = await this.pool.query(
      `UPDATE payment.cash_remittances
       SET status = 'submitted',
           utr = $2,
           receiving_account = COALESCE($3, receiving_account),
           submitted_at = NOW(),
           submitted_by = COALESCE($4::uuid, submitted_by),
           notes = COALESCE($5, notes),
           updated_at = NOW()
       WHERE (id = public.try_uuid($1) OR legacy_mongo_id = $1)
         AND status IN ('pending', 'collected', 'rejected')
       RETURNING *`,
      [
        data.remittanceId,
        data.utr,
        data.receivingAccount || null,
        data.submittedBy || null,
        data.notes || null,
      ]
    );
    return res.rows[0] ? mapRemittanceRow(res.rows[0]) : null;
  }

  /**
   * Admin verification of a submitted remittance. The balance movement and the
   * accounting entry are written in one transaction, and a replay is a no-op
   * (`alreadyVerified`), so double approval cannot double-credit the platform.
   */
  static async verifyRemittance(data: {
    remittanceId: string;
    adminUserId?: string | null;
    verificationRef?: string | null;
    notes?: string | null;
    verifiedAmount?: number | null;
  }): Promise<{ remittance: CashRemittanceEntity; alreadyVerified: boolean } | null> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      const cur = await client.query(
        `SELECT * FROM payment.cash_remittances
         WHERE id = public.try_uuid($1) OR legacy_mongo_id = $1
         FOR UPDATE`,
        [data.remittanceId]
      );
      const row = cur.rows[0];
      if (!row) {
        await client.query('ROLLBACK');
        return null;
      }

      if (row.status === 'verified') {
        await client.query('COMMIT');
        return { remittance: mapRemittanceRow(row), alreadyVerified: true };
      }

      const expected = Number(row.amount) || 0;
      if (data.verifiedAmount !== undefined && data.verifiedAmount !== null) {
        const received = Number(data.verifiedAmount) || 0;
        if (Math.round(received * 100) !== Math.round(expected * 100)) {
          const err: any = new Error(
            `REMITTANCE_AMOUNT_MISMATCH: recorded ₹${expected.toFixed(2)}, credited ₹${received.toFixed(2)}`
          );
          err.statusCode = 400;
          throw err;
        }
      }

      const updated = await client.query(
        `UPDATE payment.cash_remittances
         SET status = 'verified',
             verified_at = NOW(),
             verified_by = COALESCE($2::uuid, verified_by),
             verification_ref = COALESCE($3, verification_ref, utr),
             reconciled_by = COALESCE($2::uuid, reconciled_by),
             reconciled_at = NOW(),
             reconcile_notes = COALESCE($4, reconcile_notes),
             updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [row.id, data.adminUserId || null, data.verificationRef || null, data.notes || null]
      );

      await postRemittanceVerified({
        client,
        remittanceId: String(row.id),
        providerId: row.provider_id ? String(row.provider_id) : null,
        amount: expected,
        sourceService: 'payment-service',
      });

      // Verification also clears the operational COD ledger. The partner has
      // transferred the platform's due, so the settlement it belonged to must
      // stop being cod_pending and the provider's cod_due_balance must drop —
      // otherwise a partner who has already paid stays blocked from dispatch.
      // The provider row is locked first because the payout batch processor
      // consumes the same balance under that exact lock.
      let outstanding = expected;
      if (expected > 0 && (row.collection_id || row.booking_id)) {
        const settleRes = await client.query(
          `SELECT id, provider_id, cod_due_amount
             FROM provider.provider_settlements
            WHERE status = 'cod_pending'
              AND cod_due_amount > 0
              AND (
                ($1::uuid IS NOT NULL AND collection_id = $1::uuid)
                OR ($2::uuid IS NOT NULL AND booking_id = $2::uuid)
              )
            ORDER BY created_at ASC
            FOR UPDATE`,
          [row.collection_id ? String(row.collection_id) : null, row.booking_id ? String(row.booking_id) : null]
        );
        const providerIds = Array.from(
          new Set(settleRes.rows.map((r: any) => String(r.provider_id)))
        );
        for (const providerId of providerIds) {
          await client.query(
            `SELECT cod_due_balance FROM provider.providers WHERE id = $1 FOR UPDATE`,
            [providerId]
          );
        }
        for (const settle of settleRes.rows) {
          if (outstanding <= 0) break;
          const due = Number(settle.cod_due_amount) || 0;
          if (due <= 0) continue;
          const applied = Math.min(due, outstanding);
          outstanding = Math.round((outstanding - applied) * 100) / 100;
          if (applied >= due) {
            await client.query(
              `UPDATE provider.provider_settlements
                  SET status = 'cod_settled', cod_due_amount = 0, updated_at = NOW()
                WHERE id = $1`,
              [settle.id]
            );
          } else {
            await client.query(
              `UPDATE provider.provider_settlements
                  SET cod_due_amount = cod_due_amount - $1, updated_at = NOW()
                WHERE id = $2`,
              [applied, settle.id]
            );
          }
          await client.query(
            `UPDATE provider.providers
                SET cod_due_balance = GREATEST(0, cod_due_balance - $1), updated_at = NOW()
              WHERE id = $2`,
            [applied, settle.provider_id]
          );
        }
      }

      await client.query('COMMIT');
      return { remittance: mapRemittanceRow(updated.rows[0]), alreadyVerified: false };
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch (_) { /* connection already gone */ }
      throw err;
    } finally {
      client.release();
    }
  }

  static async updateRemittance(
    id: string,
    status: string,
    audit?: { adminId?: string; notes?: string }
  ): Promise<CashRemittanceEntity | null> {
    const rawStatus = status.toLowerCase();
    const validStatus = ['pending', 'submitted', 'collected', 'verified', 'rejected', 'disputed'].includes(rawStatus)
      ? rawStatus
      : 'verified';

    // #14: when reconciling (verified) an admin remittance we persist WHO
    // reconciled it and an optional note so there is an audit trail.
    if (validStatus === 'verified') {
      const res = await this.pool.query(
        `UPDATE payment.cash_remittances
         SET status = $2,
             reconciled_by = COALESCE($3::uuid, reconciled_by),
             reconciled_at = NOW(),
             reconcile_notes = COALESCE($4, reconcile_notes),
             updated_at = NOW()
         WHERE id = public.try_uuid($1) OR legacy_mongo_id = $1
         RETURNING *`,
        [id, validStatus, audit?.adminId || null, audit?.notes || null]
      );
      return res.rows[0] ? mapRemittanceRow(res.rows[0]) : null;
    }

    const res = await this.pool.query(
      `UPDATE payment.cash_remittances
       SET status = $2, updated_at = NOW()
       WHERE id = public.try_uuid($1) OR legacy_mongo_id = $1
       RETURNING *`,
      [id, validStatus]
    );

    return res.rows[0] ? mapRemittanceRow(res.rows[0]) : null;
  }

  // #14: resolve the provider's auth user id so a cash-remittance
  // reconciliation can be pushed to the provider who deposited the cash
  // (socket delivery + notification fan-out key on user id, not provider id).
  static async findProviderUserId(providerId: string): Promise<string | null> {
    const res = await this.pool.query(
      `SELECT user_id FROM provider.providers
       WHERE id = public.try_uuid($1) OR legacy_mongo_id = $1
       LIMIT 1`,
      [providerId]
    );
    return res.rows[0]?.user_id ? String(res.rows[0].user_id) : null;
  }
}
