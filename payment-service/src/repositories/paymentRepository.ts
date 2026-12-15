import { Pool, PoolClient } from 'pg';
import {
  Money,
  PENDING_PAYMENT_STATUSES,
  sqlPaymentStatusList,
  type PaymentStatus,
} from '@bharatclap/shared';
import { getDb } from '../config/db';

export interface PaymentEntity {
  id: string;
  _id: string;
  booking_id: string;
  bookingId: string;
  user_id: string;
  userId: string;
  amount: number;
  currency: string;
  payment_method?: string;
  paid_via?: string;
  payment_status: string;
  status: string;
  razorpay_order_id?: string;
  razorpay_payment_id?: string;
  razorpay_signature?: string;
  transaction_id?: string;
  correlation_id?: string;
  refund_metadata?: any;
  status_history: any[];
  version: number;
  legacy_mongo_id?: string;
  created_at: Date;
  createdAt: Date;
  updated_at: Date;
  updatedAt: Date;
  payment_date?: Date;
  gateway_response?: any;
  payment_link_status?: string;
}

/**
 * The canonical `payment.payments.payment_status` vocabulary lives in
 * @bharatclap/shared so booking-service and payment-service cannot drift
 * apart; it is re-exported here for the callers that already import from this
 * repository.
 */
export { PAYMENT_STATUSES } from '@bharatclap/shared';
export type { PaymentStatus } from '@bharatclap/shared';

export class PaymentStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PaymentStateError';
  }
}

export function normalizePaymentStatus(status: string | undefined): PaymentStatus {
  if (!status) return 'Created';
  const s = String(status).trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (['captured', 'completed', 'paid', 'successful'].includes(s)) return 'Captured';
  if (['created', 'pending', 'initiated', 'not_required'].includes(s)) return 'Created';
  if (s === 'attempted') return 'Attempted';
  if (s === 'authorized') return 'Authorized';
  if (['failed', 'cancelled', 'expired'].includes(s)) return 'Failed';
  if (s === 'refunded') return 'Refunded';
  if (['partially_refunded', 'partially_refund'].includes(s)) return 'Partially_Refunded';
  throw new PaymentStateError(`Unsupported payment status: ${status}`);
}

export function isPaymentCaptured(status: string | undefined): boolean {
  if (!status) return false;
  const s = String(status).trim().toLowerCase().replace(/[\s-]+/g, '_');
  return ['captured', 'completed', 'paid', 'successful'].includes(s);
}

export const mapPaymentRow = (r: any): PaymentEntity => ({
  id: String(r.id),
  _id: String(r.id),
  booking_id: String(r.booking_id),
  bookingId: String(r.booking_id),
  user_id: String(r.user_id),
  userId: String(r.user_id),
  amount: Number(r.amount),
  currency: r.currency || 'INR',
  payment_method: r.payment_method,
  paid_via: r.payment_method,
  payment_status: r.payment_status,
  status: r.payment_status,
  razorpay_order_id: r.razorpay_order_id,
  razorpay_payment_id: r.razorpay_payment_id,
  razorpay_signature: r.razorpay_signature,
  transaction_id: r.transaction_id,
  correlation_id: r.correlation_id,
  refund_metadata: r.refund_metadata,
  status_history: Array.isArray(r.status_history) ? r.status_history : [],
  version: Number(r.version) || 1,
  legacy_mongo_id: r.legacy_mongo_id,
  created_at: new Date(r.created_at),
  createdAt: new Date(r.created_at),
  updated_at: new Date(r.updated_at),
  updatedAt: new Date(r.updated_at),
  payment_date: new Date(r.updated_at),
  gateway_response: r.refund_metadata || {},
  payment_link_status: r.booking_id ? 'linked' : 'pending',
});

export class PaymentRepository {
  private static get pool(): Pool {
    return getDb();
  }

  static async findById(id: string, client?: Pool | PoolClient): Promise<PaymentEntity | null> {
    const q = client || this.pool;
    const res = await q.query(
      `SELECT * FROM payment.payments WHERE id = public.try_uuid($1) OR legacy_mongo_id = $1 LIMIT 1`,
      [id]
    );
    return res.rows[0] ? mapPaymentRow(res.rows[0]) : null;
  }

