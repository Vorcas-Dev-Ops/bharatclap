/**
 * scopeChangeController.ts — Gate 4A: scope-change repricing lifecycle.
 *
 * Provider (or customer) proposes an add / reduce of work on a live booking.
 * The SERVER owns every number: the revised scope is priced from the catalog
 * (never a client price), the tax / commission / platform-fee breakdown comes
 * from the amendment-only configurable resolver (calculateSettlement + fee
 * rules), and the customer approves a fixed quote that expires.
 *
 * Financial gating (Gate 4A rules, enforced here):
 *   * ZERO delta     -> applied atomically now; a new immutable financial
 *                       snapshot version is written; booking money unchanged.
 *   * NEGATIVE delta -> applied atomically now (payable reduced) + a refund
 *                       OBLIGATION row is created in 'pending'. The refund is
 *                       NEVER marked complete here (Gate 4C settles it).
 *   * POSITIVE delta -> the booking is NOT mutated and NO final snapshot is
 *                       written until a VERIFIED additional-payment capture.
 *                       4A records the approval + an 'online' payment
 *                       obligation only; collection is finalised in Gate 4C.
 *
 * Deliberately NOT in this gate (reported as such): schedule-conflict / next-
 * booking / travel / prep-buffer validation (Gate 4B) and gateway capture /
 * refund settlement / ledger posting (Gate 4C). The live quote engine, its
 * contract and its HMAC are untouched — this path is amendment-only.
 */
import { Response } from 'express';
import { AuthRequest } from '../../middleware/authMiddleware';
import { getDb } from '../../config/db';
import { withTransaction, resolveAddressCoordinates } from '@bharatclap/shared';
import {
  BookingAmendmentRepository,
  TERMINAL_STATUSES,
} from '../../repositories/bookingAmendmentRepository';
import { pricingEngine } from '../../services/pricingEngine';
import { FeeShadowValidator } from '../../services/feeShadowValidator';
import {
  getCatalogBatch,
  getAddressesBatch,
  getTravelEstimate,
  getAssignCandidates,
  checkAssignEligibility,
  sendNotification,
  sendProviderNotification,
  createAmendmentCollectionLink,
} from '../../utils/internalApi';
import { lockProviderAdvisory } from '../../utils/providerLock';
import {
  ServiceWindow,
  revisedDurationFromSnapshot,
  sumCatalogDurations,
  resolveServiceStart,
  computeServiceWindow,
  categorizeConflict,
} from '../../services/scheduleValidation';
import {
  assertOwner,
  assertAssignedProvider,
  findOpenAmendment,
  isExpired,
  shapeAmendment,
} from './amendmentController';
import {
  resolveAmendmentRates,
  AmendmentPricingConfigError,
  type FeeScopeContext,
} from '../../services/amendmentPricing/amendmentPricingConfig';
import {
  computeAmendmentBreakdown,
  computeRepricingDelta,
  type AmendmentPaymentType,
} from '../../services/amendmentPricing/amendmentPricingResolver';
import {
  GracePolicyRepository,
  GracePolicyUnavailableError,
  resolveModifyFee,
} from '../../repositories/gracePolicyRepository';

const QUOTE_VALIDITY_MINUTES = Number(process.env.AMENDMENT_QUOTE_VALIDITY_MINUTES) || 60;
// Gate 4B configurable service-preparation buffer: the clear/reset time the
// provider needs at the job before a subsequent booking can start. Defaults to
// 15 minutes when unset (never silently 0).
const PREP_BUFFER_MINUTES = Number(process.env.AMENDMENT_SERVICE_PREP_BUFFER_MINUTES) || 15;

const fail = (res: Response, status: number, message: string, error?: string): void => {
  res.status(status).json({ error: error || 'SCOPE_CHANGE_ERROR', message });
};

interface ProposedItem { subserviceId: string; quantity: number; }

/** Validate + normalise the proposed scope body. Returns items or an error string. */
const parseProposedScope = (body: any): { items: ProposedItem[]; error?: string } => {
  const raw = Array.isArray(body?.items) ? body.items : [];
  if (raw.length === 0) return { items: [], error: 'items must be a non-empty array of { subservice_id, quantity }' };
  const items: ProposedItem[] = [];
  for (const it of raw) {
    const subserviceId = String(it?.subservice_id || '');
    const quantity = Number(it?.quantity ?? 1);
    if (!subserviceId) return { items: [], error: 'every item needs a subservice_id' };
    if (!Number.isInteger(quantity) || quantity < 1) return { items: [], error: 'every item quantity must be a positive integer' };
    items.push({ subserviceId, quantity });
  }
  return { items };
};

const mapPaymentType = (bookingMethod: string): AmendmentPaymentType =>
  bookingMethod === 'cash' ? 'cod' : 'online';

/**
 * Compute the amended breakdown + delta for a proposed scope, priced entirely
 * server-side. Throws AmendmentPricingConfigError (fail-closed) when a rate has
 * no configured source; callers surface that as 503, never a silent default.
 */
