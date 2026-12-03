import { Pool, PoolClient } from 'pg';
import { getDb } from '../config/db';

export interface LeadPackageEntity {
  id: string;
  name: string;
  credits: number;
  price: number;
  currency: string;
  status: string;
}

export class LeadRepository {
  private static get pool(): Pool {
    return getDb();
  }

  static async getPackages(): Promise<LeadPackageEntity[]> {
    const res = await this.pool.query(
      `SELECT * FROM provider.lead_packages WHERE status = 'active' ORDER BY credits ASC`
    );
    return res.rows.map(r => ({
      id: String(r.id),
      name: r.name,
      credits: Number(r.credits),
      price: Number(r.price),
      currency: r.currency || 'INR',
      status: r.status
    }));
  }

  /**
   * Spend credits from a partner's lead-credit balance.
   *
   * The deduction is guarded (`lead_balance >= credits`) so an over-draw is
   * reported instead of being silently clamped: the old
   * `GREATEST(0, lead_balance - $2)` made an admin debit of 10 credits look
   * successful on a partner who only owned 3.
   */
  static async deductLeadCredits(
    providerId: string,
    credits: number,
    referenceId: string,
    client?: PoolClient,
    referenceType: string = 'booking_lead'
  ): Promise<number> {
    if (!Number.isSafeInteger(credits) || credits <= 0) {
      throw new Error('Lead credit quantity must be a positive integer');
    }

    const q = client || this.pool;
    const res = await q.query(
      `UPDATE provider.providers
       SET lead_balance = lead_balance - $2,
           updated_at = NOW()
       WHERE (id = public.try_uuid($1) OR legacy_mongo_id = $1)
         AND lead_balance >= $2
       RETURNING lead_balance`,
      [providerId, credits]
    );

    if (res.rows.length === 0) {
      // Distinguish "no such partner" from "not enough credits" so the
      // controller can answer 404 vs 409.
      const exists = await q.query(
        `SELECT lead_balance FROM provider.providers
         WHERE (id = public.try_uuid($1) OR legacy_mongo_id = $1) LIMIT 1`,
        [providerId]
      );
      if (exists.rows.length === 0) {
        throw new Error(`Provider not found: ${providerId}`);
      }
      throw new Error(
        `Insufficient lead credits: partner owns ${Number(exists.rows[0].lead_balance) || 0} credit(s), ${credits} requested`
      );
    }

    const newBalance = Number(res.rows[0].lead_balance);

    // Record lead transaction
    await q.query(
      `INSERT INTO provider.lead_transactions (
         provider_id, type, amount, balance_after, reference_type, reference_id
       ) VALUES (
         (SELECT id FROM provider.providers WHERE id = public.try_uuid($1) OR legacy_mongo_id = $1 LIMIT 1),
         'deduction', $2, $3, $4, $5
       )`,
      [providerId, credits, newBalance, referenceType, referenceId]
    );

    return newBalance;
  }

  static async addLeadCredits(
    providerId: string,
    credits: number,
    orderId: string,
    client?: PoolClient,
    referenceType: string = 'package_order'
  ): Promise<number> {
    if (!Number.isSafeInteger(credits) || credits <= 0) {
      throw new Error('Lead credit quantity must be a positive integer');
    }

    const q = client || this.pool;
    const res = await q.query(
      `UPDATE provider.providers
       SET lead_balance = lead_balance + $2,
           updated_at = NOW()
       WHERE (id = public.try_uuid($1) OR legacy_mongo_id = $1)
       RETURNING lead_balance`,
      [providerId, credits]
    );

    if (res.rows.length === 0) {
      throw new Error(`Provider not found: ${providerId}`);
    }

    const newBalance = Number(res.rows[0].lead_balance);

    await q.query(
      `INSERT INTO provider.lead_transactions (
         provider_id, type, amount, balance_after, reference_type, reference_id
       ) VALUES (
         (SELECT id FROM provider.providers WHERE id = public.try_uuid($1) OR legacy_mongo_id = $1 LIMIT 1),
         'purchase', $2, $3, $4, $5
       )`,
      [providerId, credits, newBalance, referenceType, orderId]
    );

    return newBalance;
  }

