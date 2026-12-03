/**
 * bookingAmendmentRepository.ts
 *
 * Data access for the amendment state machine:
 *   booking_amendments        (mutable, optimistic-locked via `version`)
 *   booking_amendment_events  (append-only audit history; immutability trigger)
 *   booking_amendment_payments(idempotent per-amendment price-delta adjustment)
 *
 * Design rules enforced here:
 *   * A status change is ALWAYS a compare-and-swap on (id, version, expected
 *     status set); the caller learns whether its write won the race by whether
 *     a row came back. This is what makes two simultaneous customer approvals
 *     produce exactly one effect.
 *   * `payable_amount`/`service_price` are only ever mutated inside
 *     applyExtendDelta(), which re-checks non-terminal status + version, so a
 *     mid-completion mutation is impossible (rowCount 0 => caller returns 409).
 *   * providerScheduleFree() locks the provider's live assignments so the
 *     interval-overlap decision and the booking write serialise against each
 *     other — the (provider, slot) unique index alone cannot see an interval.
 */
import { getDb } from '../config/db';
import { getCatalogBatch } from '../utils/internalApi';

/** Statuses that occupy a provider's calendar and therefore conflict on overlap. */
export const LIVE_ASSIGNMENT_STATUSES = [
  'pending', 'provider_searching', 'confirmed', 'accepted', 'on_the_way',
  'arrived', 'reached', 'delayed', 'in_progress', 'waiting_start_otp', 'waiting_end_otp',
];

/** Statuses past which a booking can no longer be amended. */
export const TERMINAL_STATUSES = [
  'completed', 'service_completed', 'cancelled', 'rejected', 'expired',
  'unassigned_timeout', 'no_availability',
];

export const canBeExtended = (status: string): boolean =>
  status === 'in_progress' || status === 'waiting_end_otp';

export interface BookingAmenityRow {
  id: string;
  booking_id: string;
  user_id: string;
  provider_id: string | null;
  subservice_id: string;
  address_id: string;
  status: string;
  estimated_duration: number;
  planned_end_time: Date | null;
  scheduled_at: Date | null;
  service_price: number;
  payable_amount: number;
  payment_method: string;
  version: number;
  created_at: Date | null;
}