  static async findByBookingId(bookingId: string, client?: Pool | PoolClient): Promise<PaymentEntity | null> {
    const q = client || this.pool;
    const res = await q.query(
      `SELECT * FROM payment.payments
       WHERE (booking_id = public.try_uuid($1)
         OR booking_id IN (SELECT id FROM booking.bookings WHERE legacy_mongo_id = $1 OR booking_id = $1))
       ORDER BY (payment_status = 'Captured') DESC, created_at DESC LIMIT 1`,
      [bookingId]
    );
    return res.rows[0] ? mapPaymentRow(res.rows[0]) : null;
  }

  static async findExistingPaid(bookingId: string, client?: Pool | PoolClient): Promise<PaymentEntity | null> {
    const q = client || this.pool;
    const res = await q.query(
      `SELECT * FROM payment.payments
       WHERE (booking_id = public.try_uuid($1)
         OR booking_id IN (SELECT id FROM booking.bookings WHERE legacy_mongo_id = $1 OR booking_id = $1))
         AND payment_status = 'Captured'
       ORDER BY created_at DESC LIMIT 1`,
      [bookingId]
    );
    return res.rows[0] ? mapPaymentRow(res.rows[0]) : null;
  }

  static async findPendingOrder(bookingId: string, maxAgeMinutes = 30): Promise<PaymentEntity | null> {
    const res = await this.pool.query(
      `SELECT * FROM payment.payments
       WHERE (booking_id = public.try_uuid($1)
         OR booking_id IN (SELECT id FROM booking.bookings WHERE legacy_mongo_id = $1 OR booking_id = $1))
         AND payment_status IN (${sqlPaymentStatusList(PENDING_PAYMENT_STATUSES)})
         AND razorpay_order_id IS NOT NULL
         AND created_at >= NOW() - ($2 || ' minutes')::interval
       ORDER BY created_at DESC LIMIT 1`,
      [bookingId, maxAgeMinutes]
    );
    return res.rows[0] ? mapPaymentRow(res.rows[0]) : null;
  }

  static async findByRazorpayPaymentId(razorpayPaymentId: string, client?: Pool | PoolClient): Promise<PaymentEntity | null> {
    const q = client || this.pool;
    const res = await q.query(
      `SELECT * FROM payment.payments WHERE razorpay_payment_id = $1 LIMIT 1`,
      [razorpayPaymentId]
    );
    return res.rows[0] ? mapPaymentRow(res.rows[0]) : null;
  }