const priceRevisedScope = async (
  booking: any,
  currentSnapshot: any,
  items: ProposedItem[],
  estimatedDuration: number | null
) => {
  // Server-authoritative taxable gross for the revised scope: resolve every
  // item's UNIT PRICE from the catalog (never a client price) and reuse the
  // pricingEngine for the SUBTOTAL only. calculateQuote multiplies the
  // caller-supplied items[].price for fixed_package models, so we must hand it
  // the catalog base_price (same pattern as the legacy extend-quote path in
  // amendmentController). We deliberately ignore its tax line (that path
  // hard-codes 18%) and rebuild the statutory breakdown with the
  // amendment-only configurable resolver instead.
  const catalog = await getCatalogBatch(items.map((i) => i.subserviceId), [], [], []);
  const byId = new Map<string, any>();
  for (const s of catalog.subservices || []) byId.set(String(s._id ?? (s as any).id), s);
  const pricedItems = items.map((i) => {
    const sub = byId.get(String(i.subserviceId));
    const unit = sub ? Number(sub.base_price) : NaN;
    if (!sub || !Number.isFinite(unit) || unit < 0) {
      // Fail closed: an unresolvable catalog price must never be silently
      // treated as 0 (that would quote a bogus, hugely negative delta).
      throw new AmendmentPricingConfigError(
        'REVISED_GROSS_UNRESOLVED',
        `Catalog did not resolve a base price for subservice ${i.subserviceId}; refusing to quote from a zero price.`
      );
    }
    return { subserviceId: i.subserviceId, quantity: i.quantity, price: unit };
  });

  const quote = await pricingEngine.calculateQuote({
    userId: booking.user_id,
    items: pricedItems,
    scheduledDate: booking.planned_end_time || booking.scheduled_at || new Date(),
  } as any);
  const revisedGross = Number(quote?.subtotal ?? 0);
  if (!Number.isFinite(revisedGross) || revisedGross < 0) {
    throw new AmendmentPricingConfigError('REVISED_GROSS_UNRESOLVED', 'Catalog could not resolve the revised scope subtotal.');
  }

  // Tax regime from the primary subservice (catalog), else the snapshot's —
  // fail closed when neither declares one (closure condition C).
  const primary = byId.get(String(items[0].subserviceId)) as any;
  const taxRegime: any = (primary?.tax_regime) || currentSnapshot?.tax_regime;
  if (!taxRegime) {
    // Fail closed: no catalog regime and no snapshot regime means the tax
    // configuration for this transaction cannot be established — never price
    // under a guessed SECTION_9_5_ECO default.
    throw new AmendmentPricingConfigError(
      'TAX_REGIME_NOT_CONFIGURED',
      'Neither the catalog subservice nor the current financial snapshot declares a tax regime; refusing to price under a guessed regime.'
    );
  }

  const providerProfile = {
    isPanVerified: currentSnapshot?.provider_pan_verified !== false,
    isGstRegistered: false,
  };

  const feeScope: FeeScopeContext = {
    providerId: booking.provider_id || null,
    subserviceId: items[0].subserviceId,
    categoryId: primary?.category_id || null,
    cityId: primary?.city_id || null,
  };

  const rates = await resolveAmendmentRates({
    taxRegime,
    feeScope,
    grossServiceValue: revisedGross,
    membershipCommissionPct: currentSnapshot?.commission_pct != null ? Number(currentSnapshot.commission_pct) : null,
    loadActiveFeeRules: () => FeeShadowValidator.loadActiveRules(),
    at: new Date(),
  });

  const paymentType = mapPaymentType(booking.payment_method);
  const proposedBreakdown = computeAmendmentBreakdown({
    grossServiceValue: revisedGross,
    rates,
    provider: providerProfile,
    paymentType,
  });

  const currentGross = Number(currentSnapshot?.base_price ?? booking.service_price ?? 0);
  const currentPayable = Number(currentSnapshot?.customer_payable ?? booking.payable_amount ?? 0);
  const currentProviderNet = Number(currentSnapshot?.provider_net_amount ?? 0);

  const delta = computeRepricingDelta({
    currentCustomerPayable: currentPayable,
    proposedCustomerPayable: proposedBreakdown.customerFinalPayable,
    currentProviderNet,
    proposedProviderNet: proposedBreakdown.providerNet,
  });

  return {
    revisedGross,
    estimatedDuration,
    paymentType,
    rates,
    proposedBreakdown,
    delta,
    currentSnapshotSummary: {
      base_price: currentGross,
      customer_payable: currentPayable,
      provider_net_amount: currentProviderNet,
      snapshot_version: currentSnapshot?.snapshot_version ?? null,
      tax_regime: currentSnapshot?.tax_regime ?? null,
    },
  };
};

// ─────────────────────────────────────────────────────────────────────────
// REQUEST  (customer or the assigned provider proposes the scope change)
// ─────────────────────────────────────────────────────────────────────────

// @route POST /api/bookings/:id/scope-change/request
export const requestScopeChange = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const booking = await BookingAmendmentRepository.getBooking(req.params.id);
    if (!booking) return fail(res, 404, 'Booking not found', 'NOT_FOUND');

    const isCustomer = await (async () => {
      try { return await assertOwnerQuiet(req, booking.user_id); } catch { return false; }
    })();
    const isProvider = booking.provider_id ? await assertAssignedProviderQuiet(req, booking.provider_id) : false;
    if (!isCustomer && !isProvider) return fail(res, 403, 'Not authorized for this booking', 'NOT_OWNER');

    if (TERMINAL_STATUSES.includes(booking.status)) {
      return fail(res, 422, 'Scope cannot change on a closed job', 'BOOKING_CLOSED');
    }
    const { items, error } = parseProposedScope(req.body);
    if (error) return fail(res, 400, error, 'INVALID_SCOPE');

    if (await findOpenAmendment(booking.id, 'scope_change')) {
      return fail(res, 409, 'A scope change is already pending on this booking', 'SCOPE_CHANGE_PENDING');
    }

    const requestedBy = isCustomer ? 'customer' : 'provider';

    // Freeze the just-booked modify grace fee at REQUEST time. Evaluated from the
    // ACTIVE versioned policy against booking.created_at; the resolved fee +
    // policy_version stay fixed for the quote's lifetime, so a later policy bump
    // cannot change an issued quote. FAIL CLOSED: no policy -> never a silent free
    // modification.
    const requestNow = new Date();
    let modifyFee: number;
    let modifyWaiver: string | null;
    let modifyPolicyVersion: number;
    try {
      const policy = await GracePolicyRepository.getActivePolicy();
      const info = resolveModifyFee(policy, { created_at: booking.created_at }, requestNow);
      modifyFee = info.fee; modifyWaiver = info.waiver_reason; modifyPolicyVersion = info.policy_version;
    } catch (e) {
      if (e instanceof GracePolicyUnavailableError) {
        return fail(res, 503, 'Grace policy unavailable; cannot quote the amendment fee', 'GRACE_POLICY_UNAVAILABLE');
      }
      throw e;
    }

    const amendment = await BookingAmendmentRepository.createAmendment({
      bookingId: booking.id,
      kind: 'scope_change',
      requestedBy,
      subserviceId: items[0].subserviceId,
      quantity: items.reduce((s, i) => s + i.quantity, 0),
      previousSnapshot: {
        booking_id: booking.booking_id,
        status: booking.status,
        service_price: booking.service_price,
        payable_amount: booking.payable_amount,
      },
      proposedSnapshot: {
        requested_items: items,
        estimated_duration: req.body.estimated_duration != null ? Number(req.body.estimated_duration) : null,
        reason: String(req.body.reason || ''),
        // Frozen just-booked grace modify fee (server-authoritative at request).
        modify_fee: modifyFee,
        modify_waiver_reason: modifyWaiver,
        modify_policy_version: modifyPolicyVersion,
        grace_requested_at: requestNow.toISOString(),
        created_at: booking.created_at ? new Date(booking.created_at).toISOString() : null,
        computed_by: 'server',
        status: 'awaiting_quote',
      },
    });

    res.status(201).json({ message: 'Scope change requested', amendment: shapeAmendment(amendment) });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
};

