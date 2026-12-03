import crypto from 'crypto';
import { Request } from 'express';

/**
 * Verify a telephony webhook secret from the x-webhook-secret header
 * (or a ?token= query parameter for legacy vendor configurations).
 *
 * FAILS CLOSED: when no secret is configured, production and staging
 * reject with 503 (misconfiguration must never expose an unauthenticated
 * webhook). Development allows unsigned webhooks with a loud warning so
 * local mock flows keep working.
 */
export function assertWebhookSecret(req: Request, configuredSecret: string): void {
  const isProduction = process.env.NODE_ENV === 'production' || process.env.NODE_ENV === 'staging';

  if (!configuredSecret) {
    if (isProduction) {
      throw Object.assign(
        new Error('Webhook secret not configured (TELEPHONY_WEBHOOK_SECRET missing)'),
        { statusCode: 503, isConfigError: true }
      );
    }
    console.warn('[MASKING-AUTH] TELEPHONY_WEBHOOK_SECRET not set — accepting unsigned webhook (NON-PRODUCTION ONLY)');
    return;
  }

  const headerToken = req.headers['x-webhook-secret'];
  const provided = (typeof headerToken === 'string' && headerToken) || (req.query?.token as string) || '';

  const a = Buffer.from(provided);
  const b = Buffer.from(configuredSecret);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    throw Object.assign(new Error('Webhook authentication failed'), { statusCode: 401 });
  }
}

// Vendor webhook bodies contain both numbers in clear — keep only non-PII fields
export const REDACTED_KEYS = new Set([
  'from', 'to', 'caller', 'callee', 'phone', 'phonenumber', 'mobile',
  'number', 'dialwhomnumber', 'callfrom', 'callto', 'customerphone', 'providerphone',
]);

/** Strip phone fields from a stored webhook payload (PII minimization for raw_payload) */
export function sanitizeRawPayload(payload: any): any {
  if (!payload || typeof payload !== 'object') return null;
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(payload)) {
    if (REDACTED_KEYS.has(k.toLowerCase())) continue;
    out[k] = v;
  }
  return out;
}
