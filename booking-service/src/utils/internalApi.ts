import axios from 'axios';
import http from 'http';
import https from 'https';
import { equalJitterDelayMs, getInternalServiceKey, installCircuitBreaker, sleep } from '@bharatclap/shared';

// ponytail: keep-alive agents reuse TCP connections across inter-service calls (~10-50ms saved per call)
const keepAliveAgent = new http.Agent({ keepAlive: true, maxSockets: 50 });
const keepAliveHttpsAgent = new https.Agent({ keepAlive: true, maxSockets: 50 });

const internalAxios = axios.create({
  timeout: 8000, // 8s timeout for internal calls to prevent premature failure during heavy batch queries
  httpAgent: keepAliveAgent,
  httpsAgent: keepAliveHttpsAgent,
});

// A dead peer must not burn the caller's whole timeout budget on every
// request. After repeated failures the breaker opens and the call fails fast.
installCircuitBreaker(internalAxios, { serviceName: 'booking-service' });

const AUTH_SERVICE_URL = process.env.AUTH_SERVICE_URL || 'http://127.0.0.1:5001';
const CATALOG_SERVICE_URL = process.env.CATALOG_SERVICE_URL || 'http://127.0.0.1:5002';
const PROVIDER_SERVICE_URL = process.env.PROVIDER_SERVICE_URL || 'http://127.0.0.1:5003';
const PAYMENT_SERVICE_URL = process.env.PAYMENT_SERVICE_URL || 'http://127.0.0.1:5005';
const NOTIFICATION_SERVICE_URL = process.env.NOTIFICATION_SERVICE_URL || 'http://127.0.0.1:5006';

/**
 * Returns the x-internal-service-key header for service-to-service calls.
 * All internal/batch endpoints require this header for authentication.
 */
const internalHeaders = () => {
  return { 'x-internal-service-key': getInternalServiceKey() };
};


// Types for responses
export interface InternalUser {
  _id: string;
  name?: string;
  email?: string;
  phone?: string;
  profile_image?: string;
}

export interface InternalAddress {
  _id: string;
  address_line?: string;
  city?: string;
  pincode?: string;
  coordinates?: any;
  /**
   * The address coordinates as SCALAR columns.
   *
   * `auth.addresses` stores the position in `latitude` / `longitude`; there
   * is NO GeoJSON object on the payload. The shared resolver
   * (`resolveAddressCoordinates`) reads these first.
   */
  latitude?: number | string | null;
  longitude?: number | string | null;
}

export interface InternalProvider {
  _id: string;
  user_id: string | any;
  distance?: number;
  status?: string;
}

export interface InternalCategory {
  _id: string;
  category_name?: string;
  icon?: string;
}

export interface InternalService {
  _id: string;
  service_name?: string;
  category_id?: string | any;
}

export interface InternalSubService {
  _id: string;
  id?: string;
  subservice_name?: string;
  service_id?: string | any;
  // 064 pricing-model fields (present on /api/batch responses since catalog carried them)
  pricing_model_type?: string;
  pricing_config?: Record<string, any>;
  option_groups?: any[];
  addons?: any[];
}

// Fetch Users Batch
export const getUsersBatch = async (ids: string[]): Promise<InternalUser[]> => {
  if (ids.length === 0) return [];
  try {
    const response = await internalAxios.post(`${AUTH_SERVICE_URL}/api/users/batch`, { ids }, {
      headers: internalHeaders()
    });
    return response.data;
  } catch (error: any) {
    console.error('[INTERNAL API] getUsersBatch error:', error.message);
    return [];
  }
};

// Fetch Addresses Batch
export const getAddressesBatch = async (ids: string[]): Promise<InternalAddress[]> => {
  if (ids.length === 0) return [];
  try {
    const response = await internalAxios.post(`${AUTH_SERVICE_URL}/api/address/batch`, { ids }, {
      headers: internalHeaders()
    });
    return response.data;
  } catch (error: any) {
    console.error('[INTERNAL API] getAddressesBatch error:', error.message);
    return [];
  }
};

// Fetch Providers Batch
export const getProvidersBatch = async (ids: string[]): Promise<InternalProvider[]> => {
  if (ids.length === 0) return [];
  try {
    const response = await internalAxios.post(`${PROVIDER_SERVICE_URL}/api/providers/batch`, { ids }, {
      headers: internalHeaders()
    });
    return response.data;
  } catch (error: any) {
    console.error('[INTERNAL API] getProvidersBatch error:', error.message);
    return [];
  }
};

