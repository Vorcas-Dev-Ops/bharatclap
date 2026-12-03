import axios from 'axios';
import http from 'http';
import https from 'https';
import { getInternalServiceKey, installCircuitBreaker } from '@bharatclap/shared';

// ponytail: keep-alive agents reuse TCP connections across inter-service calls
const keepAliveAgent = new http.Agent({ keepAlive: true, maxSockets: 50 });
const keepAliveHttpsAgent = new https.Agent({ keepAlive: true, maxSockets: 50 });

const internalClient = axios.create({
  timeout: 5000,
  httpAgent: keepAliveAgent,
  httpsAgent: keepAliveHttpsAgent,
});

// A dead peer must not burn the caller's whole timeout budget on every
// request. After repeated failures the breaker opens and the call fails fast.
installCircuitBreaker(internalClient, { serviceName: 'payment-service' });

const AUTH_SERVICE_URL = process.env.AUTH_SERVICE_URL || 'http://127.0.0.1:5001';
const CATALOG_SERVICE_URL = process.env.CATALOG_SERVICE_URL || 'http://127.0.0.1:5002';
const BOOKING_SERVICE_URL = process.env.BOOKING_SERVICE_URL || 'http://127.0.0.1:5004';
const NOTIFICATION_SERVICE_URL = process.env.NOTIFICATION_SERVICE_URL || 'http://127.0.0.1:5006';

/**
 * Returns the x-internal-service-key header for service-to-service calls.
 * All internal/batch endpoints require this header for authentication.
 */
const internalHeaders = () => {
  return { 'x-internal-service-key': getInternalServiceKey() };
};

// Users
export const getUsersBatch = async (ids: string[]) => {
  if (!ids.length) return [];
  try {
    const { data } = await internalClient.post(`${AUTH_SERVICE_URL}/api/users/batch`, { ids }, {
      headers: internalHeaders()
    });
    return Array.isArray(data) ? data : [];
  } catch (error) {
    console.error('[INTERNAL API] getUsersBatch failed:', error);
    return [];
  }
};

export const getUserById = async (id: string, token: string) => {
  try {
    const { data } = await internalClient.get(`${AUTH_SERVICE_URL}/api/users/${id}`, {
      headers: { Authorization: token }
    });
    return data;
  } catch (error) {
    console.error(`[INTERNAL API] getUserById ${id} failed:`, error);
    return null;
  }
};

/**
 * Authoritative auth state for a principal: role, admin_role, status,
 * token_version, isDeleted, permissions. Used by `protect` so that a logout,
 * a block or a role change takes effect immediately instead of at token
 * expiry. Requires the internal service key — no user token is trusted here.
 */
export const getUserAuthState = async (id: string) => {
  try {
    const { data } = await internalClient.get(`${AUTH_SERVICE_URL}/api/users/internal/${id}`, {
      headers: internalHeaders(),
    });
    return data;
  } catch (error) {
    console.error(`[INTERNAL API] getUserAuthState ${id} failed:`, error);
    return null;
  }
};

// Addresses
export const getAddressesBatch = async (ids: string[]) => {
  if (!ids.length) return [];
  try {
    const { data } = await internalClient.post(`${AUTH_SERVICE_URL}/api/address/batch`, { ids }, {
      headers: internalHeaders()
    });
    return Array.isArray(data) ? data : [];
  } catch (error) {
    console.error('[INTERNAL API] getAddressesBatch failed:', error);
    return [];
  }
};

// Locations
export const getLocationsBatch = async (ids: string[]) => {
  if (!ids.length) return [];
  try {
    const { data } = await internalClient.post(`${AUTH_SERVICE_URL}/api/locations/batch`, { ids }, {
      headers: internalHeaders()
    });
    return Array.isArray(data) ? data : [];
  } catch (error) {
    console.error('[INTERNAL API] getLocationsBatch failed:', error);
    return [];
  }
};

