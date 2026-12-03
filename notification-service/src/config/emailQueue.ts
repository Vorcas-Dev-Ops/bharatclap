import { redisConnectionOptions, isQueueReady } from './queue';
import { EmailRepository } from '../repositories/emailRepository';

/**
 * Central transactional-email producer.
 *
 * Single entry point every service (and business event) should use to send
 * email. It:
 *   1. writes a durable 'queued' delivery row keyed by an idempotency key,
 *   2. suppresses duplicates (same key ⇒ one email, one job),
 *   3. hands the actual send to a BullMQ worker with capped exponential retries,
 *   4. degrades honestly: no Redis ⇒ the row is marked 'skipped', never a lie.
 *
 * The worker that consumes this queue lives in workers/emailWorker.ts.
 */

export const EMAIL_QUEUE_NAME = 'emails';

export interface EmailJobData {
  deliveryId: string;
  to: string;
  subject: string;
  html: string;
  text?: string;
  from?: string;
  replyTo?: string;
}

export interface EnqueueEmailInput {
  to: string;
  subject: string;
  html: string;
  text?: string;
  from?: string;
  replyTo?: string;
  /** Business key (event id, booking id + type, etc.). Same key ⇒ no second send. */
  idempotencyKey?: string | null;
  templateKey?: string | null;
  metadata?: Record<string, any>;
}

export interface EnqueueEmailResult {
  deliveryId: string;
  /** true when an identical key already existed and no new send was made. */
  duplicate: boolean;
  /** true when a job was actually enqueued (false on the Redis-unavailable path). */
  dispatched: boolean;
}

let _queue: any = null;

async function getQueue(): Promise<any | null> {
  if (_queue) return _queue;
  if (!isQueueReady()) return null;
  try {
    const { Queue } = await import('bullmq');
    _queue = new Queue(EMAIL_QUEUE_NAME, { connection: redisConnectionOptions });
    _queue.on('error', (err: Error) => console.warn('[EMAIL-QUEUE] Redis error:', err.message));
    return _queue;
  } catch (err: any) {
    console.warn(`[EMAIL-QUEUE] Could not create queue: ${err.message}`);
    _queue = null;
    return null;
  }
}

export async function enqueueEmail(input: EnqueueEmailInput): Promise<EnqueueEmailResult> {
  const { id: deliveryId, isNew } = await EmailRepository.recordQueued({
    idempotencyKey: input.idempotencyKey ?? null,
    to: input.to,
    from: input.from ?? null,
    subject: input.subject,
    templateKey: input.templateKey ?? null,
    metadata: input.metadata,
  });

  // Duplicate: the first caller already queued this logical email. Do nothing.
  if (!isNew) {
    return { deliveryId, duplicate: true, dispatched: false };
  }

  const queue = await getQueue();
  if (!queue) {
    // Redis unavailable — record the truth instead of dropping it silently or
    // claiming a send. The row stays visible for a re-drive once Redis returns.
    await EmailRepository.markSkipped(deliveryId, 'email queue unavailable (Redis down)');
    console.warn(`[EMAIL-QUEUE] Redis unavailable — email ${deliveryId} skipped (not sent).`);
    return { deliveryId, duplicate: false, dispatched: false };
  }

  const attempts = Number(process.env.EMAIL_MAX_ATTEMPTS) || 3;

  await queue.add(
    'send',
    {
      deliveryId,
      to: input.to,
      subject: input.subject,
      html: input.html,
      text: input.text,
      from: input.from,
      replyTo: input.replyTo,
    } as EmailJobData,
    {
      // deliveryId as jobId gives a second layer of dedup inside the queue.
      jobId: deliveryId,
      attempts,
      // Exponential backoff with BullMQ's native jitter. The jitter matters:
      // without it every email that failed during a provider outage retries on
      // the same tick, so the provider is hit by the whole herd at the exact
      // moment it recovers. (`type: 'custom'` would need a strategy
      // registered on the queue, and BullMQ ignores a `job.backoff` property
      // set inside the worker — this option is the one that actually applies.)
      backoff: {
        type: 'exponential',
        delay: Number(process.env.EMAIL_RETRY_BASE_MS) || 2000,
        jitter: Number(process.env.EMAIL_RETRY_JITTER) || 0.5,
      },
      removeOnComplete: 1000,
      // Failed jobs stay in the queue's "failed" set — the dead-letter record.
      removeOnFail: false,
    },
  );

  return { deliveryId, duplicate: false, dispatched: true };
}

export const getEmailQueue = () => _queue;