// Fetch a single Provider by user_id (internal, no Bearer token needed)
export const getProviderByUserId = async (userId: string): Promise<InternalProvider | null> => {
  try {
    const response = await internalAxios.post(`${PROVIDER_SERVICE_URL}/api/providers/by-user-ids`, { userIds: [userId] }, {
      headers: internalHeaders()
    });
    const providers: InternalProvider[] = response.data;
    return providers.length > 0 ? providers[0] : null;
  } catch (error: any) {
    console.error('[INTERNAL API] getProviderByUserId error:', error.message);
    return null;
  }
};

/**
 * Ask provider-service to rebuild a provider's rating accumulators from the
 * review rows booking-service owns. Used after an edit or a delete, where a
 * delta update would leave the stored average permanently wrong. Fire-and-forget
 * from the caller's point of view: the outbox/poller path can recover a miss,
 * and a review edit must not fail because an internal hop did.
 */
export const recomputeProviderRating = async (providerId: string): Promise<boolean> => {
  try {
    const response = await internalAxios.post(
      `${PROVIDER_SERVICE_URL}/api/internal/provider/recompute-rating`,
      { providerId: String(providerId) },
      { headers: internalHeaders(), timeout: 5000 }
    );
    return response.data?.success === true;
  } catch (error: any) {
    console.error('[INTERNAL API] recomputeProviderRating error:', error.message);
    return false;
  }
};

// Fetch Catalog Batch
export const getCatalogBatch = async (
  subserviceIds: string[] = [],
  serviceIds: string[] = [],
  categoryIds: string[] = [],
  couponIds: string[] = [],
  populateRelated: boolean = false
): Promise<{ subservices: InternalSubService[], services: InternalService[], categories: InternalCategory[], coupons: any[] }> => {
  try {
    const response = await internalAxios.post(`${CATALOG_SERVICE_URL}/api/batch`, {
      subserviceIds, serviceIds, categoryIds, couponIds, populateRelated
    }, {
      headers: internalHeaders()
    });
    return response.data;
  } catch (error: any) {
    console.error('[INTERNAL API] getCatalogBatch error:', error.message);
    return { subservices: [], services: [], categories: [], coupons: [] };
  }
};

// Fetch Active Membership Features
export const getActiveMembershipFeatures = async (userId: string): Promise<any> => {
  try {
    const response = await internalAxios.get(`${PAYMENT_SERVICE_URL}/api/user-memberships/user/${userId}/active`, {
      headers: internalHeaders()
    });
    const activeMembership = response.data;
    if (!activeMembership || !activeMembership.membership_id) return null;

    // Now fetch the actual membership features from catalog-service
    const membershipResponse = await internalAxios.get(`${CATALOG_SERVICE_URL}/api/memberships/${activeMembership.membership_id}`);
    return membershipResponse.data;
  } catch (error: any) {
    // Silently fail if no membership
    return null;
  }
};

// Fetch User Stats
export const getUserStats = async (): Promise<any> => {
  try {
    const response = await internalAxios.get(`${AUTH_SERVICE_URL}/api/users/stats`, {
      headers: internalHeaders()
    });
    return response.data;
  } catch (error: any) {
    console.error('[INTERNAL API] getUserStats error:', error.message);
    return null;
  }
};

// Fetch Provider Stats
export const getProviderStats = async (): Promise<any> => {
  try {
    const response = await internalAxios.get(`${PROVIDER_SERVICE_URL}/api/providers/stats`, {
      headers: internalHeaders()
    });
    return response.data;
  } catch (error: any) {
    console.error('[INTERNAL API] getProviderStats error:', error.message);
    return null;
  }
};

// Notifications
export const sendAdminNotification = async (title: string, message: string, type: string, metadata?: any) => {
  try {
    await internalAxios.post(`${NOTIFICATION_SERVICE_URL}/api/notifications`, {
      recipient_type: 'Admin',
      title,
      message,
      type,
      metadata
    }, {
      headers: internalHeaders()
    });
  } catch (error) {
    console.error('[INTERNAL API] sendAdminNotification failed:', error);
  }
};

export const sendNotification = async (recipientId: string, title: string, message: string, type: string, metadata?: any) => {
  try {
    await internalAxios.post(`${NOTIFICATION_SERVICE_URL}/api/notifications`, {
      recipient_id: recipientId,
      recipient_type: 'User',
      title,
      message,
      type,
      metadata
    }, {
      headers: internalHeaders()
    });
  } catch (error) {
    console.error('[INTERNAL API] sendNotification failed:', error);
  }
};

