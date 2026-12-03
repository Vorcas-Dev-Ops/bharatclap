import axios from 'axios';
import http from 'http';
import https from 'https';
import { getInternalServiceKey, installCircuitBreaker } from '@bharatclap/shared';

// ponytail: keep-alive agents reuse TCP connections across inter-service calls
const keepAliveAgent = new http.Agent({ keepAlive: true, maxSockets: 50 });
const keepAliveHttpsAgent = new https.Agent({ keepAlive: true, maxSockets: 50 });

const AUTH_SERVICE_URL = process.env.AUTH_SERVICE_URL || 'http://127.0.0.1:5001';

const internalClient = axios.create({
  timeout: 5000,
  httpAgent: keepAliveAgent,
  httpsAgent: keepAliveHttpsAgent,
});

// A dead peer must not burn the caller's whole timeout budget on every
// request. After repeated failures the breaker opens and the call fails fast.
installCircuitBreaker(internalClient, { serviceName: 'refund-service' });

/**
 * Authoritative auth state for a principal: role, admin_role, status,
 * token_version, isDeleted and permissions.
 *
 * The public `GET /api/users/:id` returns `toSafeProfile`, which deliberately
 * omits `token_version`, so it cannot be used for revocation. The internal
 * endpoint is service-key protected and returns the live row — refund-service
 * never trusts a user token for authorization state (F3).
 */
export const getUserAuthState = async (id: string) => {
  try {
    const { data } = await internalClient.get(`${AUTH_SERVICE_URL}/api/users/internal/${id}`, {
      headers: { 'x-internal-service-key': getInternalServiceKey() },
    });
    return data;
  } catch (error: any) {
    console.error(`[INTERNAL API] getUserAuthState ${id} failed:`, error?.message || error);
    return null;
  }
};