// Catalog (SubServices, Services)
export const getCatalogBatch = async (
  subserviceIds: string[] = [],
  serviceIds: string[] = [],
  categoryIds: string[] = [],
  couponIds: string[] = []
) => {
  const hasIds = subserviceIds.length || serviceIds.length || categoryIds.length || couponIds.length;
  if (!hasIds) return { subservices: [], services: [], categories: [], coupons: [] };

  try {
    const { data } = await internalClient.post(`${CATALOG_SERVICE_URL}/api/batch`, {
      subserviceIds, serviceIds, categoryIds, couponIds
    }, {
      headers: internalHeaders()
    });
    return data;
  } catch (error) {
    console.error('[INTERNAL API] getCatalogBatch failed:', error);
    return { subservices: [], services: [], categories: [], coupons: [] };
  }
};

// Bookings & Cart
export const getBookingsBatch = async (ids: string[]) => {
  if (!ids.length) return [];
  try {
    const { data } = await internalClient.post(`${BOOKING_SERVICE_URL}/api/bookings/batch`, { ids }, {
      headers: internalHeaders()
    });
    return Array.isArray(data) ? data : [];
  } catch (error) {
    console.error('[INTERNAL API] getBookingsBatch failed:', error);
    return [];
  }
};


export const getUserCartInternal = async (userId: string) => {
  try {
    const { data } = await internalClient.get(`${BOOKING_SERVICE_URL}/api/cart/internal/user-cart/${userId}`, {
      headers: internalHeaders()
    });
    return data;
  } catch (error) {
    console.error(`[INTERNAL API] getUserCartInternal for ${userId} failed:`, error);
    return null;
  }
};
// Notifications
export const sendAdminNotification = async (title: string, message: string, type: string, metadata?: any) => {
  try {
    await internalClient.post(`${NOTIFICATION_SERVICE_URL}/api/notifications`, {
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
    await internalClient.post(`${NOTIFICATION_SERVICE_URL}/api/notifications`, {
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
    await internalClient.post(`${NOTIFICATION_SERVICE_URL}/api/notifications`, {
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

const PROVIDER_SERVICE_URL = process.env.PROVIDER_SERVICE_URL || 'http://127.0.0.1:5003';

export const getProvidersBatch = async (ids: string[]) => {
  if (!ids.length) return [];
  try {
    const { data } = await internalClient.post(`${PROVIDER_SERVICE_URL}/api/providers/batch`, { ids }, {
      headers: internalHeaders()
    });
    return Array.isArray(data) ? data : [];
  } catch (error) {
    console.error('[INTERNAL API] getProvidersBatch failed:', error);
    return [];
  }
};

/**
 * Resolve a partner's *verified* collection VPA.
 * Returns null when the partner has none (provider-service answers 409) — the
 * caller must refuse to build a payable QR in that case. There is deliberately
 * no fallback handle: a QR must never point at an address nobody owns.
 */
export const resolveCollectionVpa = async (
  providerId: string
): Promise<{ provider_id: string; vpa: string; vpa_id: string } | null> => {
  try {
    const { data } = await internalClient.post(
      `${PROVIDER_SERVICE_URL}/api/providers/internal/collection-vpa/resolve`,
      { provider_id: providerId },
      { headers: internalHeaders() }
    );
    return data && data.vpa ? data : null;
  } catch (error: any) {
    const status = error?.response?.status;
    if (status === 409 || status === 404) return null;
    console.error('[INTERNAL API] resolveCollectionVpa failed:', error?.message || error);
    return null;
  }
};

/**
 * Ask provider-service to re-evaluate a partner's COD enforcement state after
 * their dues change. Dues clearing must lift a dispatch suspension immediately,
 * not at the next cron sweep. Best-effort: the sweep is the safety net.
 */
export const reevaluateProviderCodState = async (providerId: string): Promise<void> => {
  try {
    await internalClient.post(
      `${PROVIDER_SERVICE_URL}/api/providers/internal/cod/reevaluate`,
      { provider_id: providerId },
      { headers: internalHeaders() }
    );
  } catch (error: any) {
    console.error('[INTERNAL API] reevaluateProviderCodState failed:', error?.message || error);
  }
};