  /** Current lead-credit balance of a partner (0 when the partner is unknown). */
  static async getLeadCredits(providerId: string, client?: PoolClient): Promise<number> {
    const q = client || this.pool;
    const res = await q.query(
      `SELECT lead_balance FROM provider.providers
       WHERE (id = public.try_uuid($1) OR legacy_mongo_id = $1) LIMIT 1`,
      [providerId]
    );
    return Number(res.rows[0]?.lead_balance) || 0;
  }

  /**
   * Spend exactly ONE lead credit (one waived lead fee).
   *
   * The decrement is conditional on `lead_balance > 0`, so two concurrent
   * bookings can never both claim the same credit. Returns the remaining
   * balance, or null when the partner owns no credit (the caller then falls
   * back to the wallet).
   */
  static async consumeLeadCredit(
    providerId: string,
    referenceId: string,
    client?: PoolClient
  ): Promise<number | null> {
    const q = client || this.pool;
    const res = await q.query(
      `UPDATE provider.providers
       SET lead_balance = lead_balance - 1,
           updated_at = NOW()
       WHERE (id = public.try_uuid($1) OR legacy_mongo_id = $1)
         AND lead_balance > 0
       RETURNING lead_balance`,
      [providerId]
    );

    if (res.rows.length === 0) return null;

    const remaining = Number(res.rows[0].lead_balance);
    await q.query(
      `INSERT INTO provider.lead_transactions (
         provider_id, type, amount, balance_after, reference_type, reference_id
       ) VALUES (
         (SELECT id FROM provider.providers WHERE id = public.try_uuid($1) OR legacy_mongo_id = $1 LIMIT 1),
         'deduction', 1, $2, 'lead_fee_credit', $3
       )`,
      [providerId, remaining, referenceId]
    );
    return remaining;
  }

  /**
   * Give one lead credit back after the booking it was spent on is
   * cancelled. Idempotent: the second call finds no matching spend row and
   * returns null, so a credit is never refunded twice.
   */
  static async refundLeadCredit(
    providerId: string,
    referenceId: string,
    client?: PoolClient
  ): Promise<number | null> {
    const q = client || this.pool;
    const spent = await q.query(
      `SELECT id FROM provider.lead_transactions
       WHERE provider_id = (SELECT id FROM provider.providers
                            WHERE id = public.try_uuid($1) OR legacy_mongo_id = $1 LIMIT 1)
         AND reference_type = 'lead_fee_credit'
         AND reference_id = $2
       LIMIT 1`,
      [providerId, referenceId]
    );
    if (spent.rows.length === 0) return null;

    // Idempotency: a credit that was already given back must never be given
    // back a second time, no matter how often the booking is cancelled.
    const alreadyRefunded = await q.query(
      `SELECT id FROM provider.lead_transactions
       WHERE provider_id = (SELECT id FROM provider.providers
                            WHERE id = public.try_uuid($1) OR legacy_mongo_id = $1 LIMIT 1)
         AND reference_type = 'lead_fee_credit_refund'
         AND reference_id = $2
       LIMIT 1`,
      [providerId, referenceId]
    );
    if (alreadyRefunded.rows.length > 0) return null;

    const res = await q.query(
      `UPDATE provider.providers
       SET lead_balance = lead_balance + 1,
           updated_at = NOW()
       WHERE (id = public.try_uuid($1) OR legacy_mongo_id = $1)
       RETURNING lead_balance`,
      [providerId]
    );
    if (res.rows.length === 0) return null;

    const balanceAfter = Number(res.rows[0].lead_balance);
    await q.query(
      `INSERT INTO provider.lead_transactions (
         provider_id, type, amount, balance_after, reference_type, reference_id
       ) VALUES (
         (SELECT id FROM provider.providers WHERE id = public.try_uuid($1) OR legacy_mongo_id = $1 LIMIT 1),
         'refund', 1, $2, 'lead_fee_credit_refund', $3
       )`,
      [providerId, balanceAfter, referenceId]
    );
    return balanceAfter;
  }
}