  static async findByRazorpayOrderId(razorpayOrderId: string, client?: Pool | PoolClient): Promise<PaymentEntity | null> {
    const q = client || this.pool;
    const res = await q.query(
      `SELECT * FROM payment.payments WHERE razorpay_order_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [razorpayOrderId]
    );
    return res.rows[0] ? mapPaymentRow(res.rows[0]) : null;
  }

  static async findByTransactionId(transactionId: string, client?: Pool | PoolClient): Promise<PaymentEntity | null> {
    const q = client || this.pool;
    const res = await q.query(
      `SELECT * FROM payment.payments WHERE transaction_id = $1 LIMIT 1`,
      [transactionId]
    );
    return res.rows[0] ? mapPaymentRow(res.rows[0]) : null;
  }

  static async createPayment(data: {
    bookingId: string;
    userId: string;
    amount: number;
    currency?: string;
    paymentMethod?: string;
    paymentStatus?: string;
    razorpayOrderId?: string;
    razorpayPaymentId?: string;
    razorpaySignature?: string;
    transactionId?: string;
    correlationId?: string;
    refundMetadata?: any;
    statusHistory?: any[];
  }, client?: Pool | PoolClient): Promise<PaymentEntity> {
    const q = client || this.pool;
    const status = normalizePaymentStatus(data.paymentStatus);
    const history = JSON.stringify(data.statusHistory || [{
      status,
      timestamp: new Date().toISOString(),
      note: 'Payment created',
    }]);

    const res = await q.query(
      `INSERT INTO payment.payments (
         booking_id,
         user_id,
         amount,
         currency,
         payment_method,
         payment_status,
         razorpay_order_id,
         razorpay_payment_id,
         razorpay_signature,
         transaction_id,
         correlation_id,
         refund_metadata,
         status_history
       ) VALUES (
         (SELECT id FROM booking.bookings WHERE id = public.try_uuid($1) OR legacy_mongo_id = $1 OR booking_id = $1 LIMIT 1),
         (SELECT id FROM auth.users WHERE id = public.try_uuid($2) OR legacy_mongo_id = $2 LIMIT 1),
         $3,
         $4,
         $5,
         $6,
         $7,
         $8,
         $9,
         $10,
         $11,
         $12,
         $13::jsonb
       ) RETURNING *`,
      [
        data.bookingId,
        data.userId,
        data.amount,
        data.currency || 'INR',
        data.paymentMethod || 'online',
        status,
        data.razorpayOrderId || null,
        data.razorpayPaymentId || null,
        data.razorpaySignature || null,
        data.transactionId || null,
        data.correlationId || null,
        data.refundMetadata ? JSON.stringify(data.refundMetadata) : null,
        history,
      ]
    );

    return mapPaymentRow(res.rows[0]);
  }

  /**
   * Claim an idempotency key before the gateway order is created.
   *
   * The key is taken with INSERT ... ON CONFLICT DO NOTHING, so two concurrent
   * requests carrying the same key cannot both reach the gateway: the loser
   * gets no row back and has to reuse the winner's order. The claim row
   * carries no razorpay_order_id until the order actually exists.
   */
  static async reserveIdempotencyKey(data: {
    bookingId: string;
    userId: string;
    amount: number;
    currency?: string;
    paymentMethod?: string;
    idempotencyKey: string;
  }): Promise<{ reserved: boolean; payment: PaymentEntity | null }> {
    const status = 'Created';
    const history = JSON.stringify([
      { status, timestamp: new Date().toISOString(), note: 'Payment order requested' },
    ]);

    const res = await this.pool.query(
      `INSERT INTO payment.payments (
         booking_id,
         user_id,
         amount,
         currency,
         payment_method,
         payment_status,
         idempotency_key,
         status_history
       ) VALUES (
         (SELECT id FROM booking.bookings WHERE id = public.try_uuid($1) OR legacy_mongo_id = $1 OR booking_id = $1 LIMIT 1),
         (SELECT id FROM auth.users WHERE id = public.try_uuid($2) OR legacy_mongo_id = $2 LIMIT 1),
         $3,
         $4,
         $5,
         $6,
         $7,
         $8::jsonb
       )
       ON CONFLICT (user_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
       RETURNING *`,
      [
        data.bookingId,
        data.userId,
        data.amount,
        data.currency || 'INR',
        data.paymentMethod || 'online',
        status,
        data.idempotencyKey,
        history,
      ]
    );

    if (res.rows[0]) {
      return { reserved: true, payment: mapPaymentRow(res.rows[0]) };
    }

    // The key was already claimed by another request.
    const existing = await this.findByIdempotencyKey(data.userId, data.idempotencyKey);
    return { reserved: false, payment: existing };
  }

  static async findByIdempotencyKey(userId: string, idempotencyKey: string): Promise<PaymentEntity | null> {
    if (!userId || !idempotencyKey) return null;
    const res = await this.pool.query(
      `SELECT * FROM payment.payments
       WHERE user_id = (SELECT id FROM auth.users WHERE id = public.try_uuid($1) OR legacy_mongo_id = $1 LIMIT 1)
         AND idempotency_key = $2
       LIMIT 1`,
      [userId, idempotencyKey]
    );
    return res.rows[0] ? mapPaymentRow(res.rows[0]) : null;
  }

  /** Attach the created gateway order to a previously reserved row. */
  static async attachRazorpayOrder(paymentId: string, razorpayOrderId: string): Promise<void> {
    await this.pool.query(
      `UPDATE payment.payments
       SET razorpay_order_id = $2,
           updated_at = NOW()
       WHERE id = public.try_uuid($1)`,
      [paymentId, razorpayOrderId]
    );
  }

  /**
   * Bind an idempotency key to an existing payment row. The key is only set
   * when the row has none, so a row that already belongs to another key is
   * never rewritten and the unique index is never violated.
   */
  static async attachIdempotencyKey(paymentId: string, idempotencyKey: string): Promise<void> {
    await this.pool.query(
      `UPDATE payment.payments
       SET idempotency_key = $2,
           updated_at = NOW()
       WHERE id = public.try_uuid($1)
         AND idempotency_key IS NULL`,
      [paymentId, idempotencyKey]
    );
  }

  /**
   * Drop a reservation whose gateway order was never created, so the client
   * can retry with the same key instead of being locked out by a claim that
   * will never complete.
   */
  static async releaseIdempotencyReservation(paymentId: string): Promise<void> {
    await this.pool.query(
      `DELETE FROM payment.payments
       WHERE id = public.try_uuid($1)
         AND razorpay_order_id IS NULL
         AND payment_status = 'Created'`,
      [paymentId]
    );
  }

  static async upsertPaymentByRazorpayPaymentId(data: {
    razorpayPaymentId: string;
    razorpayOrderId?: string;
    razorpaySignature?: string;
    bookingId?: string;
    userId?: string;
    amount: number;
    currency?: string;
    paymentMethod?: string;
    paymentStatus?: string;
    transactionId?: string;
    correlationId?: string;
    gatewayResponse?: any;
    note?: string;
  }, client?: Pool | PoolClient): Promise<PaymentEntity> {
    const q = client || this.pool;
    const status = normalizePaymentStatus(data.paymentStatus);

    // First check if payment already exists. A gateway payment ID is globally
    // unique and must never be rebound to another booking, user, order or amount.
    const existing = await this.findByRazorpayPaymentId(data.razorpayPaymentId, q);

    if (existing) {
      let expectedBookingId: string | null = null;
      let expectedUserId: string | null = null;
      if (data.bookingId) {
        const bookingRes = await q.query(
          `SELECT id FROM booking.bookings
           WHERE id = public.try_uuid($1) OR legacy_mongo_id = $1 OR booking_id = $1 LIMIT 1`,
          [data.bookingId]
        );
        expectedBookingId = bookingRes.rows[0] ? String(bookingRes.rows[0].id) : null;
        if (!expectedBookingId) {
          throw new PaymentStateError('Payment booking binding could not be resolved');
        }
      }
      if (data.userId) {
        const userRes = await q.query(
          `SELECT id FROM auth.users
           WHERE id = public.try_uuid($1) OR legacy_mongo_id = $1 LIMIT 1`,
          [data.userId]
        );
        expectedUserId = userRes.rows[0] ? String(userRes.rows[0].id) : null;
        if (!expectedUserId) {
          throw new PaymentStateError('Payment user binding could not be resolved');
        }
      }

      const expectedMoney = Money.from(data.amount);
      const bindingMatches =
        (!expectedBookingId || expectedBookingId === existing.booking_id) &&
        (!expectedUserId || expectedUserId === existing.user_id) &&
        (!data.razorpayOrderId || !existing.razorpay_order_id || data.razorpayOrderId === existing.razorpay_order_id) &&
        expectedMoney.toPg() === Money.from(existing.amount).toPg() &&
        String(data.currency || 'INR').toUpperCase() === String(existing.currency || 'INR').toUpperCase();
      if (!bindingMatches) {
        throw new PaymentStateError('Razorpay payment is already bound to a different booking, user, order or amount');
      }
      if (existing.payment_status === 'Refunded' && status !== 'Refunded') {
        throw new PaymentStateError('Refunded payment cannot be captured again');
      }
      if (
        existing.payment_status === 'Partially_Refunded' &&
        !['Partially_Refunded', 'Refunded'].includes(status)
      ) {
        throw new PaymentStateError('Partially refunded payment cannot be restored to an unreduced state');
      }
      if (existing.payment_status === 'Captured' && status !== 'Captured') {
        throw new PaymentStateError('Captured payment cannot be downgraded by payment upsert');
      }

      const historyEntry = {
        status,
        timestamp: new Date().toISOString(),
        note: data.note || 'Razorpay payment verified',
      };
      const res = await q.query(
        `UPDATE payment.payments
         SET payment_status = $2,
             razorpay_order_id = COALESCE($3, razorpay_order_id),
             razorpay_signature = COALESCE($4, razorpay_signature),
             transaction_id = COALESCE($5, transaction_id),
             correlation_id = COALESCE($6, correlation_id),
             refund_metadata = COALESCE($7, refund_metadata),
             status_history = status_history || $8::jsonb,
             updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [
          existing.id,
          status,
          data.razorpayOrderId || null,
          data.razorpaySignature || null,
          data.transactionId || data.razorpayPaymentId,
          data.correlationId || null,
          data.gatewayResponse ? JSON.stringify(data.gatewayResponse) : null,
          JSON.stringify([historyEntry]),
        ]
      );
      return mapPaymentRow(res.rows[0]);
    } else {
      if (!data.bookingId || !data.userId) {
        throw new PaymentStateError('Booking and user are required for a new Razorpay payment');
      }
      // Insert new. The unique gateway-payment index arbitrates concurrent
      // verifies; reconcile the winner instead of surfacing a duplicate error.
      const inTransaction = typeof (q as PoolClient).release === 'function';
      if (inTransaction) await q.query('SAVEPOINT payment_upsert');
      try {
        return await this.createPayment({
          bookingId: data.bookingId,
          userId: data.userId,
          amount: data.amount,
          currency: data.currency || 'INR',
          paymentMethod: data.paymentMethod || 'online',
          paymentStatus: status,
          razorpayOrderId: data.razorpayOrderId,
          razorpayPaymentId: data.razorpayPaymentId,
          razorpaySignature: data.razorpaySignature,
          transactionId: data.transactionId || data.razorpayPaymentId,
          correlationId: data.correlationId,
          refundMetadata: data.gatewayResponse,
          statusHistory: [{
            status,
            timestamp: new Date().toISOString(),
            note: data.note || 'Razorpay payment verified',
          }],
        }, q);
      } catch (error: any) {
        if (error?.code !== '23505') {
          if (inTransaction) await q.query('ROLLBACK TO SAVEPOINT payment_upsert');
          throw error;
        }
        if (inTransaction) {
          await q.query('ROLLBACK TO SAVEPOINT payment_upsert');
          await q.query('RELEASE SAVEPOINT payment_upsert');
        }
        if (!(await this.findByRazorpayPaymentId(data.razorpayPaymentId, q))) {
          throw error;
        }
        return this.upsertPaymentByRazorpayPaymentId(data, q);
      }
    }
  }