// ─────────────────────────────────────────────────────────────────────────
// QUOTE  (assigned provider confirms; the SERVER prices the revised scope)
// ─────────────────────────────────────────────────────────────────────────

// @route POST /api/bookings/:id/scope-change/quote
export const quoteScopeChange = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const booking = await BookingAmendmentRepository.getBooking(req.params.id);
    if (!booking) return fail(res, 404, 'Booking not found', 'NOT_FOUND');
    if (!(await assertAssignedProvider(req, booking.provider_id, res))) return;

    const amendment = await findOpenAmendment(booking.id, 'scope_change', 'requested');
    if (!amendment) return fail(res, 404, 'No pending scope-change request to quote', 'NO_REQUEST');

    const snap = amendment.proposed_snapshot || {};
    const items: ProposedItem[] = (snap.requested_items || []).map((i: any) => ({
      subserviceId: String(i.subserviceId || i.subservice_id),
      quantity: Number(i.quantity ?? 1),
    }));
    if (items.length === 0) return fail(res, 409, 'Scope request has no valid items', 'INVALID_SCOPE');

    const currentSnapshot = await BookingAmendmentRepository.getLatestFinancialSnapshot(booking.id);

    let priced: any;
    try {
      priced = await priceRevisedScope(booking, currentSnapshot, items, snap.estimated_duration ?? null);
    } catch (e: any) {
      if (e instanceof AmendmentPricingConfigError) {
        return fail(res, 503, `Pricing configuration incomplete: ${e.message}`, e.code);
      }
      throw e;
    }

    const expiresAt = new Date(Date.now() + QUOTE_VALIDITY_MINUTES * 60000);
    const quoteVersion = Number(amendment.quote_version || 1);

    // Gate 4B advisory schedule check at quote time. The quote is about PRICE,
    // so this never blocks it (fail-open on any travel/validation unavailability
    // — approve re-decides authoritatively inside the transaction). It surfaces
    // an early warning so the provider can adjust scope or propose a reschedule.
    const quoteServiceStart = resolveServiceStart({ scheduledAt: booking.scheduled_at });
    const scheduleImpact = await resolveScheduleImpact(booking, items, priced.estimatedDuration ?? null, quoteServiceStart).catch(() => ({
      validated: false, outcome: 'ADVISORY_ERROR', note: 'Advisory schedule check failed; approve re-checks authoritatively.', computed_by: 'server',
    }));

    const proposedSnapshot = {
      requested_items: items,
      estimated_duration: priced.estimatedDuration,
      reason: snap.reason || '',
      revised_gross: priced.revisedGross,
      delta: priced.delta,
      breakdown: priced.proposedBreakdown,
      config: priced.rates.config,
      current_snapshot: priced.currentSnapshotSummary,
      // Carry the FROZEN request-time modify fee forward unchanged: the quote fee
      // is immutable for its lifetime (a policy bump / re-quote cannot alter the
      // grace decision made when the customer first requested the change).
      modify_fee: Number(snap.modify_fee ?? 0),
      modify_waiver_reason: snap.modify_waiver_reason ?? null,
      modify_policy_version: snap.modify_policy_version ?? null,
      grace_requested_at: snap.grace_requested_at ?? null,
      // Gate 4B: advisory at quote (validated=false unless clearly free). The
      // authoritative result is written over this at approve, inside the txn.
      schedule_impact: scheduleImpact,
      computed_by: 'server',
      quote_version: quoteVersion,
      status: 'quoted',
    };

    const updated = await BookingAmendmentRepository.transition({
      id: String(amendment.id), expectedVersion: Number(amendment.version),
      fromStatuses: ['requested'], toStatus: 'quoted',
      deltaAmount: priced.delta.customerPayableDelta,
      expiresAt, markQuoted: true, quoteVersion,
      proposedSnapshot,
    });
    if (!updated) return fail(res, 409, 'Scope request changed concurrently; please retry', 'CONCURRENT_MODIFICATION');

    await BookingAmendmentRepository.appendEvent(String(amendment.id), 'quoted', 'provider', booking.provider_id || null, {
      delta_amount: priced.delta.customerPayableDelta, direction: priced.delta.direction,
    });

    sendNotification(booking.user_id, 'Scope change quote ready',
      `Your provider quoted a scope change (net ${priced.delta.direction === 'increase' ? '+' : priced.delta.direction === 'decrease' ? '-' : ''}₹${Math.abs(priced.delta.customerPayableDelta)}). Review and approve.`,
      'booking_alert', { booking_id: booking.id, amendment_id: String(amendment.id) }).catch(() => {});

    res.json({ message: 'Scope change quoted', amendment: shapeAmendment(updated) });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
};

// ─────────────────────────────────────────────────────────────────────────
// OFF-RAMPS: provider rejects the request; customer declines the quote
// ─────────────────────────────────────────────────────────────────────────

// @route POST /api/bookings/:id/scope-change/reject
export const rejectScopeChange = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const booking = await BookingAmendmentRepository.getBooking(req.params.id);
    if (!booking) return fail(res, 404, 'Booking not found', 'NOT_FOUND');
    if (!(await assertAssignedProvider(req, booking.provider_id, res))) return;

    const amendment = await findOpenAmendment(booking.id, 'scope_change', 'requested');
    if (!amendment) return fail(res, 404, 'No pending scope-change request to reject', 'NO_REQUEST');

    const updated = await BookingAmendmentRepository.transition({
      id: String(amendment.id), expectedVersion: Number(amendment.version),
      fromStatuses: ['requested'], toStatus: 'provider_rejected',
    });
    if (!updated) return fail(res, 409, 'Request changed concurrently; please retry', 'CONCURRENT_MODIFICATION');
    await BookingAmendmentRepository.appendEvent(String(amendment.id), 'provider_rejected', 'provider', booking.provider_id || null, { reason: req.body?.reason || null });
    res.json({ message: 'Scope change rejected', amendment: shapeAmendment(updated) });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
};