export const sendProviderNotification = async (recipientId: string, title: string, message: string, type: string, metadata?: any) => {
  try {
    await internalAxios.post(`${NOTIFICATION_SERVICE_URL}/api/notifications`, {
      recipient_id: recipientId,
      recipient_type: 'Provider',
      title,
      message,
      type,
      metadata
    }, {
      headers: internalHeaders()
    });
  } catch (error) {
    console.error('[INTERNAL API] sendProviderNotification failed:', error);
  }
};

export const enqueueSmsNotification = async (phone: string, title: string, body: string) => {
  try {
    await internalAxios.post(`${NOTIFICATION_SERVICE_URL}/api/notifications/enqueue`, {
      type: 'sms',
      recipient: phone,
      title,
      body
    }, {
      headers: internalHeaders()
    });
  } catch (error) {
    console.error('[INTERNAL API] enqueueSmsNotification failed:', error);
  }
};

export const emitSocketEvent = async (userId: string, event: string, data: any): Promise<void> => {
  try {
    await internalAxios.post(`${PROVIDER_SERVICE_URL}/api/internal/emit`, {
      userId,
      event,
      data,
    }, {
      headers: internalHeaders(),
    });
  } catch (error: any) {
    console.error('[INTERNAL API] emitSocketEvent failed:', error.message);
  }
};

export const updateProviderStatusInternal = async (
  providerId: string,
  isBusy?: boolean,
  availability_status?: 'available' | 'busy' | 'offline'
): Promise<void> => {
  try {
    await internalAxios.post(`${PROVIDER_SERVICE_URL}/api/internal/provider/status`, {
      providerId,
      isBusy,
      availability_status,
    }, {
      headers: internalHeaders(),
    });
  } catch (error: any) {
    console.error('[INTERNAL API] updateProviderStatusInternal failed:', error.message);
  }
};

export const cleanupBookingTrackingInternal = async (bookingId: string): Promise<void> => {
  try {
    await internalAxios.post(`${PROVIDER_SERVICE_URL}/api/internal/booking/cleanup-tracking`, {
      booking_id: bookingId,
    }, {
      headers: internalHeaders(),
    });
  } catch (error: any) {
    console.error('[INTERNAL API] cleanupBookingTrackingInternal failed:', error.message);
  }
};

/**
 * Create an independent Razorpay collection link for an amendment price delta.
 * Reuses the payment-service COD collection endpoint (explicit amount), so the
 * original 1:1 booking_payment_collections row is never touched. The explicit
 * `amendment_ref` is carried in the link notes so the payment_link.paid
 * webhook routes to /internal/amendment-payment/confirmed (never the parent
 * UPI-collection handler). Returns the link reference or null on any failure
 * (the caller keeps the delta pending).
 */
export const createAmendmentCollectionLink = async (payload: {
  booking_id: string;
  booking_display_id?: string;
  amendment_ref: string;
  amount: number;
  customer_name?: string;
  customer_phone?: string;
  customer_email?: string;
}): Promise<{ payment_link_id: string; short_url?: string; expires_at?: string } | null> => {
  try {
    const { data } = await internalAxios.post(`${PAYMENT_SERVICE_URL}/api/payments/create-collection-link`, payload, {
      headers: internalHeaders(),
      timeout: 8000,
    });
    if (!data?.payment_link_id) return null;
    return { payment_link_id: data.payment_link_id, short_url: data.short_url, expires_at: data.expires_at };
  } catch (error: any) {
    console.error('[INTERNAL API] createAmendmentCollectionLink failed:', error.message);
    return null;
  }
};

export const linkPaymentInternal = async (payload: {
  payment_id?: string;
  booking_id?: string;
  order_id?: string;
  user_id?: string;
  amount?: number;
  payment_method?: string;
  payment_provider?: string;
  payment_channel?: string;
  transaction_id?: string;
  correlation_id?: string;
  payment_attempt_id?: string;
}, retries = 3): Promise<any> => {
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const { data } = await internalAxios.post(`${PAYMENT_SERVICE_URL}/api/payments/internal/link`, payload, {
        headers: internalHeaders(),
        timeout: 5000,
      });
      return data?.payment || null;
    } catch (error: any) {
      console.error(`[INTERNAL API] linkPaymentInternal attempt ${attempt}/${retries} failed:`, error.message);
      if (attempt === retries) return null;
      // Jittered exponential backoff: without the randomness every payment
      // that failed at the same instant retries at the same instant, and the
      // payment-service is hit by the whole herd at once when it recovers.
      await sleep(equalJitterDelayMs(attempt - 1, 300, 5000));
    }
  }
  return null;
};

