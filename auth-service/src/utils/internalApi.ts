import axios from 'axios';
import http from 'http';
import https from 'https';
import { enqueueTransactionalEmail } from '../services/emailOutboxService';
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
installCircuitBreaker(internalClient, { serviceName: 'auth-service' });

const NOTIFICATION_SERVICE_URL = process.env.NOTIFICATION_SERVICE_URL || 'http://127.0.0.1:5006';

const internalHeaders = () => {
  return { 'x-internal-service-key': getInternalServiceKey() };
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
  } catch (error: any) {
    console.error('[INTERNAL API] sendNotification failed:', error.message);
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
  } catch (error: any) {
    console.error('[INTERNAL API] sendProviderNotification failed:', error.message);
  }
};

export interface TransactionalEmailRequest {
  to: string;
  subject: string;
  templateKey?: string;
  templateData?: Record<string, any>;
  html?: string;
  text?: string;
  replyTo?: string;
  /** Business key so a retried/duplicated event collapses into one send. */
  idempotencyKey?: string;
  metadata?: Record<string, any>;
}

/**
 * Durable transactional-email enqueue. The intended send is first written to
 * the auth.email_outbox and delivered to notification-service with retries, so a
 * notification-service outage no longer silently loses the email. Fire-and-forget
 * from the caller's perspective — it never blocks or fails the business response.
 *
 * If the outbox write itself throws (e.g. migration 085 not yet applied), we
 * degrade to the previous best-effort direct POST rather than send nothing.
 */
export const sendTransactionalEmail = async (payload: TransactionalEmailRequest): Promise<void> => {
  try {
    await enqueueTransactionalEmail(payload);
  } catch (error: any) {
    console.error('[INTERNAL API] email outbox enqueue failed, falling back to direct POST:', error.message);
    try {
      await internalClient.post(`${NOTIFICATION_SERVICE_URL}/api/notifications/email`, payload, {
        headers: internalHeaders()
      });
    } catch (fallbackErr: any) {
      console.error('[INTERNAL API] sendTransactionalEmail fallback failed:', fallbackErr.message);
    }
  }
};
