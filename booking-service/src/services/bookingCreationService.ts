/**
 * bookingCreationService.ts
 *
 * The single application service behind every booking-creating flow. It is
 * called by:
 *   * the HTTP createBooking controller (customer checkout),
 *   * the recurring worker (one occurrence = one standard booking),
 *   * the additional-work controller (approval spawns a linked child booking).
 *
 * It owns: canonical user resolution, serviceability, membership + catalog
 * pricing, quote verification / recompute, idempotency, the transactional
 * insert of the order + bookings + quote-consume + coupon + outbox, and (after
 * commit) payment linkage + provider dispatch.
 *
 * Transaction boundary is preserved exactly as the original controller:
 * every DB write lives inside `withTransaction`; every external effect
 * (dispatch, payment link) runs AFTER commit so a slow/unreachable peer never
 * holds a DB transaction open (transactional-outbox for external effects).
 *
 * Controller-agnostic signalling: every non-201 outcome is thrown as a
 * `BookingCreationError` carrying the exact HTTP status + JSON body, so the
 * thin controller can render it verbatim while non-HTTP callers get a typed
 * throw instead of a `res` object.
 */
import crypto from 'crypto';
import { getInternalServiceKey, withTransaction, PRE_ASSIGNMENT_BOOKING_STATUSES, sqlStringList } from '@bharatclap/shared';
import { getDb } from '../config/db';
import { CartRepository } from '../repositories/cartRepository';
import { mapBookingRow, BookingEntity } from '../repositories/bookingRepository';
import { CouponRedemptionRepository } from '../repositories/couponRedemptionRepository';
import { PricingQuoteRepository } from '../repositories/pricingQuoteRepository';
import { pricingEngine } from './pricingEngine';
import {
  getActiveMembershipFeatures,
  getCatalogBatch,
  linkPaymentInternal,
  verifyPaymentInternal,
  checkServiceability,
} from '../utils/internalApi';
import { dispatchMultipleBookings } from './bookingDispatchService';

/** An HTTP-shaped error the controller renders verbatim; non-HTTP callers catch it. */
export class BookingCreationError extends Error {
  status: number;
  payload: any;
  constructor(status: number, payload: any) {
    super(payload?.message || payload?.error || `Booking creation failed (${status})`);
    this.status = status;
    this.payload = payload;
  }
}

export interface CreateBookingItem {
  subservice_id: string;
  quantity?: number;
  package_name?: string | null;
  variant_name?: string | null;
  price_snapshot?: number;
  price?: number;
  selected_date?: string;
  selected_time_slot?: string;
  /** time_block (064): requested job length in minutes, carried from the cart. */
  duration_minutes?: number;
  durationMinutes?: number;
  /** time_block (064): option-group choices + add-on selections. */
  selections?: any;
  /** Programmatic callers (additional-work) pin the approved unit price here. */
  price_override?: number | null;
}

export interface CartLike {
  items: CreateBookingItem[];
  total: number;
  preferred_date?: string;
  preferred_start_time?: string;
  scheduling_mode?: string;
}

export interface CreateBookingSetInput {
  /** req.user._id — may be a UUID or a legacy Mongo id. */
  rawUserId: string;
  cartLike?: CartLike;             // when omitted, the service loads the user's cart (HTTP path)
  address: any;
  payment_method?: string;
  coupon_code?: string;
  payment_id?: string;
  correlation_id?: string;
  payment_attempt_id?: string;
  schedule_token?: string;
  preferred_date?: string;
  preferred_start_time?: string;
  scheduling_mode?: string;
  quote_id?: string;
  idempotencyKey?: string;
  // --- new lineage fields ---
  parent_booking_id?: string | null;
  booking_kind?: 'standard' | 'additional_work';
  recurring_plan_id?: string | null;
  scheduled_at_override?: Date | null;
  // --- behaviour flags ---
  programmatic?: boolean;          // worker / additional-work: skip cart-clear + legacy fail-closed
  checkDeletionStatus?: boolean;   // default true
  appVersion?: string;
  platform?: string;
}

export interface CreateBookingSetResult {
  order: any;
  bookings: BookingEntity[];
  groupBookingId: string;
  finalOrderAmount: number;
}