// ponytail: read-only payment verification — never mutates payment state
export const verifyPaymentInternal = async (paymentId: string): Promise<{ verified: boolean; payment: any } | null> => {
  try {
    const { data } = await internalAxios.get(`${PAYMENT_SERVICE_URL}/api/payments/internal/verify/${paymentId}`, {
      headers: internalHeaders(),
      timeout: 5000,
    });
    return data || null;
  } catch (error: any) {
    console.error('[INTERNAL API] verifyPaymentInternal failed:', error.message);
    return null;
  }
};

// Expire all pending job requests for given booking IDs (called on high demand timeout)
export const expireJobRequestsForBookings = async (bookingIds: string[]): Promise<void> => {
  if (bookingIds.length === 0) return;
  try {
    await internalAxios.post(`${PROVIDER_SERVICE_URL}/api/internal/job-requests/expire-batch`, {
      bookingIds
    }, {
      headers: internalHeaders()
    });
  } catch (error: any) {
    console.error('[INTERNAL API] expireJobRequestsForBookings failed:', error.message);
  }
};

export const triggerRefundEvaluationInternal = async (
  bookingId: string,
  reason: string,
  idempotencyKey?: string,
  cancellationFee?: number
): Promise<any> => {
  const REFUND_SERVICE_URL = process.env.REFUND_SERVICE_URL || 'http://127.0.0.1:5007';
  const key = idempotencyKey || `${bookingId}:${reason}`;
  const body: Record<string, any> = { booking_id: bookingId, reason };
  // Only include the fee when one is actually charged (fee > 0). A 0 / undefined
  // fee keeps the payload byte-for-byte identical to today's full-refund call.
  if (typeof cancellationFee === 'number' && cancellationFee > 0) {
    body.cancellation_fee = cancellationFee;
  }
  try {
    const { data } = await internalAxios.post(
      `${REFUND_SERVICE_URL}/api/refunds/internal/evaluate`,
      body,
      {
        headers: {
          ...internalHeaders(),
          'x-idempotency-key': key
        }
      }
    );
    return data;
  } catch (error: any) {
    console.error('[INTERNAL API] triggerRefundEvaluationInternal failed:', error.message);
    return null;
  }
};

// Search Users by Keyword (for admin search across bookings by customer or provider name)
export const searchUserIdsByKeyword = async (keyword: string): Promise<string[]> => {
  if (!keyword || !keyword.trim()) return [];
  try {
    const response = await internalAxios.post(`${AUTH_SERVICE_URL}/api/users/internal/search`, { keyword }, {
      headers: internalHeaders()
    });
    const users = Array.isArray(response.data) ? response.data : [];
    return users.map((u: any) => String(u._id));
  } catch (error: any) {
    console.error('[INTERNAL API] searchUserIdsByKeyword error:', error.message);
    return [];
  }
};

export interface AssignEligibilityResult {
  eligible: boolean;
  reasons: Array<{ code: string; message: string }>;
  provider?: {
    provider_id: string;
    user_id: string;
    status: string;
    availability_status: string;
    is_online: boolean;
    distance_meters: number | null;
    rating: number | null;
  };
}

/**
 * Ask provider-service whether a specific partner is eligible for a booking.
 * Fail-closed: a null result means the eligibility service is unreachable, so
 * the admin assign path must NOT proceed without an explicit override.
 */
export const checkAssignEligibility = async (payload: {
  providerId: string;
  subserviceId: string;
  latitude: number;
  longitude: number;
  scheduledAt?: string;
  bookingTime?: string;
  excludeBookingId?: string;
}): Promise<AssignEligibilityResult | null> => {
  try {
    const { data } = await internalAxios.post(`${PROVIDER_SERVICE_URL}/api/providers/internal/assign-eligibility`, payload, {
      headers: internalHeaders()
    });
    return data as AssignEligibilityResult;
  } catch (error: any) {
    console.error('[INTERNAL API] checkAssignEligibility error:', error.message);
    return null;
  }
};

/**
 * Fetch the ranked, assignable partner list for the admin picker.
 *
 * The provider-service response also carries the configured daily booking
 * limit, so the admin picker can tell the operator WHY a partner at their
 * limit cannot be assigned.
 */
export const getAssignCandidatesWithQuota = async (payload: {
  subserviceId: string;
  latitude: number;
  longitude: number;
  scheduledAt?: string;
  bookingTime?: string;
}): Promise<{ candidates: any[]; dailyLimit: number | null }> => {
  try {
    const { data } = await internalAxios.post(`${PROVIDER_SERVICE_URL}/api/providers/internal/assign-candidates`, payload, {
      headers: internalHeaders()
    });
    return {
      candidates: Array.isArray(data?.candidates) ? data.candidates : [],
      dailyLimit: typeof data?.daily_limit === 'number' ? data.daily_limit : null,
    };
  } catch (error: any) {
    console.error('[INTERNAL API] getAssignCandidates error:', error.message);
    return { candidates: [], dailyLimit: null };
  }
};