  static async capturePaymentForOrder(data: {
    razorpayPaymentId: string;
    razorpayOrderId: string;
    razorpaySignature?: string;
    bookingId: string;
    userId: string;
    amount: number;
    currency?: string;
    paymentMethod?: string;
    correlationId?: string;
    gatewayResponse?: any;
    note?: string;
  }, client?: Pool | PoolClient): Promise<PaymentEntity> {
    const q = client || this.pool;
    const existingByPayment = await this.findByRazorpayPaymentId(data.razorpayPaymentId, q);
    let existing: PaymentEntity;

    if (existingByPayment) {
      const locked = await q.query(
        `SELECT * FROM payment.payments WHERE id = $1 FOR UPDATE`,
        [existingByPayment.id]
      );
      if (!locked.rows[0]) {
        throw new PaymentStateError('Razorpay payment disappeared during capture');
      }
      existing = mapPaymentRow(locked.rows[0]);
    } else {
      const orderRes = await q.query(
        `SELECT * FROM payment.payments
         WHERE razorpay_order_id = $1
         ORDER BY created_at DESC
         LIMIT 1
         FOR UPDATE`,
        [data.razorpayOrderId]
      );
      if (!orderRes.rows[0]) {
        throw new PaymentStateError('Razorpay order was not created by this server');
      }
      existing = mapPaymentRow(orderRes.rows[0]);
    }

    const bookingRes = await q.query(
      `SELECT id FROM booking.bookings
       WHERE id = public.try_uuid($1) OR legacy_mongo_id = $1 OR booking_id = $1 LIMIT 1`,
      [data.bookingId]
    );
    const expectedBookingId = bookingRes.rows[0] ? String(bookingRes.rows[0].id) : null;
    if (!expectedBookingId) {
      throw new PaymentStateError('Payment booking binding could not be resolved');
    }

    const userRes = await q.query(
      `SELECT id FROM auth.users
       WHERE id = public.try_uuid($1) OR legacy_mongo_id = $1 LIMIT 1`,
      [data.userId]
    );
    const expectedUserId = userRes.rows[0] ? String(userRes.rows[0].id) : null;
    if (!expectedUserId) {
      throw new PaymentStateError('Payment user binding could not be resolved');
    }

    const expectedMoney = Money.from(data.amount);
    const bindingMatches =
      existing.razorpay_order_id === data.razorpayOrderId &&
      existing.booking_id === expectedBookingId &&
      existing.user_id === expectedUserId &&
      (!existing.razorpay_payment_id || existing.razorpay_payment_id === data.razorpayPaymentId) &&
      expectedMoney.toPg() === Money.from(existing.amount).toPg() &&
      String(data.currency || 'INR').toUpperCase() === String(existing.currency || 'INR').toUpperCase();
    if (!bindingMatches) {
      throw new PaymentStateError('Razorpay capture does not match the server-created order binding');
    }
    if (existing.payment_status === 'Refunded') {
      throw new PaymentStateError('Refunded payment cannot be captured again');
    }
    if (existing.payment_status === 'Partially_Refunded') {
      throw new PaymentStateError('Partially refunded payment cannot be captured again');
    }

    const historyEntry = {
      status: 'Captured',
      timestamp: new Date().toISOString(),
      note: data.note || 'Razorpay capture verified against gateway',
    };
    const res = await q.query(
      `UPDATE payment.payments
       SET payment_status = 'Captured',
           razorpay_payment_id = $2,
           razorpay_signature = COALESCE($3, razorpay_signature),
           transaction_id = COALESCE($4, transaction_id),
           correlation_id = COALESCE($5, correlation_id),
           refund_metadata = COALESCE($6, refund_metadata),
           status_history = status_history || $7::jsonb,
           updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [
        existing.id,
        data.razorpayPaymentId,
        data.razorpaySignature || null,
        data.razorpayPaymentId,
        data.correlationId || null,
        data.gatewayResponse ? JSON.stringify(data.gatewayResponse) : null,
        JSON.stringify([historyEntry]),
      ]
    );
    return mapPaymentRow(res.rows[0]);
  }

  /**
   * Repairs QR payments created before the webhook credited the provider instead
   * of the booking customer. The payment id comes from the server-pinned QR row;
   * both replacement identities must resolve to real canonical rows.
   */
  static async reassignQrPaymentCustomer(
    paymentId: string,
    customerId: string,
    bookingId: string
  ): Promise<PaymentEntity | null> {
    const res = await this.pool.query(
      `UPDATE payment.payments p
       SET user_id = owner.customer_id,
           booking_id = owner.booking_id,
           updated_at = NOW()
       FROM (
         SELECT
           (SELECT id FROM auth.users
             WHERE id = public.try_uuid($2) OR legacy_mongo_id = $2 LIMIT 1) AS customer_id,
           (SELECT id FROM booking.bookings
             WHERE id = public.try_uuid($3) OR legacy_mongo_id = $3 LIMIT 1) AS booking_id
       ) owner
       WHERE p.id = public.try_uuid($1)
         AND p.booking_id = owner.booking_id
         AND owner.customer_id IS NOT NULL
         AND owner.booking_id IS NOT NULL
       RETURNING p.*`,
      [paymentId, customerId, bookingId]
    );
    return res.rows[0] ? mapPaymentRow(res.rows[0]) : null;
  }

  static async updatePaymentStatus(
    id: string,
    status: string,
    note?: string,
    client?: Pool | PoolClient
  ): Promise<PaymentEntity | null> {
    const q = client || this.pool;
    const normalized = normalizePaymentStatus(status);
    const currentRes = await q.query(
      `SELECT payment_status FROM payment.payments
       WHERE id = public.try_uuid($1) OR legacy_mongo_id = $1 LIMIT 1
       FOR UPDATE`,
      [id]
    );
    const current = currentRes.rows[0]?.payment_status as PaymentStatus | undefined;
    if (current === 'Captured' && !['Captured', 'Refunded', 'Partially_Refunded'].includes(normalized)) {
      throw new PaymentStateError('Captured payment cannot be downgraded');
    }
    if (current === 'Refunded' && normalized !== 'Refunded') {
      throw new PaymentStateError('Refunded payment is terminal');
    }
    if (
      current === 'Partially_Refunded' &&
      !['Partially_Refunded', 'Refunded'].includes(normalized)
    ) {
      throw new PaymentStateError('Partially refunded payment cannot be restored to an unreduced state');
    }
    const historyEntry = {
      status: normalized,
      timestamp: new Date().toISOString(),
      note: note || `Status updated to ${normalized}`,
    };

    const res = await q.query(
      `UPDATE payment.payments
       SET payment_status = $2,
           status_history = status_history || $3::jsonb,
           updated_at = NOW()
       WHERE id = public.try_uuid($1) OR legacy_mongo_id = $1
       RETURNING *`,
      [id, normalized, JSON.stringify([historyEntry])]
    );

    return res.rows[0] ? mapPaymentRow(res.rows[0]) : null;
  }

  static async findPayments(params: {
    userId?: string;
    bookingId?: string;
    paymentStatus?: string | string[];
    paymentMethod?: string;
    page?: number;
    limit?: number;
  }): Promise<{ payments: PaymentEntity[]; total: number }> {
    const conditions: string[] = [];
    const values: any[] = [];
    let idx = 1;

    if (params.userId) {
      conditions.push(
        `(p.user_id = public.try_uuid($${idx}) OR p.user_id IN (SELECT id FROM auth.users WHERE legacy_mongo_id = $${idx}))`
      );
      values.push(params.userId);
      idx++;
    }

    if (params.bookingId) {
      conditions.push(
        `(p.booking_id::text = $${idx} OR p.booking_id IN (
           SELECT id FROM booking.bookings WHERE legacy_mongo_id = $${idx} OR booking_id = $${idx}
         ))`
      );
      values.push(params.bookingId);
      idx++;
    }

    if (params.paymentStatus) {
      if (Array.isArray(params.paymentStatus)) {
        const mapped = params.paymentStatus.map(s => normalizePaymentStatus(s));
        conditions.push(`p.payment_status = ANY($${idx})`);
        values.push(mapped);
        idx++;
      } else {
        conditions.push(`p.payment_status = $${idx}`);
        values.push(normalizePaymentStatus(params.paymentStatus));
        idx++;
      }
    }

    if (params.paymentMethod) {
      conditions.push(`p.payment_method ILIKE $${idx}`);
      values.push(params.paymentMethod);
      idx++;
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const page = params.page || 1;
    const limit = params.limit || 20;
    const offset = (page - 1) * limit;

    const countRes = await this.pool.query(
      `SELECT COUNT(*)::int as count FROM payment.payments p ${whereClause}`,
      values
    );
    const total = countRes.rows[0]?.count || 0;

    const query = `
      SELECT p.*
      FROM payment.payments p
      ${whereClause}
      ORDER BY p.created_at DESC
      LIMIT $${idx} OFFSET $${idx + 1}
    `;
    values.push(limit, offset);

    const res = await this.pool.query(query, values);
    return {
      payments: res.rows.map(mapPaymentRow),
      total,
    };
  }

  // Aggregate dashboard stats computed over the FULL dataset (not one page),
  // so the admin payments dashboard shows correct totals regardless of paging.
  static async getPaymentStats(): Promise<{
    totalRevenue: number;
    todayRevenue: number;
    monthRevenue: number;
    successCount: number;
    pendingCount: number;
    failedCount: number;
  }> {
    const res = await this.pool.query(
      `SELECT
         COALESCE(SUM(amount) FILTER (WHERE payment_status = 'Captured'), 0)::numeric                        AS "totalRevenue",
         COALESCE(SUM(amount) FILTER (WHERE payment_status = 'Captured' AND created_at >= CURRENT_DATE), 0)::numeric AS "todayRevenue",
         COALESCE(SUM(amount) FILTER (WHERE payment_status = 'Captured' AND created_at >= DATE_TRUNC('month', CURRENT_DATE)), 0)::numeric AS "monthRevenue",
         COUNT(*) FILTER (WHERE payment_status = 'Captured')::int                                           AS "successCount",
         COUNT(*) FILTER (WHERE payment_status IN (${sqlPaymentStatusList(PENDING_PAYMENT_STATUSES)}))::int             AS "pendingCount",
         COUNT(*) FILTER (WHERE payment_status IN ('Failed', 'Refunded', 'Cancelled'))::int                AS "failedCount"
       FROM payment.payments`
    );
    const r = res.rows[0] || {};
    return {
      totalRevenue: Number(r.totalRevenue || 0),
      todayRevenue: Number(r.todayRevenue || 0),
      monthRevenue: Number(r.monthRevenue || 0),
      successCount: Number(r.successCount || 0),
      pendingCount: Number(r.pendingCount || 0),
      failedCount: Number(r.failedCount || 0),
    };
  }

  static async getAuthoritativeRevenueMetrics(): Promise<{
    totalRevenue: number;
    transactionCount: number;
    paymentMethodBreakdown: Array<{ method: string; total: number; count: number }>;
  }> {
    const totalsRes = await this.pool.query(
      `SELECT
         COALESCE(SUM(amount), 0)::numeric as total_revenue,
         COUNT(*)::int as transaction_count
       FROM payment.payments
       WHERE payment_status = 'Captured'`
    );

    const methodsRes = await this.pool.query(
      `SELECT
         COALESCE(payment_method, 'unknown') as method,
         COALESCE(SUM(amount), 0)::numeric as total,
         COUNT(*)::int as count
       FROM payment.payments
       WHERE payment_status = 'Captured'
       GROUP BY payment_method
       ORDER BY total DESC`
    );

    return {
      totalRevenue: Number(totalsRes.rows[0]?.total_revenue || 0),
      transactionCount: Number(totalsRes.rows[0]?.transaction_count || 0),
      paymentMethodBreakdown: methodsRes.rows.map(r => ({
        method: r.method,
        total: Number(r.total),
        count: Number(r.count),
      })),
    };
  }

  // ── Webhook Logging (IMMUTABLE, P0-5 atomic idempotency) ───────────
  static async upsertWebhookLog(data: {
    eventId: string;
    eventType: string;
    signatureValid: boolean;
    payload: any;
  }): Promise<{ log: any; isDuplicate: boolean }> {
    const res = await this.pool.query(
      `INSERT INTO payment.webhook_logs (
         event_id,
         event_type,
         signature_valid,
         received_at,
         result,
         payload
       ) VALUES ($1, $2, $3, NOW(), 'processing', $4::jsonb)
       ON CONFLICT (event_id) DO UPDATE
         SET received_at = EXCLUDED.received_at
       RETURNING *`,
      [data.eventId, data.eventType, data.signatureValid, JSON.stringify(data.payload)]
    );

    const log = res.rows[0];
    const isDuplicate = log.result === 'success';
    return { log, isDuplicate };
  }

  static async updateWebhookResult(eventId: string, result: string): Promise<void> {
    await this.pool.query(
      `UPDATE payment.webhook_logs SET result = $2 WHERE event_id = $1`,
      [eventId, result]
    );
  }

  // ── Payment Event Outbox ──────────────────────────────────────────
  static async createOutboxEvent(data: {
    eventId: string;
    eventType: string;
    payload: any;
  }, client?: Pool | PoolClient): Promise<void> {
    const q = client || this.pool;
    await q.query(
      `INSERT INTO payment.payment_event_outbox (
         event_id,
         event_type,
         payload,
         status
       ) VALUES ($1, $2, $3::jsonb, 'PENDING')
       ON CONFLICT (event_id) DO NOTHING`,
      [data.eventId, data.eventType, JSON.stringify(data.payload)]
    );
  }

  static async findPendingOutboxEvents(maxAttempts = 10, limit = 50): Promise<any[]> {
    const res = await this.pool.query(
      `SELECT * FROM payment.payment_event_outbox
       WHERE status = 'PENDING' AND attempts < $1
       ORDER BY created_at ASC
       LIMIT $2`,
      [maxAttempts, limit]
    );
    return res.rows;
  }

  static async claimOutboxEvent(id: string): Promise<boolean> {
    const res = await this.pool.query(
      `UPDATE payment.payment_event_outbox
       SET status = 'PROCESSING',
           attempts = attempts + 1,
           updated_at = NOW()
       WHERE id = $1 AND status = 'PENDING'
       RETURNING id`,
      [id]
    );
    return res.rowCount !== null && res.rowCount > 0;
  }

  static async updateOutboxStatus(id: string, status: 'PUBLISHED' | 'PENDING' | 'DLQ'): Promise<void> {
    await this.pool.query(
      `UPDATE payment.payment_event_outbox
       SET status = $2, updated_at = NOW()
       WHERE id = $1`,
      [id, status]
    );
  }

  static async moveToDlq(eventId: string, errorMessage: string, payload: any): Promise<void> {
    await this.pool.query(
      `INSERT INTO payment.payment_dlq (event_id, error_message, payload)
       VALUES ($1, $2, $3::jsonb)`,
      [eventId, errorMessage, JSON.stringify(payload)]
    );
  }
}