const parseSlotToDate = (dateStr: string, timeStr: string): Date => {
  const d = new Date(`${dateStr}T00:00:00+05:30`);
  const match = String(timeStr).match(/(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i);
  if (match) {
    let h = parseInt(match[1], 10);
    const m = match[2] ? parseInt(match[2], 10) : 0;
    const period = match[3] ? match[3].toLowerCase() : null;
    if (period === 'pm' && h < 12) h += 12;
    if (period === 'am' && h === 12) h = 0;
    d.setHours(h, m, 0, 0);
  }
  return d;
};

const formatDateToSlot = (date: Date): string => {
  let hours = date.getHours();
  const minutes = date.getMinutes();
  const ampm = hours >= 12 ? 'PM' : 'AM';
  hours = hours % 12;
  hours = hours ? hours : 12;
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')} ${ampm}`;
};

const unitBasePrice = (item: CreateBookingItem, sub: any): number => {
  if (item.price_override != null) return Number(item.price_override);
  let basePrice = Number(sub?.base_price || 0);
  if (item.package_name && Array.isArray(sub?.packages)) {
    const pkg = sub.packages.find((p: any) => p.name === item.package_name || p.package_name === item.package_name);
    if (pkg && pkg.price) basePrice = Number(pkg.price);
  } else if (item.variant_name && Array.isArray(sub?.variants)) {
    const variant = sub.variants.find((v: any) => v.name === item.variant_name || v.variant_name === item.variant_name);
    if (variant && variant.price) basePrice = Number(variant.price);
  }
  return basePrice;
};

/**
 * Resolves the authoritative per-item money + duration for a booking from the
 * HMAC-SIGNED pricing quote rather than re-deriving it from the catalog.
 *
 * The quote is the only place the customer's chosen job length (time_block)
 * and option/add-on deltas live, so consuming its `items[]` is what lets the
 * migration-064 model flow into payable_amount, the payout base and the
 * schedule. When the quote carries no line for this item we fall back to the
 * catalog-derived unit/duration, which keeps fixed_package behavior identical.
 */
export function resolveQuoteItem(
  quoteItems: any[],
  cartItem: CreateBookingItem,
  fallbackUnitPrice: number,
  fallbackDurationMinutes: number,
): { unitPrice: number; itemTotal: number; durationMinutes: number } {
  const qty = Number(cartItem.quantity) || 1;
  const qi = (quoteItems || []).find(
    (q: any) => String(q.subservice_id ?? q.subserviceId) === String(cartItem.subservice_id)
  );
  if (!qi) {
    return { unitPrice: fallbackUnitPrice, itemTotal: fallbackUnitPrice * qty, durationMinutes: fallbackDurationMinutes };
  }
  const unit = Number(qi.base_price);
  const totalRaw = qi.subtotal != null ? Number(qi.subtotal) : (Number.isFinite(unit) ? unit * qty : NaN);
  const dur = qi.duration_minutes != null ? Number(qi.duration_minutes) : fallbackDurationMinutes;
  return {
    unitPrice: Number.isFinite(unit) ? unit : fallbackUnitPrice,
    itemTotal: Number.isFinite(totalRaw) ? totalRaw : fallbackUnitPrice * qty,
    durationMinutes: Number.isFinite(dur) && dur > 0 ? dur : fallbackDurationMinutes,
  };
}

export const createBookingSet = async (input: CreateBookingSetInput): Promise<CreateBookingSetResult> => {
  const db = getDb();
  const {
    address,
    payment_method,
    coupon_code,
    schedule_token,
    preferred_date,
    preferred_start_time,
    scheduling_mode,
    parent_booking_id = null,
    booking_kind = 'standard',
    recurring_plan_id = null,
    scheduled_at_override = null,
  } = input;
  const idempotencyKey = input.idempotencyKey;
  const raw_payment_id = input.payment_id;
  const correlation_id = input.correlation_id;
  const programmatic = input.programmatic === true;

  // Block new booking creation if account deletion is in progress
  if (input.checkDeletionStatus !== false) {
    try {
      const { default: axios } = await import('axios');
      const AUTH_URL = process.env.AUTH_SERVICE_URL || 'http://127.0.0.1:5001';
      const internalKey = getInternalServiceKey();
      const userDelRes = await axios.get(`${AUTH_URL}/api/internal/users/${input.rawUserId}/deletion-status`, {
        headers: { 'x-internal-service-key': internalKey },
      }).catch(() => null);
      if (userDelRes?.data?.is_deletion_in_progress) {
        throw new BookingCreationError(403, { message: 'Account deletion is currently in progress. New booking creation is disabled.' });
      }
    } catch (err) {
      if (err instanceof BookingCreationError) throw err;
      // Non-blocking check fallback
    }
  }

  if (!address) {
    throw new BookingCreationError(400, { message: 'Please select an address' });
  }

  // COD is disabled for NEW bookings (on-site verification workflow): fail
  // closed instead of defaulting to 'cod'. Historical COD rows stay readable
  // and in-flight jobs are untouched; nothing here mutates existing data.
  // ALLOW_COD_NEW_BOOKINGS=true is a documented emergency-rollback switch.
  const normalizedPaymentMethod = String(payment_method || '').toLowerCase() === 'cash' ? 'cod' : String(payment_method || '').toLowerCase();
  if (normalizedPaymentMethod !== 'online' && normalizedPaymentMethod !== 'cod') {
    throw new BookingCreationError(400, {
      error: 'PAYMENT_METHOD_REQUIRED',
      message: 'payment_method must be \'online\'. Cash on Delivery is no longer available for new bookings.',
    });
  }
  if (normalizedPaymentMethod === 'cod' && process.env.ALLOW_COD_NEW_BOOKINGS !== 'true') {
    throw new BookingCreationError(400, {
      error: 'COD_DISABLED',
      message: 'Cash on Delivery has been discontinued. Please pay online to confirm the booking.',
    });
  }

  // 1. Check idempotency: Return existing bookings if previously created
  if (idempotencyKey) {
    const existingRes = await db.query(
      `SELECT b.* FROM booking.bookings b
       WHERE (b.user_id = public.try_uuid($1) OR b.user_id = (SELECT id FROM auth.users WHERE id = public.try_uuid($1) OR legacy_mongo_id = $1 LIMIT 1))
         AND b.idempotency_key = $2
         AND b.deleted_at IS NULL`,
      [input.rawUserId, idempotencyKey]
    );
    if (existingRes.rows.length > 0) {
      const bookings = existingRes.rows.map(mapBookingRow);
      // Signal the replay to the controller with the exact historical contract.
      throw new BookingCreationError(201, {
        message: 'Order and Bookings created successfully (idempotent)',
        order_id: bookings[0].booking_id,
        bookings,
      });
    }
  }

  // Canonical UUID resolution (ensures type-safe matching against UUID columns)
  const canonicalUserRes = await db.query(
    `SELECT id FROM auth.users WHERE id = public.try_uuid($1) OR legacy_mongo_id = $1 LIMIT 1`,
    [input.rawUserId]
  );
  const canonicalUserId = canonicalUserRes.rows[0]?.id;
  if (!canonicalUserId) {
    throw new BookingCreationError(401, { message: 'User account not found' });
  }

  let cart: CartLike;
  if (input.cartLike) {
    cart = input.cartLike;
  } else {
    const loaded = await CartRepository.findByUserId(String(canonicalUserId));
    if (!loaded || !loaded.items || loaded.items.length === 0) {
      throw new BookingCreationError(400, { message: 'Cart is empty' });
    }
    cart = loaded as any;
  }
  if (!cart.items || cart.items.length === 0) {
    throw new BookingCreationError(400, { message: 'Cart is empty' });
  }

  // ── Server-side serviceability enforcement ─────────────────────────
  const addressId = typeof address === 'object' ? (address._id || address.id) : address;
  const addrRes = await db.query(
    `SELECT latitude, longitude, pincode, city, user_id FROM auth.addresses
     WHERE (id = public.try_uuid($1) OR legacy_mongo_id = $1) AND deleted_at IS NULL LIMIT 1`,
    [String(addressId)]
  );
  const addrRow = addrRes.rows[0];
  if (!addrRow) {
    throw new BookingCreationError(400, { message: 'Address not found' });
  }

  // Verify address ownership — address must belong to authenticated customer
  if (addrRow.user_id && String(addrRow.user_id) !== String(canonicalUserId) && String(addrRow.user_id) !== String(input.rawUserId)) {
    throw new BookingCreationError(403, { message: 'Address does not belong to the authenticated user' });
  }

  const addrLat = addrRow.latitude != null ? Number(addrRow.latitude) : null;
  const addrLng = addrRow.longitude != null ? Number(addrRow.longitude) : null;
  const hasValidCoords = addrLat !== null && addrLng !== null &&
    Number.isFinite(addrLat) && Number.isFinite(addrLng) &&
    addrLat >= -90 && addrLat <= 90 &&
    addrLng >= -180 && addrLng <= 180 &&
    !(addrLat === 0 && addrLng === 0);

  if (!hasValidCoords) {
    throw new BookingCreationError(422, {
      error: 'INVALID_ADDRESS_COORDINATES',
      message: 'This address is missing valid GPS coordinates. Please update the address location pin on the map to proceed.'
    });
  }

  const svcResult = await checkServiceability(addrLat!, addrLng!, addrRow.pincode || undefined, true);
  if (!svcResult || (svcResult.status !== 'LIVE' && svcResult.status !== 'PARTIAL')) {
    throw new BookingCreationError(422, {
      error: 'AREA_NOT_SERVICEABLE',
      message: svcResult?.message || 'This address is not in a serviceable area. Please choose a different address.',
      city_name: svcResult?.city_name || addrRow.city,
      status: svcResult?.status || 'NOT_SERVED',
    });
  }
  if (svcResult.resolved_by !== 'polygon') {
    throw new BookingCreationError(422, {
      error: 'LOCATION_NOT_SERVICEABLE',
      message: 'Your exact address coordinates fall outside our current operational boundary for this area.',
      city_name: svcResult!.city_name || addrRow.city,
      status: 'NOT_SERVED',
      resolved_by: svcResult!.resolved_by
    });
  }
  const serviceabilityAllowedServiceIds = (svcResult!.status === 'PARTIAL' && Array.isArray(svcResult!.available_service_ids))
    ? new Set(svcResult!.available_service_ids.map(String))
    : null;

  // Pre-check schedule token before transaction
  if (schedule_token) {
    const [expiresAtStr] = String(schedule_token).split('.');
    const expiresAt = parseInt(expiresAtStr, 10);
    if (isNaN(expiresAt) || Date.now() > expiresAt) {
      throw new BookingCreationError(409, {
        error: 'SCHEDULE_STALE',
        message: 'Your schedule preview has expired. Please re-validate your checkout schedule.'
      });
    }
  }

  // Auto-cancel any existing unassigned_timeout bookings for the same subservices
  const cartSubserviceIds = cart.items.map(item => item.subservice_id?.toString()).filter(Boolean);
  if (!programmatic && cartSubserviceIds.length > 0) {
    await db.query(
      `UPDATE booking.bookings
       SET status = 'cancelled', cancelled_at = NOW(), cancelled_by = 'customer', cancellation_reason = 'Re-booked due to high demand timeout'
       WHERE (user_id = public.try_uuid($1) OR user_id = (SELECT id FROM auth.users WHERE id = public.try_uuid($1) OR legacy_mongo_id = $1 LIMIT 1))
         AND (subservice_id::text = ANY($2::text[]) OR legacy_mongo_id = ANY($2::text[]))
         AND status IN (${sqlStringList(PRE_ASSIGNMENT_BOOKING_STATUSES)})
         AND provider_id IS NULL`,
      [input.rawUserId, cartSubserviceIds]
    );
  }

  let totalDiscount = 0;
  const subserviceIds = [...new Set(cart.items.map(item => item.subservice_id?.toString()).filter(Boolean))];

  const [membership, catalogData] = await Promise.all([
    getActiveMembershipFeatures(input.rawUserId as string),
    getCatalogBatch(subserviceIds, [], [], coupon_code ? [coupon_code] : [])
  ]);

  const membershipDiscount = membership?.discountPercentage || 0;
  if (membershipDiscount > 0) {
    totalDiscount += (cart.total * membershipDiscount) / 100;
  }

  const subservices = catalogData.subservices;
  const serviceIds = [...new Set(subservices.map((s: any) => s.service_id?.toString()).filter(Boolean))];
  const catalogData2 = await getCatalogBatch([], serviceIds, [], []);
  const services = catalogData2.services;

  const serviceMap = new Map(services.map((s: any) => [String(s._id), s]));
  const subserviceMap = new Map(subservices.map((s: any) => {
    const mappedS = { ...s, service_id: serviceMap.get(String(s.service_id)) || null };
    return [String(s._id), mappedS];
  }));

  // Enforce service-level availability in PARTIAL areas
  if (serviceabilityAllowedServiceIds) {
    for (const item of cart.items) {
      const subservice: any = subserviceMap.get(String(item.subservice_id));
      const svc = subservice?.service_id;
      const candidateIds = [svc?.id, svc?._id, svc?.legacy_mongo_id, typeof svc === 'string' ? svc : null]
        .filter(Boolean).map(String);
      const isAllowed = candidateIds.some(cid => serviceabilityAllowedServiceIds.has(cid));
      if (candidateIds.length > 0 && !isAllowed) {
        throw new BookingCreationError(422, {
          error: 'SERVICE_NOT_AVAILABLE_IN_AREA',
          message: `Service "${subservice?.name || 'Selected service'}" is not available in ${svcResult!.area_name || 'your area'}.`,
          service_id: candidateIds[0],
          area_name: svcResult!.area_name
        });
      }
    }
  }

  if (coupon_code) {
    const coupon = catalogData.coupons.find((c: any) => c.code === coupon_code);
    if (!coupon) throw new BookingCreationError(400, { message: 'Invalid coupon code' });
    if (coupon.status !== 'active') throw new BookingCreationError(400, { message: 'Coupon is not active' });
    if (new Date() > new Date(coupon.expiryDate)) throw new BookingCreationError(400, { message: 'Coupon has expired' });
    if (cart.total < coupon.minOrderAmount) throw new BookingCreationError(400, { message: `Minimum order amount of ₹${coupon.minOrderAmount} required` });
    if (coupon.targetAudience?.includes('members') && !membership) throw new BookingCreationError(400, { message: 'This coupon is valid for members only' });
    if (coupon.targetAudience?.includes('first_time')) {
      const prevRes = await db.query(
        `SELECT COUNT(*)::int AS cnt FROM booking.bookings
         WHERE (user_id = public.try_uuid($1) OR user_id = (SELECT id FROM auth.users WHERE id = public.try_uuid($1) OR legacy_mongo_id = $1 LIMIT 1))
           AND status = 'completed'`,
        [input.rawUserId]
      );
      if ((prevRes.rows[0]?.cnt || 0) > 0) throw new BookingCreationError(400, { message: 'This coupon is valid for first-time users only' });
    }
    if (coupon.usageLimit > 0) {
      const totalUses = await CouponRedemptionRepository.countTotalUses(coupon_code);
      if (totalUses >= coupon.usageLimit) throw new BookingCreationError(400, { message: 'Coupon usage limit has been reached' });
    }
    if (coupon.perUserLimit > 0) {
      const userUses = await CouponRedemptionRepository.countUserRedemptions(coupon._id || coupon_code, String(input.rawUserId));
      if (userUses >= coupon.perUserLimit) throw new BookingCreationError(400, { message: `You have reached the maximum usage limit (${coupon.perUserLimit}) for this coupon` });
    }

    let eligibleAmount = 0;
    const allowedServicesStrings = (coupon.allowedServices || []).map((id: any) => String(id));
    const allowedCategoriesStrings = (coupon.allowedCategories || []).map((id: any) => String(id));
    for (const item of cart.items) {
      let isEligible = true;
      const subservice: any = subserviceMap.get(String(item.subservice_id));
      if (!subservice) continue;
      if (allowedServicesStrings.length > 0) {
        if (!allowedServicesStrings.includes(String(subservice.service_id?._id)) && !allowedServicesStrings.includes(String(subservice._id))) isEligible = false;
      }
      if (allowedCategoriesStrings.length > 0) {
        if (!allowedCategoriesStrings.includes(String(subservice.service_id?.category_id))) isEligible = false;
      }
      if (isEligible) eligibleAmount += (item.price_snapshot || item.price || 0) * (item.quantity || 1);
    }
    if (eligibleAmount === 0 && (allowedServicesStrings.length > 0 || allowedCategoriesStrings.length > 0)) {
      throw new BookingCreationError(400, { message: 'Coupon is not applicable for the selected services' });
    }
    if (coupon.discountType === 'flat') {
      totalDiscount += coupon.discountValue;
    } else if (coupon.discountType === 'percentage') {
      let currentDisc = (eligibleAmount * coupon.discountValue) / 100;
      if (coupon.maxDiscountLimit && currentDisc > coupon.maxDiscountLimit) currentDisc = coupon.maxDiscountLimit;
      totalDiscount += currentDisc;
    }
  }

  // Quote verification & zero-trust server recompute
  const quote_id = input.quote_id;
  let quoteRecord: any = null;

  if (quote_id) {
    const qRes = await db.query(
      `SELECT * FROM booking.pricing_quotes WHERE quote_id = $1 AND user_id = $2 LIMIT 1`,
      [quote_id, canonicalUserId]
    );
    quoteRecord = qRes.rows[0] || null;
    if (!quoteRecord) {
      throw new BookingCreationError(403, { error: 'INVALID_QUOTE', message: 'Quote does not exist or does not belong to user' });
    }
    if (quoteRecord.consumed_at && quoteRecord.booking_id) {
      const existingBookingRes = await db.query(`SELECT b.* FROM booking.bookings b WHERE b.id = $1`, [quoteRecord.booking_id]);
      if ((existingBookingRes.rowCount ?? 0) > 0) {
        throw new BookingCreationError(200, {
          success: true,
          message: 'Booking already confirmed',
          booking: existingBookingRes.rows[0],
          is_retry: true
        });
      }
    }
    if (new Date(quoteRecord.expires_at) < new Date()) {
      const freshQuote = await pricingEngine.calculateQuote({
        userId: String(canonicalUserId),
        items: cart.items.map(i => ({
          subserviceId: String(i.subservice_id),
          quantity: Number(i.quantity) || 1,
          price: unitBasePrice(i, subserviceMap.get(String(i.subservice_id))),
          durationMinutes: Number(i.duration_minutes ?? i.durationMinutes) || undefined,
          selections: i.selections
        })),
        timeSlot: cart.items[0]?.selected_time_slot,
        scheduledDate: cart.items[0]?.selected_date ? new Date(cart.items[0].selected_date) : new Date(),
        couponCode: coupon_code
      } as any);
      throw new BookingCreationError(409, {
        error: 'QUOTE_EXPIRED',
        message: 'Price quote has expired. Review fresh total before confirming.',
        fresh_quote: freshQuote
      });
    }
    const quoteItems = quoteRecord.pricing_breakdown?.items || [];

    // Zero-trust: the quote we are about to price from must carry a signature
    // matching its stored contents. The resolved per-item prices and (for
    // time_block) durations are inside the HMAC payload, so this also pins the
    // job length the customer was originally quoted at.
    if (!pricingEngine.verifyQuoteSignature(quoteRecord.pricing_breakdown)) {
      throw new BookingCreationError(409, {
        error: 'QUOTE_SIGNATURE_INVALID',
        message: 'Pricing quote signature is missing or invalid. Please re-quote before confirming.'
      });
    }

    // The cart and the quote must describe the same order: same subservices
    // AND the same per-item quantities. Previously only the sorted id-set was
    // compared, so a silently changed quantity slipped through and was billed
    // from the quote anyway.
    const quoteQty = new Map<string, number>();
    for (const qi of quoteItems) {
      const key = String(qi.subservice_id || qi.subserviceId);
      quoteQty.set(key, (quoteQty.get(key) || 0) + (Number(qi.quantity) || 1));
    }
    const cartQty = new Map<string, number>();
    for (const ci of cart.items) {
      const key = String(ci.subservice_id);
      cartQty.set(key, (cartQty.get(key) || 0) + (Number(ci.quantity) || 1));
    }
    const payloadMatches =
      quoteQty.size === cartQty.size &&
      [...cartQty.entries()].every(([id, q]) => quoteQty.get(id) === q);
    if (!payloadMatches) {
      throw new BookingCreationError(409, {
        error: 'QUOTE_PAYLOAD_MISMATCH',
        message: 'Cart items do not match the pricing quote. Please re-quote.'
      });
    }
  }

  let calculatedQuote: any = null;
  if (!quoteRecord) {
    for (const i of cart.items) {
      const sub: any = subserviceMap.get(String(i.subservice_id));
      if (!sub) throw new BookingCreationError(400, { message: `Subservice not found: ${i.subservice_id}` });
      if (i.package_name) {
        const packages = Array.isArray(sub.packages) ? sub.packages : [];
        const matchedPkg = packages.find((p: any) => p.name === i.package_name || p.package_name === i.package_name);
        if (!matchedPkg) throw new BookingCreationError(400, { message: `Invalid package "${i.package_name}" for service "${sub.subservice_name}"` });
      }
      if (i.variant_name) {
        const variants = Array.isArray(sub.variants) ? sub.variants : [];
        const matchedVariant = variants.find((v: any) => v.name === i.variant_name || v.variant_name === i.variant_name);
        if (!matchedVariant) throw new BookingCreationError(400, { message: `Invalid variant "${i.variant_name}" for service "${sub.subservice_name}"` });
      }
    }

    const firstItem = cart.items[0];
    const authoritativeItems = cart.items.map(i => {
      const sub: any = subserviceMap.get(String(i.subservice_id));
      return {
        subserviceId: String(i.subservice_id),
        quantity: Number(i.quantity) || 1,
        price: unitBasePrice(i, sub),
        packageName: i.package_name,
        variantName: i.variant_name,
        durationMinutes: Number(i.duration_minutes ?? i.durationMinutes) || undefined,
        selections: i.selections
      };
    });

    calculatedQuote = await pricingEngine.calculateQuote({
      userId: String(canonicalUserId),
      items: authoritativeItems,
      timeSlot: firstItem?.selected_time_slot,
      scheduledDate: firstItem?.selected_date ? new Date(firstItem.selected_date) : new Date(),
      couponCode: coupon_code
    } as any);

    if (!programmatic) {
      let clientSnapshotTotal = 0;
      for (const item of cart.items) {
        clientSnapshotTotal += Number(item.price_snapshot || item.price || 0) * (Number(item.quantity) || 1);
      }
      const serverSubtotal = calculatedQuote.subtotal;
      if (Math.abs(clientSnapshotTotal - serverSubtotal) > 0.01) {
        console.warn('[SECURITY TELEMETRY] Legacy price discrepancy detected:', {
          userId: canonicalUserId, clientSnapshotTotal, serverSubtotal,
          difference: serverSubtotal - clientSnapshotTotal,
          appVersion: input.appVersion || 'legacy', platform: input.platform || 'legacy', timestamp: new Date()
        });
      }
      if (serverSubtotal > clientSnapshotTotal + 0.01) {
        throw new BookingCreationError(409, {
          error: 'PRICE_CHANGED_APP_UPDATE_REQUIRED',
          message: 'Catalog prices have updated. Please refresh your cart or update your app to confirm at current rates.',
          server_subtotal: serverSubtotal, client_snapshot: clientSnapshotTotal
        });
      }
    }

    const generatedQuoteId = `QT-LEGACY-${Date.now()}-${Math.floor(1000 + Math.random() * 9000)}`;
    quoteRecord = await PricingQuoteRepository.create({
      quote_id: generatedQuoteId,
      user_id: String(canonicalUserId),
      items: calculatedQuote.items,
      subtotal: calculatedQuote.subtotal,
      slot_charge: calculatedQuote.slot_charge,
      membership_discount: calculatedQuote.membership_discount,
      coupon_discount: calculatedQuote.coupon_discount,
      tax_amount: calculatedQuote.tax_amount,
      final_total: calculatedQuote.final_total,
      pricingSnapshot: calculatedQuote.pricingSnapshot,
      hmacSignature: calculatedQuote.hmacSignature,
      status: 'ACTIVE',
      expires_at: new Date(Date.now() + 15 * 60 * 1000)
    });
  }

  // The signed quote breakdown is the authoritative source for money and job
  // length. `slot_charge` lives on the breakdown; `final_amount` is the
  // tax-inclusive total and must never be read as a slot charge.
  const appliedBreakdown = quoteRecord
    ? (typeof quoteRecord.pricing_breakdown === 'string'
        ? JSON.parse(quoteRecord.pricing_breakdown)
        : quoteRecord.pricing_breakdown)
    : null;
  const appliedSlotCharge = quoteRecord
    ? (Number(appliedBreakdown?.slot_charge ?? 0) || 0)
    : (calculatedQuote?.slot_charge || 0);
  const appliedSnapshot = quoteRecord ? (appliedBreakdown || {}) : (calculatedQuote?.pricingSnapshot || {});
  const appliedTrace = appliedSnapshot?.explainabilityTrace
    || appliedSnapshot?.pricingSnapshot?.explainabilityTrace || [];
  // Per-item resolved lines the booking is priced and scheduled from.
  const quoteItemsForBooking: any[] = (quoteRecord ? appliedBreakdown?.items : calculatedQuote?.items) || [];

  const groupBookingId = `ORD-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;

  let finalOrderAmount = 0;
  for (const item of cart.items) {
    const sub = subserviceMap.get(String(item.subservice_id));
    const { itemTotal: itemPrice } = resolveQuoteItem(quoteItemsForBooking, item, unitBasePrice(item, sub), 0);
    const itemDiscount = cart.total > 0 ? (itemPrice / cart.total) * totalDiscount : 0;
    finalOrderAmount += Math.max(0, itemPrice - itemDiscount);
  }
  finalOrderAmount += appliedSlotCharge;

  // Payment verification
  let payment_status: 'paid' | 'pending' = 'pending';
  let resolvedPaymentId: string | undefined = undefined;
  if (normalizedPaymentMethod === 'online') {
    if (programmatic && (!raw_payment_id || String(raw_payment_id).trim() === '')) {
      // System-spawned bookings (recurring occurrences, additional-work
      // children) do not pre-verify a gateway payment: the money is collected
      // later via the amendment-delta rails or at completion. Payment stays
      // 'pending' on the online rail — never COD.
    } else if (!raw_payment_id || typeof raw_payment_id !== 'string' || raw_payment_id.trim() === '') {
      throw new BookingCreationError(402, { message: 'Online payment reference is missing or invalid. Please complete payment first.' });
    } else {
    const verificationResult = await verifyPaymentInternal(raw_payment_id.trim());
    if (!verificationResult || !verificationResult.verified) {
      throw new BookingCreationError(402, {
        message: 'Online payment not verified. Please complete payment before booking.',
        payment_status: verificationResult?.payment?.payment_status || 'not_found',
      });
    }
    const paymentUserId = verificationResult.payment?.user_id?.toString();
    if (paymentUserId && paymentUserId !== input.rawUserId?.toString()) {
      throw new BookingCreationError(403, { message: 'Payment does not belong to this user.' });
    }
    resolvedPaymentId = verificationResult.payment?._id?.toString() || raw_payment_id;
    payment_status = 'paid';
    }
  }

  const targetDate = preferred_date || cart.preferred_date || new Date().toISOString().split('T')[0];
  const targetStartStr = preferred_start_time || cart.preferred_start_time || '10:00 AM';
  const mode = scheduling_mode || cart.scheduling_mode || 'sequential';

  let currentPointer = scheduled_at_override ? new Date(scheduled_at_override) : parseSlotToDate(targetDate, targetStartStr);

  // Transactional creation
  let order: any;
  let createdBookings: BookingEntity[];
  try {
    const out = await withTransaction(db, async (client) => {
    const orderInsertRes = await client.query(
      `INSERT INTO booking.orders (user_id, items, total_amount, currency, status)
       VALUES ((SELECT id FROM auth.users WHERE id = public.try_uuid($1) OR legacy_mongo_id = $1 LIMIT 1), $2, $3, 'INR', $4)
       RETURNING *`,
      [input.rawUserId, JSON.stringify(cart.items), finalOrderAmount, payment_status === 'paid' ? 'completed' : 'pending']
    );
    const orderRow = orderInsertRes.rows[0];

    const insertedBookings: any[] = [];
    for (const item of cart.items) {
      const sub = subserviceMap.get(String(item.subservice_id));
      const fbDuration = Number(sub?.duration_minutes || sub?.duration || 60);
      const resolved = resolveQuoteItem(quoteItemsForBooking, item, unitBasePrice(item, sub), fbDuration);
      const itemPrice = resolved.itemTotal;
      const itemDiscount = cart.total > 0 ? (itemPrice / cart.total) * totalDiscount : 0;
      const payableAmount = Math.max(0, itemPrice - itemDiscount) + (appliedSlotCharge / cart.items.length);

      // Schedule from the quote's server-resolved length (time_block + option/
      // add-on extra_minutes) when present, otherwise the catalog duration.
      const effectiveDuration = resolved.durationMinutes * (Number(item.quantity) || 1);
      const transitionMinutes = 15;

      let itemBookingDate: Date;
      let itemSlotLabel: string;

      if (mode === 'custom' && item.selected_date && item.selected_time_slot) {
        itemBookingDate = parseSlotToDate(item.selected_date, item.selected_time_slot.split('-')[0].trim());
        itemSlotLabel = item.selected_time_slot;
      } else {
        itemBookingDate = new Date(currentPointer.getTime());
        const itemEndDate = new Date(itemBookingDate.getTime() + effectiveDuration * 60 * 1000);
        itemSlotLabel = `${formatDateToSlot(itemBookingDate)} - ${formatDateToSlot(itemEndDate)}`;
        currentPointer = new Date(itemEndDate.getTime() + transitionMinutes * 60 * 1000);
      }

      const plannedEnd = new Date(itemBookingDate.getTime() + effectiveDuration * 60 * 1000);
      const startOtpPlain = crypto.randomInt(100000, 999999).toString();
      const endOtpPlain = crypto.randomInt(100000, 999999).toString();
      const bookingDisplayId = `BK-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;

      const bookingRes = await client.query(
        `INSERT INTO booking.bookings (
           booking_id, order_id, user_id, subservice_id, address_id,
           variant_name, scheduled_at, booking_time, estimated_duration,
           planned_end_time, service_price, discount_amount, slot_charge,
           payable_amount, slot_pricing_snapshot, pricing_explainability,
           payment_method, payment_status, payment_id, payment_link_status,
           idempotency_key, correlation_id, quote_id, status, refund_status,
           is_reviewed, start_otp, start_otp_attempts, start_otp_verified,
           end_otp, end_otp_attempts, end_otp_verified,
           parent_booking_id, booking_kind, recurring_plan_id
         ) VALUES (
           $1, $2, $3,
           (SELECT id FROM catalog.subservices WHERE id = public.try_uuid($4) OR legacy_mongo_id = $4 LIMIT 1),
           (SELECT id FROM auth.addresses WHERE id = public.try_uuid($5) OR legacy_mongo_id = $5 LIMIT 1),
           $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18,
           $19::uuid, $20, $21, $22, $23, 'pending', 'none', false, $24, 0, false, $25, 0, false,
           $26::uuid, $27, $28::uuid
         ) RETURNING *`,
        [
          bookingDisplayId, orderRow.id, canonicalUserId, item.subservice_id, addressId,
          item.package_name || null, itemBookingDate, itemSlotLabel, effectiveDuration,
          plannedEnd, itemPrice, itemDiscount, appliedSlotCharge / cart.items.length,
          payableAmount, JSON.stringify(appliedSnapshot), JSON.stringify(appliedTrace),
          normalizedPaymentMethod, payment_status, resolvedPaymentId ? resolvedPaymentId : null,
          resolvedPaymentId ? 'linked' : 'pending', idempotencyKey || null, correlation_id || null,
          quoteRecord.quote_id, startOtpPlain, endOtpPlain,
          parent_booking_id || null, booking_kind, recurring_plan_id || null
        ]
      );
      const mapped = mapBookingRow(bookingRes.rows[0]);
      insertedBookings.push(mapped);

      await client.query(
        `INSERT INTO booking.event_outbox (event_id, event_type, payload, status)
         VALUES ($1, 'BookingCreated', $2, 'PENDING')
         ON CONFLICT (event_id) DO NOTHING`,
        [
          `booking.created:${mapped.id}`,
          JSON.stringify({ bookingId: mapped.id, bookingDisplayId: mapped.booking_id, userId: mapped.user_id })
        ]
      );
    }

    // Atomically consume the quote
    const consumeRes = await client.query(
      `UPDATE booking.pricing_quotes SET consumed_at = NOW(), booking_id = $1
       WHERE quote_id = $2 AND consumed_at IS NULL RETURNING id`,
      [insertedBookings[0].id, quoteRecord.quote_id]
    );
    if (consumeRes.rowCount === 0) {
      throw new Error('QUOTE_CONCURRENTLY_CONSUMED');
    }

    // Anti-Race Coupon Validation & Insertion
    if (coupon_code && totalDiscount > 0) {
      const couponLockRes = await client.query(
        `SELECT id, usage_limit, per_user_limit FROM catalog.coupons WHERE (code = $1 OR id = public.try_uuid($1)) FOR UPDATE`,
        [coupon_code]
      );
      if ((couponLockRes.rowCount ?? 0) > 0) {
        const couponRow = couponLockRes.rows[0];
        const totalUsesRes = await client.query(`SELECT COUNT(*)::int AS cnt FROM booking.coupon_redemptions WHERE coupon_id = $1`, [couponRow.id]);
        const userUsesRes = await client.query(`SELECT COUNT(*)::int AS cnt FROM booking.coupon_redemptions WHERE coupon_id = $1 AND user_id = $2`, [couponRow.id, canonicalUserId]);
        const totalUses = totalUsesRes.rows[0]?.cnt || 0;
        const userUses = userUsesRes.rows[0]?.cnt || 0;
        if (couponRow.usage_limit > 0 && totalUses >= couponRow.usage_limit) throw new Error('COUPON_GLOBAL_LIMIT_EXCEEDED');
        if (couponRow.per_user_limit > 0 && userUses >= couponRow.per_user_limit) throw new Error('COUPON_USER_LIMIT_EXCEEDED');
        await client.query(
          `INSERT INTO booking.coupon_redemptions (coupon_id, user_id, booking_id, discount_amount, currency) VALUES ($1, $2, $3::uuid, $4, 'INR')`,
          [couponRow.id, canonicalUserId, insertedBookings[0].id, totalDiscount]
        );
      }
    }

    // Clear cart (HTTP checkout only)
    if (!programmatic) {
      await client.query(`UPDATE booking.carts SET items = '[]'::jsonb, total = 0, updated_at = NOW() WHERE user_id = $1`, [canonicalUserId]);
    }

    return { order: orderRow, createdBookings: insertedBookings };
    });
    order = out.order;
    createdBookings = out.createdBookings;
  } catch (txnErr: any) {
    // Blocker 4: the SELECT-then-INSERT idempotency pre-check can race when
    // two concurrent callers use the SAME idempotency_key (e.g. the recurring
    // worker re-claiming a run after a lease expiry while the original claim
    // is still alive, or a customer double-tapping Pay). One side wins the
    // unique index `ux_booking_idempotency (user_id, idempotency_key)` and
    // the other receives a 23505. We translate that into the same 201 replay
    // signal the pre-check emits, so callers can record the existing booking
    // instead of treating it as a creation failure. Without this catch, the
    // crash window between booking commit and run markRun CREATED would
    // surface as a hard failure on the retry path.
    if (idempotencyKey && txnErr?.code === '23505' && /ux_booking_idempotency/.test(String(txnErr?.constraint || ''))) {
      const replayRes = await db.query(
        `SELECT b.* FROM booking.bookings b
         WHERE b.user_id = $1::uuid AND b.idempotency_key = $2 AND b.deleted_at IS NULL`,
        [canonicalUserId, idempotencyKey]
      );
      if (replayRes.rows.length > 0) {
        const bookings = replayRes.rows.map(mapBookingRow);
        throw new BookingCreationError(201, {
          message: 'Order and Bookings created successfully (idempotent replay caught at insert)',
          order_id: bookings[0].booking_id,
          bookings,
        });
      }
    }
    throw txnErr;
  }

  // Post-commit: payment linkage + background dispatch (external effects, outside txn)
  if (createdBookings.length > 0) {
    linkPaymentInternal({
      payment_id: resolvedPaymentId,
      booking_id: createdBookings[0].id,
      order_id: order.id,
      user_id: input.rawUserId,
      amount: finalOrderAmount,
      payment_method: normalizedPaymentMethod,
      correlation_id: correlation_id || idempotencyKey,
    }).catch((err) => console.error('[LINK PAYMENT ERROR]', err.message));

    dispatchMultipleBookings(createdBookings.map(b => b.id)).catch((err) => {
      console.error(`[DISPATCH BATCH ERROR] ${err.message}`);
    });
  }

  return { order, bookings: createdBookings, groupBookingId, finalOrderAmount };
};