/**
 * Fetch the ranked, assignable partner list for the admin picker.
 */
export const getAssignCandidates = async (payload: {
  subserviceId: string;
  latitude: number;
  longitude: number;
  scheduledAt?: string;
  bookingTime?: string;
}): Promise<any[]> => {
  const { candidates } = await getAssignCandidatesWithQuota(payload);
  return candidates;
};

/**
 * Gate 4B: cross-service travel-time estimate. TravelTimeService is a
 * provider-service singleton (OSRM primary, Haversine fallback, 5-min grid
 * cache) that booking-service cannot import, so the schedule validation reads
 * it through this internal endpoint. Coordinates are plain {lat,lng}; the
 * caller resolves them from the authoritative address records.
 *
 * Fail-closed: null means the estimate is UNAVAILABLE (routing down or a
 * malformed pair) — the caller must NOT reserve a provider window on a
 * missing travel time; it surfaces a retryable SCHEDULE_VALIDATION_UNAVAILABLE
 * rather than silently treating travel as zero.
 */
export interface TravelEstimateResult {
  durationMinutes: number;
  distanceMeters: number;
  confidenceScore: number;
  providerName: string;
}

export const getTravelEstimate = async (origin: { lat: number; lng: number }, destination: { lat: number; lng: number }): Promise<TravelEstimateResult | null> => {
  try {
    const { data } = await internalAxios.post(`${PROVIDER_SERVICE_URL}/api/providers/internal/travel-estimate`, { origin, destination }, {
      headers: internalHeaders(),
      timeout: 5000,
    });
    if (!data || typeof data.durationMinutes !== 'number' || !Number.isFinite(data.durationMinutes)) return null;
    return {
      durationMinutes: data.durationMinutes,
      distanceMeters: Number(data.distanceMeters) || 0,
      confidenceScore: Number(data.confidenceScore) || 0,
      providerName: String(data.providerName || 'unknown'),
    };
  } catch (error: any) {
    console.error('[INTERNAL API] getTravelEstimate error:', error.message);
    return null;
  }
};

// Search Providers by Keyword and/or User IDs
export const searchProviderIdsByKeyword = async (userIds: string[], keyword: string): Promise<{ providerIds: string[], userIds: string[] }> => {
  try {
    const response = await internalAxios.post(`${PROVIDER_SERVICE_URL}/api/providers/internal/search`, { keyword, userIds }, {
      headers: internalHeaders()
    });
    const providers = Array.isArray(response.data) ? response.data : [];
    const pIds: string[] = [];
    const pUserIds: string[] = [];

    providers.forEach((p: any) => {
      const idStr = String(p._id);
      const uIdStr = String(p.user_id?._id || p.user_id);
      if (idStr && !pIds.includes(idStr)) pIds.push(idStr);
      if (uIdStr && !pUserIds.includes(uIdStr)) pUserIds.push(uIdStr);
    });

    return { providerIds: pIds, userIds: pUserIds };
  } catch (error: any) {
    console.error('[INTERNAL API] searchProviderIdsByKeyword error:', error.message);
    return { providerIds: [], userIds: [] };
  }
};

/**
 * Check serviceability for a location against the authoritative catalog-service.
 * Returns the full serviceability result or null on error (fail-open for non-critical checks,
 * callers that enforce must treat null as NOT_SERVED).
 */
export interface ServiceabilityCheckResult {
  status: 'LIVE' | 'COMING_SOON' | 'NOT_SERVED' | 'PARTIAL';
  city_id: string | null;
  city_code: string | null;
  city_name: string | null;
  area_id: string | null;
  area_name: string | null;
  available_service_ids: string[] | null;
  resolved_by: 'polygon' | 'pincode' | 'proximity' | null;
  message: string;
}

export const checkServiceability = async (
  lat: number,
  lng: number,
  pincode?: string,
  authoritative: boolean = true
): Promise<ServiceabilityCheckResult | null> => {
  try {
    const params: Record<string, string> = {
      lat: String(lat),
      lng: String(lng),
    };
    if (pincode) params.pincode = pincode;
    if (authoritative) params.authoritative = 'true';

    const response = await internalAxios.get(`${CATALOG_SERVICE_URL}/api/serviceability`, {
      params,
      headers: internalHeaders()
    });
    return response.data as ServiceabilityCheckResult;
  } catch (error: any) {
    console.error('[INTERNAL API] checkServiceability error:', error.message);
    return null;
  }
};