// @route POST /api/bookings/:id/scope-change/decline
export const declineScopeChange = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const booking = await BookingAmendmentRepository.getBooking(req.params.id);
    if (!booking) return fail(res, 404, 'Booking not found', 'NOT_FOUND');
    if (!(await assertOwner(req, booking.user_id, res))) return;

    const amendment = await findOpenAmendment(booking.id, 'scope_change', 'quoted');
    if (!amendment) return fail(res, 409, 'No pending scope-change quote to decline', 'NO_QUOTE');

    const updated = await BookingAmendmentRepository.transition({
      id: String(amendment.id), expectedVersion: Number(amendment.version),
      fromStatuses: ['quoted'], toStatus: 'customer_declined',
    });
    if (!updated) return fail(res, 409, 'Quote changed concurrently; please retry', 'CONCURRENT_MODIFICATION');
    await BookingAmendmentRepository.appendEvent(String(amendment.id), 'customer_declined', 'customer', booking.user_id, {});
    res.json({ message: 'Scope change declined', amendment: shapeAmendment(updated) });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
};

// ─────────────────────────────────────────────────────────────────────────
// APPROVE + APPLY  (the customer accepts the quoted scope; SERVER applies it)
// ─────────────────────────────────────────────────────────────────────────

// @route POST /api/bookings/:id/scope-change/approve
export const approveScopeChange = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const db = getDb();
    const booking = await BookingAmendmentRepository.getBooking(req.params.id);
    if (!booking) return fail(res, 404, 'Booking not found', 'NOT_FOUND');
    if (!(await assertOwner(req, booking.user_id, res))) return;

    const amendment = await findOpenAmendment(booking.id, 'scope_change', 'quoted');
    if (!amendment) return fail(res, 409, 'No pending scope-change quote to approve', 'NO_QUOTE');
    if (isExpired(amendment)) {
      await BookingAmendmentRepository.transition({
        id: String(amendment.id), expectedVersion: Number(amendment.version),
        fromStatuses: ['quoted'], toStatus: 'expired',
      });
      return fail(res, 410, 'This scope-change quote has expired; ask for a new one', 'QUOTE_EXPIRED');
    }
    // Re-approval invalidation: a customer may only approve the exact quote
    // they saw. If the provider re-quoted (quote_version moved on), reject.
    const expectedQuoteVersion = req.body?.quote_version != null ? Number(req.body.quote_version) : Number(amendment.quote_version || 1);
    if (Number(amendment.quote_version || 1) !== expectedQuoteVersion) {
      return fail(res, 409, 'The scope-change quote was revised; review the new price before approving', 'STALE_QUOTE');
    }

    const snap = amendment.proposed_snapshot || {};
    const delta = Number(amendment.delta_amount ?? snap?.delta?.customerPayableDelta ?? 0);
    const amendId = String(amendment.id);

    // The FROZEN request-time modify fee (0 inside the just-booked grace window).
    // The single collectable total folds the positive price delta + this fee into
    // ONE payment obligation (schema-enforced UNIQUE on amendment_id) — never a
    // second obligation. A negative price delta refunds separately and is NEVER
    // netted against the fee.
    const modifyFee = Number(snap.modify_fee || 0);
    const collectTotal = Math.max(0, delta) + modifyFee;

    // Re-price at apply time from the SAME stored breakdown (deterministic —
    // the snapshot the customer approved is the source of truth; we do not
    // re-run the live resolver, so a mid-flight config change cannot alter a
    // price the customer already approved).
    const breakdown = snap.breakdown;
    if (!breakdown) return fail(res, 409, 'Quote is missing its pricing breakdown; ask for a new quote', 'INVALID_QUOTE');

    // ── Gate 4B: authoritative provider-schedule validation ────────────────
    // Resolve the revised duration + effective service start, then the travel
    // time / prep buffer OUTSIDE the transaction (never hold the provider
    // advisory lock across a network hop). The overlap DECISION itself is
    // re-derived INSIDE the transaction, under the advisory + row locks, so a
    // frontend / quote-time availability check is never relied upon.
    const items: ProposedItem[] = (snap.requested_items || []).map((i: any) => ({
      subserviceId: String(i.subserviceId || i.subservice_id),
      quantity: Number(i.quantity ?? 1),
    }));
    const reschedule = rescheduleFromApproval(req, snap);
    const revisedDuration = snap.estimated_duration != null
      ? revisedDurationFromSnapshot(snap)
      : sumCatalogDurations(items, await durationsForItems(items));
    if (revisedDuration == null) {
      return fail(res, 503, 'Could not resolve the revised service duration from the approved scope; ask for a re-quote', 'SCHEDULE_DURATION_UNRESOLVED');
    }
    const serviceStart = resolveServiceStart({
      scheduledAt: booking.scheduled_at,
      rescheduledAt: reschedule.scheduledAt,
      rescheduledTime: reschedule.bookingTime,
    });
    if (!serviceStart) {
      return fail(res, 503, 'Could not resolve the service start for schedule validation', 'SCHEDULE_START_UNRESOLVED');
    }
    const travel = await resolveTravelWindow({
      providerId: booking.provider_id, bookingId: booking.id, addressId: booking.address_id,
      subserviceId: booking.subservice_id, serviceStart, revisedDuration,
    });
    if (!travel.available || !travel.window) {
      return fail(res, 503, 'Travel-time estimate unavailable; cannot safely validate the provider schedule. Please retry.', 'SCHEDULE_VALIDATION_UNAVAILABLE');
    }
    const revisedWindow = travel.window;

    let reassignment: any = null;
    const outcome = await withTransaction(db, async (client) => {
      const locked = await BookingAmendmentRepository.findByIdForUpdate(amendId, client);
      if (!locked || locked.status !== 'quoted' || isExpired(locked) || Number(locked.quote_version || 1) !== expectedQuoteVersion) {
        return { code: 'CONFLICT' as const };
      }
      if (booking.provider_id) {
        // Serialise against a concurrent dispatch even though Gate 4A does not
        // do schedule-conflict detection itself.
        await lockProviderAdvisory(client, booking.provider_id);
      }
      const refreshed = await BookingAmendmentRepository.getBooking(booking.id, client);
      if (!refreshed || TERMINAL_STATUSES.includes(refreshed.status)) {
        return { code: 'TERMINAL' as const };
      }

      // Gate 4B AUTHORITATIVE overlap revalidation. Under the advisory lock we
      // re-read the provider's live assignments whose service window overlaps
      // the guard-widened [from, to] and FOR UPDATE-lock those rows, so this
      // decision and the booking write below serialise against any concurrent
      // dispatch / extend / amend for the SAME provider window.
      const conflicts = booking.provider_id
        ? await BookingAmendmentRepository.findProviderScheduleConflicts({
            providerId: booking.provider_id, from: revisedWindow.from, to: revisedWindow.to,
            excludeBookingId: booking.id, forUpdate: true,
          }, client)
        : [];

      if (conflicts.length > 0) {
        // The customer agreed to move to a different slot (requirement 8) but
        // that slot is ALSO busy -> stop and let them choose again.
        if (reschedule.scheduledAt) {
          return { code: 'RESCHEDULE_REQUIRED' as const, conflicts };
        }
        // No reschedule agreed: refuse the apply rather than silently overlap
        // (requirement 7), and DETECT eligible alternates the customer could
        // approve for reassignment (requirement 9 — approval-gated).
        return { code: 'SCHEDULE_CONFLICT' as const, conflicts };
      }
      const scheduleImpactRecord = shapeScheduleImpact(
        { revisedDuration, window: revisedWindow, travelSource: travel.travelSource, conflicts: [] }, 'VALIDATED');
      if (reschedule.scheduledAt) {
        scheduleImpactRecord.rescheduled = { scheduled_at: reschedule.scheduledAt.toISOString(), booking_time: reschedule.bookingTime, approved_by: 'customer' };
      }

      // COLLECT-BEFORE-APPLY: a positive price delta, and/or a modify fee on a
      // zero delta (collectTotal > 0 && delta >= 0), is never mutated into booking
      // money or a final snapshot before a verified capture. The SINGLE 'online'
      // payment obligation carries the price delta + the frozen fee folded into
      // ONE amount (never a second obligation row).
      // Gate 4B: the schedule is validated (no conflict above) but the visit
      // money / duration / reschedule are applied at verified capture (4C).
      if (collectTotal > 0 && delta >= 0) {
        const approved = await BookingAmendmentRepository.transition({
          id: amendId, expectedVersion: Number(locked.version), fromStatuses: ['quoted'],
          toStatus: 'customer_approved', markCustomerApproved: true,
          proposedSnapshot: { ...snap, schedule_impact: scheduleImpactRecord, collect_total: collectTotal, price_delta: delta, modify_fee: modifyFee },
        }, client);
        if (!approved) return { code: 'CONFLICT' as const };
        const payment = await BookingAmendmentRepository.createAmendmentPayment({
          amendmentId: amendId, bookingId: booking.id, amount: collectTotal, method: 'online',
        }, client);
        await BookingAmendmentRepository.appendEvent(amendId, 'customer_approved', 'customer', booking.user_id, {
          delta_amount: delta, collect_total: collectTotal, price_delta: delta, modify_fee: modifyFee,
          awaiting_payment_capture: true, schedule_validated: true,
          revised_planned_end: revisedWindow.to.toISOString(), guard_minutes: revisedWindow.guardMinutes,
        }, client);
        return { code: 'AWAITING_PAYMENT' as const, approved, payment, collectTotal, modifyFee };
      }

      // ZERO / NEGATIVE delta: apply now under CAS + non-terminal guard. The
      // Gate 4B validated planned_end_time (and a customer-approved reschedule)
      // are folded into the SAME compare-and-swap money/duration write.
      const currentPayable = Number(snap.current_snapshot?.customer_payable ?? booking.payable_amount ?? 0);
      const currentGross = Number(snap.current_snapshot?.base_price ?? booking.service_price ?? 0);
      const payableDelta = delta;                       // 0 for zero, negative for refund
      const grossDelta = Number(breakdown.serviceTaxableValue) - currentGross;

      const appliedBooking = await BookingAmendmentRepository.applyScopeChange({
        bookingId: booking.id,
        expectedVersion: refreshed.version,
        estimatedDuration: revisedDuration,
        grossDelta,
        payableDelta,
        plannedEndTime: revisedWindow.to,
        scheduledAt: reschedule.scheduledAt,
        bookingTime: reschedule.bookingTime,
      }, client);
      if (!appliedBooking) return { code: 'VERSION' as const };

      const snapshotWrite = await writeSnapshotFromBreakdown(client, booking.id, breakdown, 'Scope change applied');
      if (!snapshotWrite) {
        // Reached only if another writer committed this (booking_id, snapshot_version)
        // between our CAS win and the insert. While every snapshot writer is gated
        // behind the booking CAS (plus uq_scope_change_pending_per_booking) this is
        // unreachable — see S0/S5 of scripts/g4a_snapshot_concurrency_test.ts, which
        // shows an UNGATED conflict is otherwise SILENTLY dropped by ON CONFLICT DO
        // NOTHING. Fail closed regardless: roll the whole transaction back rather
        // than committing an 'applied' amendment whose financial snapshot vanished;
        // the client retry re-allocates MAX+1 under the lock.
        return { code: 'VERSION' as const };
      }

      let refund: any = null;
      if (delta < 0) {
        refund = await BookingAmendmentRepository.createRefundObligation({
          amendmentId: amendId, bookingId: booking.id, amount: delta,
          reason: 'scope_change_reduction', idempotencyKey: `${amendId}:SCOPE_REFUND`,
        }, client);
      }

      // A modify fee on a NEGATIVE delta is a SEPARATE payment obligation from the
      // refund (different tables, NEVER netted): the price reduction is applied now
      // + a refund obligation raised, and the frozen fee rides its own collectable
      // payment obligation (link opened post-commit, like the reschedule fee).
      let feePayment: any = null;
      if (delta < 0 && modifyFee > 0) {
        feePayment = await BookingAmendmentRepository.createAmendmentPayment({
          amendmentId: amendId, bookingId: booking.id, amount: modifyFee, method: 'online',
        }, client);
      }

      const approved = await BookingAmendmentRepository.transition({
        id: amendId, expectedVersion: Number(locked.version), fromStatuses: ['quoted'],
        toStatus: 'customer_approved', markCustomerApproved: true,
        proposedSnapshot: { ...snap, schedule_impact: scheduleImpactRecord, collect_total: collectTotal, price_delta: delta, modify_fee: modifyFee },
        pricingSnapshotVersion: snapshotWrite?.snapshotVersion ?? null,
      }, client);
      if (!approved) return { code: 'CONFLICT' as const };

      const applied = await BookingAmendmentRepository.transition({
        id: amendId, expectedVersion: Number(approved.version), fromStatuses: ['customer_approved'],
        toStatus: 'applied', markApplied: true,
        pricingSnapshotVersion: snapshotWrite?.snapshotVersion ?? null,
        refundIdempotencyKey: delta < 0 ? `${amendId}:SCOPE_REFUND` : null,
      }, client);
      if (!applied) return { code: 'CONFLICT' as const };

      await BookingAmendmentRepository.appendEvent(amendId, 'customer_approved', 'customer', booking.user_id, { delta_amount: delta }, client);
      await BookingAmendmentRepository.appendEvent(amendId, 'applied', 'customer', booking.user_id, {
        delta_amount: delta,
        price_delta: delta, modify_fee: modifyFee,
        pricing_snapshot_version: snapshotWrite?.snapshotVersion ?? null,
        schedule_validated: true,
        revised_planned_end: revisedWindow.to.toISOString(),
        guard_minutes: revisedWindow.guardMinutes,
        rescheduled: reschedule.scheduledAt ? reschedule.scheduledAt.toISOString() : null,
        refund_obligation: refund ? { status: refund.status, amount: Number(refund.amount) } : null,
        fee_obligation: feePayment ? { status: feePayment.status, amount: Number(feePayment.amount) } : null,
      }, client);

      return { code: 'APPLIED' as const, applied, appliedBooking, snapshotWrite, refund, feePayment, modifyFee, currentPayable, schedule_impact: scheduleImpactRecord };
    });

    if (outcome.code === 'CONFLICT') return fail(res, 409, 'Scope quote changed concurrently; please retry', 'CONCURRENT_MODIFICATION');
    if (outcome.code === 'TERMINAL') return fail(res, 409, 'The booking is no longer amendable', 'BOOKING_NOT_AMENDABLE');
    if (outcome.code === 'VERSION') return fail(res, 409, 'The booking was updated concurrently; please retry', 'BOOKING_CHANGED');

    // Gate 4B: the approved slot overlaps another live assignment for this
    // provider. The whole transaction rolled back — nothing applied. Refuse
    // (requirement 7) rather than double-book, and DETECT eligible alternates
    // the customer could approve for a gated reassignment (requirement 9).
    if (outcome.code === 'SCHEDULE_CONFLICT') {
      const conflicts = (outcome.conflicts || []).map((c: any) => ({
        bookingId: String(c.id), status: c.status, scheduledAt: c.scheduled_at, plannedEnd: c.planned_end_time,
        reason: categorizeConflict({ planned_end_time: c.planned_end_time, scheduled_at: c.scheduled_at }, revisedWindow),
      }));
      reassignment = await detectReassignmentCandidates(booking, serviceStart, items).catch(() => ({ detected: false, reason: 'DETECT_FAILED' }));
      res.status(409).json({
        error: 'SCHEDULE_CONFLICT',
        message: 'The revised scope no longer fits this provider\'s schedule. Ask the provider to reschedule or choose an eligible alternate partner (needs your approval).',
        schedule_impact: { validated: false, outcome: 'CONFLICT', conflicts, window: { from: revisedWindow.from.toISOString(), to: revisedWindow.to.toISOString(), guard_minutes: revisedWindow.guardMinutes, travel_minutes: revisedWindow.travelMinutes, prep_buffer_minutes: revisedWindow.prepBufferMinutes } },
        reschedule_options: { reschedulable: true, eligible_reassignment: reassignment },
      });
      return;
    }
    // A customer-approved reschedule ALSO collides -> do not loop into an
    // auto-reassignment; surface so the parties re-choose a distinct slot.
    if (outcome.code === 'RESCHEDULE_REQUIRED') {
      const conflicts = (outcome.conflicts || []).map((c: any) => ({
        bookingId: String(c.id), status: c.status, scheduledAt: c.scheduled_at, plannedEnd: c.planned_end_time,
        reason: categorizeConflict({ planned_end_time: c.planned_end_time, scheduled_at: c.scheduled_at }, revisedWindow),
      }));
      res.status(409).json({
        error: 'RESCHEDULE_REQUIRED',
        message: 'The proposed reschedule slot also conflicts with another live assignment for this provider. Choose a different time.',
        schedule_impact: { validated: false, outcome: 'CONFLICT', conflicts },
      });
      return;
    }

    if (outcome.code === 'AWAITING_PAYMENT') {
      const awaitAmount = outcome.collectTotal ?? delta;
      let link = null;
      link = await createAmendmentCollectionLink({
        booking_id: booking.id, booking_display_id: booking.booking_id, amendment_ref: amendId, amount: awaitAmount,
      }).catch(() => null);
      if (link) {
        await BookingAmendmentRepository.updateAmendmentPaymentLink({
          amendmentId: amendId, paymentOrderRef: link.payment_link_id, status: 'link_created',
        });
      }
      if (booking.provider_id) {
        sendProviderNotification(booking.provider_id, 'Scope change approved (awaiting payment)',
          `The customer approved the scope change for ${booking.booking_id}; the additional amount must be collected before it applies.`,
          'booking_alert', { booking_id: booking.id, amendment_id: amendId }).catch(() => {});
      }
      res.status(202).json({
        message: 'Scope change approved; awaiting verified payment capture',
        amendment: shapeAmendment(outcome.approved),
        payment: { amount: awaitAmount, price_delta: delta, modify_fee: outcome.modifyFee ?? 0, status: 'awaiting_capture' },
      });
      return;
    }

    // APPLIED (zero or negative delta).
    if (booking.provider_id) {
      sendProviderNotification(booking.provider_id, 'Scope change applied',
        `The customer approved a scope change for booking ${booking.booking_id}.`,
        'booking_alert', { booking_id: booking.id, amendment_id: amendId }).catch(() => {});
    }

    // A modify fee on a NEGATIVE delta was recorded as its own payment obligation
    // inside the txn; open the collection link post-commit (a link failure leaves a
    // durable, retryable obligation — it never undoes the applied reduction/refund).
    if (outcome.feePayment) {
      const feeLink = await createAmendmentCollectionLink({
        booking_id: booking.id, booking_display_id: booking.booking_id, amendment_ref: amendId, amount: Number(outcome.feePayment.amount),
      }).catch(() => null);
      if (feeLink) {
        await BookingAmendmentRepository.updateAmendmentPaymentLink({
          amendmentId: amendId, paymentOrderRef: feeLink.payment_link_id, status: 'link_created',
        }).catch(() => {});
      }
    }

    res.json({
      message: delta < 0 ? 'Scope change applied; refund obligation created' : 'Scope change applied',
      amendment: shapeAmendment(outcome.applied),
      booking: {
        id: outcome.appliedBooking.id,
        payable_amount: Number(outcome.appliedBooking.payable_amount),
        service_price: Number(outcome.appliedBooking.service_price),
      },
      pricing_snapshot_version: outcome.snapshotWrite?.snapshotVersion ?? null,
      schedule_impact: outcome.schedule_impact,
      refund: outcome.refund ? { status: outcome.refund.status, amount: Number(outcome.refund.amount) } : null,
      payment: outcome.feePayment ? { amount: Number(outcome.feePayment.amount), modify_fee: outcome.modifyFee ?? 0, status: 'awaiting_capture' } : null,
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
};

/** Persist the next immutable snapshot from an approved breakdown. Shared by
 *  the apply path so the numbers written equal exactly what the customer saw. */
const writeSnapshotFromBreakdown = async (client: any, bookingId: string, b: any, reason: string) => {
  return BookingAmendmentRepository.writeFinancialSnapshot({
    bookingId, reason,
    grossServiceValue: b.serviceTaxableValue,
    serviceGstRatePct: b.serviceGstRatePct,
    serviceGstAmount: b.serviceGst,
    platformFee: b.platformFee,
    platformFeeBase: b.platformFeeBase,
    platformFeeGst: b.platformFeeGst,
    commissionPct: b.commissionPct,
    commissionAmount: b.commission,
    commissionGstAmount: b.gstOnCommission,
    tdsAmount: b.tdsAmount,
    tcsAmount: b.tcsAmount,
    providerNet: b.providerNet,
    customerPayable: b.customerFinalPayable,
    codDueAmount: b.codDueAmount,
    taxRegime: b.config.taxRegime,
    commissionRuleVersion: b.config.commissionRuleVersion,
    commissionRuleSource: b.config.commissionRuleSource,
    platformFeeRuleVersion: b.config.platformFeeRuleVersion,
    platformFeeSource: b.config.platformFeeSource,
    taxConfigVersion: b.config.taxConfigVersion,
    taxConfigSource: b.config.taxConfigSource,
    calcInputs: { breakdown: b, inputs: b.inputs, config: b.config },
  }, client);
};

// ─────────────────────────────────────────────────────────────────────────
// GATE 4B — provider-schedule validation for scope-change amendments
// ─────────────────────────────────────────────────────────────────────────

/** The coordinates of an auth address row.
 *
 *  The shared resolver is used, so the scope-change path, the admin assign
 *  path and the dispatch path all read the address payload the SAME way. An
 *  address without a usable coordinate pair yields null — never a guessed
 *  position. */
const coordFromAddress = (a: any): { lat: number; lng: number } | null => {
  const resolved = resolveAddressCoordinates(a);
  if (!resolved.ok) return null;
  return { lat: resolved.latitude, lng: resolved.longitude };
};

const readBookingTime = async (bookingId: string): Promise<string | null> => {
  try {
    const r = await getDb().query(`SELECT booking_time FROM booking.bookings WHERE id = $1::uuid LIMIT 1`, [bookingId]);
    return r.rows[0]?.booking_time ?? null;
  } catch { return null; }
};

/**
 * Resolve the guard window + a travel-time estimate (pre-transaction, so no
 * row / advisory lock is ever held across the network hop). The AUTHORITATIVE
 * overlap check re-derives adjacency + conflicts INSIDE the transaction with
 * this same guardMinutes. Fail-closed: a travel estimate that cannot be
 * resolved yields available=null (caller must not apply on a missing travel).
 */
const resolveTravelWindow = async (params: {
  providerId: string | null;
  bookingId: string;
  addressId: string;
  subserviceId: string;
  serviceStart: Date;
  revisedDuration: number;
}): Promise<{ window: ServiceWindow | null; available: boolean; travelSource: string | null }> => {
  if (!params.providerId) {
    const w = computeServiceWindow({ serviceStart: params.serviceStart, revisedDurationMinutes: params.revisedDuration, travelMinutes: 0, prepBufferMinutes: PREP_BUFFER_MINUTES });
    return { window: w, available: true, travelSource: 'no_provider' };
  }
  const bookingTime = await readBookingTime(params.bookingId);
  const start = resolveServiceStart({ scheduledAt: params.serviceStart, bookingTime }) || params.serviceStart;
  const adj = await BookingAmendmentRepository.getAdjacentProviderAssignments({
    providerId: params.providerId, at: start, excludeBookingId: params.bookingId,
  });
  const ids = [params.addressId, adj.previous?.address_id].filter(Boolean).map(String);
  const addrs = await getAddressesBatch(ids).catch(() => [] as any[]);
  const addrById = new Map<string, any>((addrs || []).map((a: any) => [String(a._id ?? a.id), a]));
  const dest = coordFromAddress(addrById.get(String(params.addressId)));
  if (!dest) return { window: null, available: false, travelSource: null };
  const origin = adj.previous ? coordFromAddress(addrById.get(String(adj.previous.address_id))) : null;
  let travelMinutes = 0;
  let travelSource = 'first_job';
  if (origin) {
    const est = await getTravelEstimate(origin, dest);
    if (!est) return { window: null, available: false, travelSource: null };
    travelMinutes = est.durationMinutes;
    travelSource = est.providerName;
  }
  const window = computeServiceWindow({ serviceStart: start, revisedDurationMinutes: params.revisedDuration, travelMinutes, prepBufferMinutes: PREP_BUFFER_MINUTES });
  return { window, available: true, travelSource };
};

/**
 * Categorise each conflict against the guard window and shape the auditable
 * schedule_impact (result + the inputs used). `outcome` is the authoritative
 * verdict the caller persists into proposed_snapshot.schedule_impact.
 */
const shapeScheduleImpact = (base: {
  revisedDuration: number;
  window: ServiceWindow;
  travelSource: string | null;
  conflicts: any[];
}, outcome: 'VALIDATED' | 'CONFLICT'): any => {
  const classified = base.conflicts.map((c: any) => ({
    bookingId: String(c.id),
    status: c.status,
    scheduledAt: c.scheduled_at,
    plannedEnd: c.planned_end_time,
    reason: categorizeConflict({ planned_end_time: c.planned_end_time, scheduled_at: c.scheduled_at }, base.window),
  }));
  return {
    validated: outcome === 'VALIDATED',
    outcome,
    validated_at: new Date().toISOString(),
    revised_duration_minutes: base.revisedDuration,
    service_start: base.window.serviceStartMs ? new Date(base.window.serviceStartMs).toISOString() : null,
    revised_planned_end: base.window.to.toISOString(),
    travel_minutes: base.window.travelMinutes,
    travel_source: base.travelSource,
    prep_buffer_minutes: base.window.prepBufferMinutes,
    guard_minutes: base.window.guardMinutes,
    provider_free_from: base.window.from.toISOString(),
    provider_free_to: base.window.to.toISOString(),
    conflicts: classified,
    computed_by: 'server',
    note: 'Gate 4B provider-schedule validation (overlap + travel + prep buffer). Team-member availability is NOT modelled; the provider account calendar is the unit.',
  };
};

/**
 * Advisory (non-authoritative) validation for the QUOTE step: it lets the
 * provider see a schedule warning before quoting, but the real decision is
 * re-made authoritatively at approve. Fail-open on the quote path (a warning
 * never blocks quoting); approve is where a conflict is enforced.
 */
const resolveScheduleImpact = async (
  booking: any,
  items: ProposedItem[],
  estimatedDuration: number | null,
  serviceStart: Date | null
): Promise<any> => {
  const revisedDuration = estimatedDuration ?? sumCatalogDurations(items, await durationsForItems(items));
  if (!serviceStart || revisedDuration == null) {
    return { validated: false, outcome: 'UNRESOLVED', revised_duration_minutes: revisedDuration, note: 'Could not resolve the revised duration or start; the schedule is re-checked at approve.', computed_by: 'server' };
  }
  const resolved = await resolveTravelWindow({ providerId: booking.provider_id, bookingId: booking.id, addressId: booking.address_id, subserviceId: booking.subservice_id, serviceStart, revisedDuration });
  if (!resolved.available || !resolved.window) {
    return { validated: false, outcome: 'UNAVAILABLE', revised_duration_minutes: revisedDuration, note: 'Travel-time estimate unavailable at quote; the schedule is re-checked at approve.', computed_by: 'server' };
  }
  const conflicts = await BookingAmendmentRepository.findProviderScheduleConflicts({
    providerId: booking.provider_id, from: resolved.window.from, to: resolved.window.to, excludeBookingId: booking.id,
  });
  return shapeScheduleImpact({ revisedDuration, window: resolved.window, travelSource: resolved.travelSource, conflicts }, conflicts.length ? 'CONFLICT' : 'VALIDATED');
};

/** Catalog base durations (minutes) per subservice, for the revised duration. */
const durationsForItems = async (items: ProposedItem[]): Promise<Map<string, number>> => {
  const catalog = await getCatalogBatch(items.map((i) => i.subserviceId), [], [], []);
  const m = new Map<string, number>();
  for (const s of catalog.subservices || []) {
    const id = String(s._id ?? (s as any).id);
    const dur = Number((s as any).duration_minutes ?? (s as any).duration ?? 0);
    if (Number.isFinite(dur) && dur > 0) m.set(id, dur);
  }
  return m;
};

/** Customer-approved reschedule parameters (approve body, or the quote). */
const rescheduleFromApproval = (req: any, amendSnap: any): { scheduledAt: Date | null; bookingTime: string | null } => {
  const body = req.body?.reschedule;
  const snap = amendSnap?.schedule_impact?.proposed_reschedule;
  const rawAt = body?.scheduled_at ?? snap?.scheduled_at ?? null;
  const rawTime = body?.booking_time ?? snap?.booking_time ?? null;
  if (!rawAt) return { scheduledAt: null, bookingTime: null };
  const d = new Date(rawAt);
  if (isNaN(d.getTime())) return { scheduledAt: null, bookingTime: null };
  return { scheduledAt: d, bookingTime: rawTime != null ? String(rawTime) : null };
};

/** Eligible-provider REASSIGNMENT detection (requirement 9). Gate 4B DETECTS
 *  assignable alternates so the customer can approve one; it does NOT perform
 *  the swap (that reuses the existing admin-reassign primitive and needs an
 *  explicit customer approval, so it is intentionally not applied here). */
const detectReassignmentCandidates = async (booking: any, serviceStart: Date, items: ProposedItem[]): Promise<any> => {
  try {
    const subserviceId = String(items[0]?.subserviceId || booking.subservice_id);
    const addrs = await getAddressesBatch([booking.address_id]).catch(() => [] as any[]);
    const dest = coordFromAddress(addrs[0]);
    if (!dest) return { detected: false, reason: 'ADDRESS_COORDINATES_UNAVAILABLE' };
    const candidates = await getAssignCandidates({
      subserviceId, latitude: dest.lat, longitude: dest.lng,
      scheduledAt: serviceStart.toISOString(), bookingTime: booking.booking_time || undefined,
    });
    const eligible = (candidates || []).slice(0, 5).map((c: any) => ({
      providerId: String(c.id || c.provider_id || c._id || ''), name: c.name || c.provider_name || null, distanceMeters: c.distance_meters ?? c.distance ?? null,
    })).filter((c: any) => c.providerId);
    return { detected: eligible.length > 0, eligible_alternates: eligible, note: 'Reassignment requires explicit customer approval; not applied in Gate 4B.' };
  } catch (e: any) {
    return { detected: false, reason: 'REASSIGNMENT_DETECT_ERROR', detail: e?.message };
  }
};

// Quiet authz predicates for the dual-role request path (they do not write a
// response; the explicit assertOwner/assertAssignedProvider are still used on
// the single-role endpoints).
const assertOwnerQuiet = async (req: AuthRequest, bookingUserId: string): Promise<boolean> => {
  const probe: any = { status: () => probe, json: () => probe };
  return assertOwner(req, bookingUserId, probe as Response);
};
const assertAssignedProviderQuiet = async (req: AuthRequest, providerId: string): Promise<boolean> => {
  const probe: any = { status: () => probe, json: () => probe };
  return assertAssignedProvider(req, providerId, probe as Response);
};