export const BookingAmendmentRepository = {
  async getBooking(id: string, executor?: any): Promise<BookingAmenityRow | null> {
    const db = executor || getDb();
    const res = await db.query(
      `SELECT id, booking_id, user_id, provider_id, subservice_id, address_id, status,
              estimated_duration, planned_end_time, scheduled_at, service_price,
              payable_amount, payment_method, version, created_at
       FROM booking.bookings
       WHERE (id = public.try_uuid($1) OR booking_id = $1 OR legacy_mongo_id = $1)
         AND deleted_at IS NULL
       LIMIT 1`,
      [String(id)]
    );
    const r = res.rows[0];
    if (!r) return null;
    return {
      id: String(r.id),
      booking_id: r.booking_id,
      user_id: String(r.user_id),
      provider_id: r.provider_id ? String(r.provider_id) : null,
      subservice_id: String(r.subservice_id),
      address_id: String(r.address_id),
      status: r.status,
      estimated_duration: Number(r.estimated_duration || 0),
      planned_end_time: r.planned_end_time ? new Date(r.planned_end_time) : null,
      scheduled_at: r.scheduled_at ? new Date(r.scheduled_at) : null,
      service_price: Number(r.service_price || 0),
      payable_amount: Number(r.payable_amount || 0),
      payment_method: r.payment_method || 'cod',
      version: Number(r.version || 1),
      created_at: r.created_at ? new Date(r.created_at) : null,
    };
  },

  async createAmendment(input: {
    bookingId: string;
    kind: 'extend_time' | 'additional_work' | 'scope_change' | 'reschedule';
    requestedBy: 'customer' | 'provider';
    extraMinutes?: number | null;
    subserviceId?: string | null;
    quantity?: number | null;
    previousSnapshot?: any;
    proposedSnapshot?: any;
    idempotencyKey?: string | null;
  }, executor?: any): Promise<any> {
    const db = executor || getDb();
    const res = await db.query(
      `INSERT INTO booking.booking_amendments (
         booking_id, kind, status, requested_by, extra_minutes, subservice_id, quantity,
         previous_snapshot, proposed_snapshot, requested_at, idempotency_key
       ) VALUES (
         $1::uuid, $2, 'requested', $3, $4, $5::uuid, $6, $7::jsonb, $8::jsonb, NOW(), $9
       ) RETURNING *`,
      [
        input.bookingId, input.kind, input.requestedBy,
        input.extraMinutes ?? null, input.subserviceId ?? null, input.quantity ?? null,
        JSON.stringify(input.previousSnapshot ?? {}), JSON.stringify(input.proposedSnapshot ?? {}),
        input.idempotencyKey ?? null,
      ]
    );
    const row = res.rows[0];
    await this.appendEvent(row.id, 'requested', input.requestedBy, null, {
      kind: input.kind, extra_minutes: input.extraMinutes ?? null,
      subservice_id: input.subserviceId ?? null, quantity: input.quantity ?? null,
    }, db);
    return row;
  },

  async findById(id: string, executor?: any): Promise<any> {
    const db = executor || getDb();
    const res = await db.query(
      `SELECT * FROM booking.booking_amendments WHERE id = public.try_uuid($1) LIMIT 1`,
      [String(id)]
    );
    return res.rows[0] || null;
  },

  async findByIdForUpdate(id: string, client: any): Promise<any> {
    const res = await client.query(
      `SELECT * FROM booking.booking_amendments WHERE id = public.try_uuid($1) FOR UPDATE`,
      [String(id)]
    );
    return res.rows[0] || null;
  },

  async findPending(bookingId: string, kinds: string[], statuses: string[], executor?: any): Promise<any[]> {
    const db = executor || getDb();
    const res = await db.query(
      `SELECT * FROM booking.booking_amendments
       WHERE booking_id = $1::uuid
         AND kind = ANY($2::text[])
         AND status = ANY($3::text[])
       ORDER BY requested_at DESC`,
      [bookingId, kinds, statuses]
    );
    return res.rows;
  },

  async listByBooking(bookingId: string, executor?: any): Promise<any[]> {
    const db = executor || getDb();
    const res = await db.query(
      `SELECT * FROM booking.booking_amendments WHERE booking_id = $1::uuid ORDER BY requested_at DESC`,
      [bookingId]
    );
    return res.rows;
  },

  /**
   * Compare-and-swap a status change. Returns the updated row, or null when the
   * expected version/status no longer matches (someone else acted first).
   */
  async transition(input: {
    id: string;
    expectedVersion: number;
    fromStatuses: string[];
    toStatus: string;
    deltaAmount?: number | null;
    proposedSnapshot?: any;
    childBookingId?: string | null;
    markQuoted?: boolean;
    markCustomerApproved?: boolean;
    markApplied?: boolean;
    expiresAt?: Date | null;
    // Gate 4A scope_change repricing bookkeeping. Optional: extend / additional
    // work never pass these, so their behaviour is byte-for-byte unchanged.
    quoteVersion?: number | null;
    pricingSnapshotVersion?: number | null;
    refundIdempotencyKey?: string | null;
  }, executor?: any): Promise<any | null> {
    const db = executor || getDb();
    const setClauses: string[] = ['version = version + 1', 'updated_at = NOW()'];
    const params: any[] = [];
    const bind = (col: string, val: any, cast = '') => {
      params.push(val);
      setClauses.push(`${col} = $${params.length}${cast}`);
    };

    bind('status', input.toStatus);
    if (input.deltaAmount != null) bind('delta_amount', input.deltaAmount);
    if (input.proposedSnapshot != null) bind('proposed_snapshot', JSON.stringify(input.proposedSnapshot), '::jsonb');
    if (input.childBookingId != null) bind('child_booking_id', input.childBookingId, '::uuid');
    if (input.expiresAt != null) bind('expires_at', input.expiresAt);
    if (input.quoteVersion != null) bind('quote_version', input.quoteVersion);
    if (input.pricingSnapshotVersion != null) bind('pricing_snapshot_version', input.pricingSnapshotVersion);
    if (input.refundIdempotencyKey != null) bind('refund_idempotency_key', input.refundIdempotencyKey);
    if (input.markQuoted) setClauses.push('quoted_at = NOW()');
    if (input.markCustomerApproved) setClauses.push('customer_approved_at = NOW()');
    if (input.markApplied) setClauses.push('applied_at = NOW()');

    const idIdx = params.length + 1; params.push(input.id);
    const verIdx = params.length + 1; params.push(input.expectedVersion);
    const statIdx = params.length + 1; params.push(input.fromStatuses);

    const res = await db.query(
      `UPDATE booking.booking_amendments
       SET ${setClauses.join(', ')}
       WHERE id = public.try_uuid($${idIdx})
         AND version = $${verIdx}
         AND status = ANY($${statIdx}::text[])
       RETURNING *`,
      params
    );
    return res.rows[0] || null;
  },

  async appendEvent(
    amendmentId: string, event: string, actor: string, actorId: string | null, detail: any, executor?: any
  ): Promise<void> {
    const db = executor || getDb();
    await db.query(
      `INSERT INTO booking.booking_amendment_events (amendment_id, event, actor, actor_id, detail)
       VALUES ($1::uuid, $2, $3, $4::uuid, $5::jsonb)`,
      [String(amendmentId), event, actor, actorId || null, JSON.stringify(detail ?? {})]
    );
  },

  /**
   * The ONLY place an extend touches booking money. Runs inside the approve
   * transaction, under the caller's booking-version compare-and-swap and a
   * non-terminal status guard, so a concurrent completion can't be clobbered.
   */
  async applyExtendDelta(input: {
    bookingId: string;
    expectedVersion: number;
    extraMinutes: number;
    delta: number;
  }, client: any): Promise<any | null> {
    const res = await client.query(
      `UPDATE booking.bookings
       SET estimated_duration = estimated_duration + $2,
           planned_end_time   = planned_end_time + make_interval(mins => $2::int),
           service_price      = service_price + $3,
           payable_amount     = payable_amount + $3,
           amended_at         = NOW(),
           version            = version + 1,
           updated_at         = NOW()
       WHERE id = $1::uuid
         AND version = $4
         AND status NOT IN (${TERMINAL_STATUSES.map((_, i) => `$${5 + i}`).join(', ')})
       RETURNING *`,
      [input.bookingId, input.extraMinutes, input.delta, input.expectedVersion, ...TERMINAL_STATUSES]
    );
    return res.rows[0] || null;
  },

  async createAmendmentPayment(input: {
    amendmentId: string;
    bookingId: string;
    amount: number;
    method: 'cod' | 'upi' | 'prepaid' | 'online';
  }, client?: any): Promise<any> {
    const db = client || getDb();
    const res = await db.query(
      `INSERT INTO booking.booking_amendment_payments (amendment_id, booking_id, amount, method, status)
       VALUES ($1::uuid, $2::uuid, $3, $4, 'pending')
       ON CONFLICT (amendment_id) DO UPDATE SET amount = EXCLUDED.amount, updated_at = NOW()
       RETURNING *`,
      [input.amendmentId, input.bookingId, input.amount, input.method]
    );
    return res.rows[0];
  },

  async updateAmendmentPaymentLink(input: {
    amendmentId: string;
    paymentOrderRef: string;
    status: 'link_created' | 'collected' | 'failed';
    transactionId?: string | null;
    webhookIdempotencyKey?: string | null;
    collected?: boolean;
  }, executor?: any): Promise<any> {
    const db = executor || getDb();
    const res = await db.query(
      `UPDATE booking.booking_amendment_payments
       SET status = $2,
           payment_order_ref = COALESCE($3, payment_order_ref),
           transaction_id = COALESCE($4, transaction_id),
           webhook_idempotency_key = COALESCE($5, webhook_idempotency_key),
           collected_at = CASE WHEN $2 = 'collected' THEN NOW() ELSE collected_at END,
           updated_at = NOW()
       WHERE amendment_id = $1::uuid
       RETURNING *`,
      [input.amendmentId, input.status, input.paymentOrderRef, input.transactionId ?? null, input.webhookIdempotencyKey ?? null]
    );
    return res.rows[0] || null;
  },

  async getAmendmentPayment(amendmentId: string, executor?: any): Promise<any> {
    const db = executor || getDb();
    const res = await db.query(
      `SELECT * FROM booking.booking_amendment_payments WHERE amendment_id = $1::uuid LIMIT 1`,
      [amendmentId]
    );
    return res.rows[0] || null;
  },

  /**
   * Interval-overlap check for a provider's schedule over [from, to].
   * Pass the transaction client to LOCK the conflicting rows (FOR UPDATE) so
   * quote and approve serialise. Exclude the booking being extended.
   */
  async providerScheduleFree(input: {
    providerId: string;
    from: Date;
    to: Date;
    excludeBookingId: string;
    forUpdate?: boolean;
  }, executor?: any): Promise<boolean> {
    const db = executor || getDb();
    const res = await db.query(
      `SELECT 1 FROM booking.bookings
       WHERE provider_id = $1::uuid
         AND id <> $2::uuid
         AND deleted_at IS NULL
         AND status = ANY($3::text[])
         AND planned_end_time > $4
         AND scheduled_at < $5
       LIMIT 1${input.forUpdate ? ' FOR UPDATE' : ''}`,
      [input.providerId, input.excludeBookingId, LIVE_ASSIGNMENT_STATUSES, input.from, input.to]
    );
    return (res.rowCount || 0) === 0;
  },

  /**
   * Gate 4B. The provider's nearest LIVE assignments immediately before and
   * after `at` (their service windows only — the caller adds travel/buffer).
   * Non-locking: read BEFORE the authoritative transaction to pick the travel
   * origin (the previous job's address). Each row carries its own address_id so
   * the caller can batch-resolve coordinates via auth-service.
   */
  async getAdjacentProviderAssignments(input: {
    providerId: string;
    at: Date;
    excludeBookingId: string;
  }, executor?: any): Promise<{ previous: any | null; next: any | null }> {
    const db = executor || getDb();
    const baseSql = `
       SELECT id::text AS id, scheduled_at, booking_time, planned_end_time, address_id::text AS address_id, status
       FROM booking.bookings
       WHERE provider_id = $1::uuid
         AND id <> $2::uuid
         AND deleted_at IS NULL
         AND status = ANY($3::text[])`;
    const prev = await db.query(
      `${baseSql} AND COALESCE(planned_end_time, scheduled_at) <= $4::timestamptz
       ORDER BY COALESCE(planned_end_time, scheduled_at) DESC LIMIT 1`,
      [input.providerId, input.excludeBookingId, LIVE_ASSIGNMENT_STATUSES, input.at]
    );
    const nxt = await db.query(
      `${baseSql} AND scheduled_at >= $4::timestamptz
       ORDER BY scheduled_at ASC LIMIT 1`,
      [input.providerId, input.excludeBookingId, LIVE_ASSIGNMENT_STATUSES, input.at]
    );
    return { previous: prev.rows[0] || null, next: nxt.rows[0] || null };
  },

  /**
   * Gate 4B authoritative overlap check. Pass the transaction client so the
   * conflicting assignment rows are FOR UPDATE-locked: the interval decision
   * and the booking write serialise against a concurrent dispatch/extend for
   * the same provider (together with the provider-scope advisory lock).
   * Returns every live assignment whose service window intersects [from, to],
   * excluding the booking being amended. Travel time and the prep buffer are
   * folded into the widened [from, to] by the caller, so a positive rowCount
   * here means a real overlap once those guards are respected.
   */
  async findProviderScheduleConflicts(input: {
    providerId: string;
    from: Date;
    to: Date;
    excludeBookingId: string;
    forUpdate?: boolean;
  }, executor?: any): Promise<any[]> {
    const db = executor || getDb();
    const res = await db.query(
      `SELECT id::text AS id, scheduled_at, booking_time, planned_end_time, address_id::text AS address_id, status
       FROM booking.bookings
       WHERE provider_id = $1::uuid
         AND id <> $2::uuid
         AND deleted_at IS NULL
         AND status = ANY($3::text[])
         AND planned_end_time > $4
         AND scheduled_at < $5
       ORDER BY scheduled_at ASC${input.forUpdate ? ' FOR UPDATE' : ''}`,
      [input.providerId, input.excludeBookingId, LIVE_ASSIGNMENT_STATUSES, input.from, input.to]
    );
    return res.rows;
  },

  /**
   * Server-side extend delta: the catalog unit rate pro-rated over the extra
   * minutes. The provider confirms availability; the server owns the number.
   */
  async computeExtendDelta(subserviceId: string, extraMinutes: number): Promise<{ delta: number; ratePerMinute: number; basePrice: number; durationMinutes: number }> {
    const catalog = await getCatalogBatch([subserviceId], [], [], []);
    const sub: any = catalog.subservices.find((s: any) => String(s._id) === String(subserviceId));
    const basePrice = Number(sub?.base_price || 0);
    const durationMinutes = Number(sub?.duration_minutes || sub?.duration || 60) || 60;
    const ratePerMinute = basePrice / durationMinutes;
    const delta = Math.round(ratePerMinute * extraMinutes * 100) / 100;
    return { delta, ratePerMinute, basePrice, durationMinutes };
  },

  /** Flip any 'quoted' amendments past their expiry to 'expired' (idempotent sweep). */
  async expireStaleQuotes(executor?: any): Promise<number> {
    const db = executor || getDb();
    const res = await db.query(
      `UPDATE booking.booking_amendments
       SET status = 'expired', updated_at = NOW()
       WHERE status = 'quoted' AND expires_at IS NOT NULL AND expires_at < NOW()
       RETURNING id`
    );
    return res.rowCount || 0;
  },

  /**
   * Settlement netting: amount of amendment deltas ALREADY collected online
   * for this booking. Those rupees sit in the platform's Razorpay account, so
   * they must not be paid out again inside `settlement_outbox` (whose base is
   * payable_amount, which the extend delta incremented).
   */
  async sumCollectedOnlineDeltas(bookingId: string, executor?: any): Promise<number> {
    const db = executor || getDb();
    const res = await db.query(
      `SELECT COALESCE(SUM(amount), 0) AS total
       FROM booking.booking_amendment_payments
       WHERE booking_id = $1::uuid AND status = 'collected' AND method <> 'cod'`,
      [bookingId]
    );
    return Number(res.rows[0]?.total || 0);
  },

  /** All amendment delta rows for a booking (used by the refund sync). */
  async listAmendmentPayments(bookingId: string, executor?: any): Promise<any[]> {
    const db = executor || getDb();
    const res = await db.query(
      `SELECT p.id, p.amendment_id, p.booking_id, p.amount, p.method, p.status,
              p.transaction_id, p.collected_at, a.type AS amendment_type
       FROM booking.booking_amendment_payments p
       JOIN booking.booking_amendments a ON a.id = p.amendment_id
       WHERE p.booking_id = $1::uuid
       ORDER BY p.created_at`,
      [bookingId]
    );
    return res.rows;
  },

  /**
   * COD delta reconciliation on cancellation: deltas the customer never paid
   * (pending / link created but unpaid / failed) are waived so no future
   * collection or payout job can pick them up. Collected deltas are left to
   * the refund-service (they need a real money movement, not a waiver).
   */
  async waiveOpenDeltas(bookingId: string, reason: string, executor?: any): Promise<number> {
    const db = executor || getDb();
    const res = await db.query(
      `UPDATE booking.booking_amendment_payments
       SET status = 'waived', updated_at = NOW()
       WHERE booking_id = $1::uuid
         AND status IN ('pending', 'link_created', 'failed')
       RETURNING id`,
      [bookingId]
    );
    const n = res.rowCount || 0;
    if (n > 0) console.log(`[AMENDMENT] Waived ${n} unpaid delta(s) for booking ${bookingId} (${reason})`);
    return n;
  },

  // ── Gate 4A scope_change repricing ─────────────────────────────────────

  /** The booking's most-recent immutable financial snapshot (the current
   *  effective totals a scope change reprices AGAINST). NULL if none exists. */
  async getLatestFinancialSnapshot(bookingId: string, executor?: any): Promise<any | null> {
    const db = executor || getDb();
    const res = await db.query(
      `SELECT * FROM booking.booking_financial_snapshots
       WHERE booking_id = $1::uuid
       ORDER BY snapshot_version DESC LIMIT 1`,
      [bookingId]
    );
    return res.rows[0] || null;
  },

  /**
   * Append the NEXT immutable financial snapshot version for a booking from a
   * scope-change repricing. Never mutates a prior row: the version is computed
   * as MAX+1 inside the statement and guarded by the UNIQUE(booking_id,
   * snapshot_version) key (ON CONFLICT DO NOTHING), so a retried apply cannot
   * write a second row for the same version — it returns null and the caller
   * treats the write as already-done. The 009 immutability trigger (UPDATE or
   * DELETE forbidden) is untouched; this is INSERT-only.
   */
  async writeFinancialSnapshot(input: {
    bookingId: string;
    reason: string;
    grossServiceValue: number;
    serviceGstRatePct: number;
    serviceGstAmount: number;
    platformFee: number;         // GST-inclusive customer platform fee
    platformFeeBase: number;
    platformFeeGst: number;
    commissionPct: number;
    commissionAmount: number;
    commissionGstAmount: number;
    tdsAmount: number;
    tcsAmount: number;
    providerNet: number;
    customerPayable: number;
    codDueAmount: number;
    taxRegime: string;
    commissionRuleVersion: number | null;
    commissionRuleSource: string;
    platformFeeRuleVersion: number | null;
    platformFeeSource: string;
    taxConfigVersion: string;
    taxConfigSource: string;
    calcInputs: any;
    discountAmount?: number;
    couponCode?: string | null;
    // Customer reschedule fee, recorded in its OWN component (never merged
    // into platform_fee). Omitted (null) by every non-reschedule writer, so
    // extend / scope-change snapshots stay byte-for-byte unchanged.
    rescheduleFee?: number | null;
  }, client: any): Promise<{ snapshotVersion: number; id: string } | null> {
    const res = await client.query(
      `WITH nxt AS (
         SELECT COALESCE(MAX(snapshot_version), 0) + 1 AS v
         FROM booking.booking_financial_snapshots WHERE booking_id = $1::uuid
       )
       INSERT INTO booking.booking_financial_snapshots (
         booking_id, snapshot_version, base_price, slot_charge, surge, coupon_code,
         discount_amount, platform_fee, commission_amount, gst_amount, provider_share,
         customer_payable, currency, reason,
         service_gst_rate_pct, service_gst_amount, platform_fee_base, platform_fee_gst,
         platform_fee_rule_version, commission_pct, tax_regime, cod_due_amount, provider_net_amount,
         commission_gst_amount, tds_amount, tcs_amount,
         commission_rule_version, commission_rule_source, platform_fee_source,
         tax_config_version, tax_config_source, calc_inputs, reschedule_fee
       )
       SELECT
         $1::uuid, nxt.v, $2, 0, 0, $3,
         $4, $5, $6, $7, $8,
         $9, 'INR', $10,
         $11, $12, $13, $14,
         $15, $16, $17, $18, $19,
         $20, $21, $22,
         $23, $24, $25,
         $26, $27, $28::jsonb, $29
       FROM nxt
       ON CONFLICT (booking_id, snapshot_version) DO NOTHING
       RETURNING id, snapshot_version`,
      [
        input.bookingId,
        input.grossServiceValue, input.couponCode ?? null,
        input.discountAmount ?? 0, input.platformFee, input.commissionAmount, input.serviceGstAmount, input.providerNet,
        input.customerPayable, input.reason,
        input.serviceGstRatePct, input.serviceGstAmount, input.platformFeeBase, input.platformFeeGst,
        input.platformFeeRuleVersion ?? 1, input.commissionPct, input.taxRegime, input.codDueAmount, input.providerNet,
        input.commissionGstAmount, input.tdsAmount, input.tcsAmount,
        input.commissionRuleVersion, input.commissionRuleSource, input.platformFeeSource,
        input.taxConfigVersion, input.taxConfigSource, JSON.stringify(input.calcInputs ?? {}),
        input.rescheduleFee ?? null,
      ]
    );
    const r = res.rows[0];
    return r ? { snapshotVersion: Number(r.snapshot_version), id: String(r.id) } : null;
  },

  /**
   * The ONLY place a scope_change mutates booking money/duration. Runs inside
   * the approve transaction under the caller's booking.version compare-and-swap
   * and a non-terminal status guard, mirroring applyExtendDelta. A concurrent
   * completion yields rowCount 0 => the caller returns 409, never a
   * mid-completion write. grossDelta moves service_price; payableDelta moves
   * payable_amount (either may be negative for a reduction).
   */
  async applyScopeChange(input: {
    bookingId: string;
    expectedVersion: number;
    estimatedDuration?: number | null;
    grossDelta: number;
    payableDelta: number;
    subserviceId?: string | null;
    plannedEndTime?: Date | null;
    scheduledAt?: Date | null;
    bookingTime?: string | null;
  }, client: any): Promise<any | null> {
    const setClauses = [
      'service_price = service_price + $2',
      'payable_amount = payable_amount + $3',
      'amended_at = NOW()',
      'version = version + 1',
      'updated_at = NOW()',
    ];
    const params: any[] = [input.bookingId, input.grossDelta, input.payableDelta];
    if (input.estimatedDuration != null) {
      params.push(input.estimatedDuration);
      setClauses.push(`estimated_duration = $${params.length}`);
    }
    if (input.subserviceId) {
      params.push(input.subserviceId);
      setClauses.push(`subservice_id = $${params.length}::uuid`);
    }
    // Gate 4B: persist the schedule end the validation cleared against. The
    // caller only passes this once the window has been re-checked authoritative
    // (overlap + travel + prep buffer) inside this same transaction; a change
    // to scheduled_at (customer-approved reschedule) is applied separately by
    // the controller before this money/duration write.
    if (input.plannedEndTime != null) {
      params.push(input.plannedEndTime);
      setClauses.push(`planned_end_time = $${params.length}::timestamptz`);
    }
    // Gate 4B req 8: a customer-approved reschedule moves the visit start. It
    // is folded into the SAME compare-and-swap as the money/duration write so a
    // reschedule can never commit independently of the schedule revalidation
    // that cleared it (single atomic authoritative write).
    if (input.scheduledAt != null) {
      params.push(input.scheduledAt);
      setClauses.push(`scheduled_at = $${params.length}::timestamptz`);
    }
    if (input.bookingTime != null) {
      params.push(input.bookingTime);
      setClauses.push(`booking_time = $${params.length}`);
    }
    params.push(input.expectedVersion);
    const verIdx = params.length;
    const termStart = params.length + 1;
    params.push(...TERMINAL_STATUSES);
    const res = await client.query(
      `UPDATE booking.bookings
       SET ${setClauses.join(', ')}
       WHERE id = $1::uuid
         AND version = $${verIdx}
         AND status NOT IN (${TERMINAL_STATUSES.map((_, i) => `$${termStart + i}`).join(', ')})
       RETURNING *`,
      params
    );
    return res.rows[0] || null;
  },

  /**
   * Create the negative-delta refund OBLIGATION (a decrease is a refund, never
   * a negative payment row). Idempotent on amendment_id (uq_amendment_refund_
   * amendment): a retried apply returns null because the obligation already
   * exists. The refund is NOT completed here — status stays 'pending' until
   * Gate 4C confirms gateway settlement.
   */
  async createRefundObligation(input: {
    amendmentId: string;
    bookingId: string;
    amount: number;
    reason: string;
    idempotencyKey: string;
  }, client: any): Promise<any | null> {
    const res = await client.query(
      `INSERT INTO booking.booking_amendment_refunds (amendment_id, booking_id, amount, status, reason, idempotency_key)
       VALUES ($1::uuid, $2::uuid, $3, 'pending', $4, $5)
       ON CONFLICT (amendment_id) DO NOTHING
       RETURNING id, amendment_id, booking_id, amount, status, idempotency_key`,
      [input.amendmentId, input.bookingId, Math.abs(input.amount), input.reason, input.idempotencyKey]
    );
    return res.rows[0] || null;
  },

  async getRefundObligation(amendmentId: string, executor?: any): Promise<any | null> {
    const db = executor || getDb();
    const res = await db.query(
      `SELECT * FROM booking.booking_amendment_refunds WHERE amendment_id = $1::uuid LIMIT 1`,
      [amendmentId]
    );
    return res.rows[0] || null;
  },
};
