import axios from 'axios';
import http from 'http';
import https from 'https';
import { getInternalServiceKey } from '@bharatclap/shared';
import { EmailOutboxRepository, EmailOutboxRow } from '../repositories/emailOutboxRepository';

/**
 * Producer-side transactional-email outbox for auth-service.
 *
 * This is the fix for the fire-and-forget gap: sendTransactionalEmail used to
 * POST straight to notification-service and swallow any transport error, so a
 * password-change confirmation was silently lost whenever notification-service
 * was down at that instant. Instead we now:
 *   1. durably record the intended send in auth.email_outbox (survives restart),
 *   2. attempt an immediate delivery,
 *   3. on failure let a poller retry with capped exponential backoff + jitter,
 *   4. park unrecoverable rows as 'dead' for operator action.
 *
 * The idempotency key rides through to notification-service, so a retry that
 * arrives after the mail was already recorded is deduplicated downstream too —
 * this mechanism can never cause a double send.
 *
 * Deliberately self-contained (its own axios client) so internalApi can depend
 * on it without an import cycle.
 */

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

const NOTIFICATION_SERVICE_URL =
  process.env.NOTIFICATION_SERVICE_URL || 'http://127.0.0.1:5006';

const keepAliveAgent = new http.Agent({ keepAlive: true, maxSockets: 25 });
const keepAliveHttpsAgent = new https.Agent({ keepAlive: true, maxSockets: 25 });

const client = axios.create({
  timeout: Number(process.env.EMAIL_OUTBOX_TIMEOUT_MS) || 5000,
  httpAgent: keepAliveAgent,
  httpsAgent: keepAliveHttpsAgent,
});

const POLL_MS = Number(process.env.EMAIL_OUTBOX_POLL_MS) || 15000;
const RETRY_BASE_MS = Number(process.env.EMAIL_OUTBOX_RETRY_BASE_MS) || 5000;
const RETRY_CAP_MS = Number(process.env.EMAIL_OUTBOX_RETRY_CAP_MS) || 30 * 60 * 1000;

/** Jittered exponential delay so a notification-service outage does not cause a
 * synchronised retry storm when it recovers (matches shared/pgErrors' approach). */
function nextBackoffMs(attempts: number): number {
  const exp = Math.min(RETRY_BASE_MS * Math.pow(2, attempts), RETRY_CAP_MS);
  return exp + Math.floor(Math.random() * RETRY_BASE_MS);
}

async function deliver(row: EmailOutboxRow): Promise<void> {
  let error: string | null = null;
  try {
    const res = await client.post(
      `${NOTIFICATION_SERVICE_URL}${row.destination}`,
      row.payload,
      { headers: { 'x-internal-service-key': getInternalServiceKey() } },
    );
    // notification-service recorded it (202/200). The downstream delivery row +
    // queue own everything past this point.
    if (res.status >= 200 && res.status < 300) {
      await EmailOutboxRepository.markSent(row.id);
      return;
    }
    error = `unexpected status ${res.status}`;
  } catch (err: any) {
    error = err?.response
      ? `HTTP ${err.response.status}: ${JSON.stringify(err.response.data).slice(0, 200)}`
      : err?.message || 'delivery_failed';
  }

  const attemptsMade = row.attempts + 1;
  const dead = attemptsMade >= row.max_attempts;
  await EmailOutboxRepository.markFailure(
    row.id,
    error || 'delivery_failed',
    new Date(Date.now() + nextBackoffMs(row.attempts)),
    dead,
  );
  if (dead) {
    console.error(
      `[EMAIL-OUTBOX] DEAD id=${row.id} key=${row.idempotency_key} after ${attemptsMade} attempts: ${error}`,
    );
  } else {
    console.warn(
      `[EMAIL-OUTBOX] attempt ${attemptsMade}/${row.max_attempts} failed for ${row.idempotency_key || row.id}: ${error}`,
    );
  }
}

let ticking = false;

/** One drain pass over due rows. Guarded so overlapping ticks never double-run. */
export async function processEmailOutbox(): Promise<void> {
  if (ticking) return;
  ticking = true;
  try {
    const due = await EmailOutboxRepository.listDue();
    for (const row of due) {
      await deliver(row);
    }
  } catch (err: any) {
    console.error('[EMAIL-OUTBOX] poll cycle error:', err?.message);
  } finally {
    ticking = false;
  }
}

/**
 * Public entry point. Durable-first: record the intent, then make a best-effort
 * immediate attempt so the happy path stays fast. Returns the outbox row id.
 */
export async function enqueueTransactionalEmail(
  input: TransactionalEmailRequest,
): Promise<{ outboxId: string; isNew: boolean; status: string }> {
  const { row, isNew } = await EmailOutboxRepository.enqueue({
    idempotencyKey: input.idempotencyKey,
    payload: input as Record<string, any>,
  });

  // Only kick an immediate delivery for a fresh, still-pending row. A duplicate
  // that has already been sent/dead must not be re-dispatched here.
  if (isNew && row.status === 'pending') {
    void deliver(row).catch((err) =>
      console.error('[EMAIL-OUTBOX] immediate dispatch error:', err?.message),
    );
  }

  return { outboxId: row.id, isNew, status: row.status };
}

let _timer: NodeJS.Timeout | null = null;

export function startEmailOutboxPoller(): NodeJS.Timeout | null {
  if (_timer) return _timer;
  // Stagger the first pass a little so it does not race service boot.
  setTimeout(() => {
    void processEmailOutbox();
  }, 3000).unref();
  _timer = setInterval(() => {
    void processEmailOutbox();
  }, POLL_MS);
  _timer.unref();
  console.log(`[EMAIL-OUTBOX] Poller started (every ${POLL_MS}ms).`);
  return _timer;
}

export function stopEmailOutboxPoller(): void {
  if (_timer) {
    clearInterval(_timer);
    _timer = null;
  }
}
