import { redisConnectionOptions, isQueueReady } from '../config/queue';
import { emailService } from '../services/emailService';
import { EmailRepository } from '../repositories/emailRepository';
import type { EmailJobData } from '../config/emailQueue';

/**
 * Consumes the 'emails' queue produced by config/emailQueue.ts.
 *
 * For each job it delegates to the central emailService (Nodemailer + Resend)
 * and writes the real outcome back to notification.email_deliveries:
 *   accepted  — provider took the mail (message id stored)
 *   skipped   — no provider configured (local mock; never a false send)
 *   failed    — every attempt errored; the job then rests in the failed set (DLQ)
 *
 * Retries are capped by the producer's `attempts`; the producer also sets the
 * backoff, so a provider outage does not turn into a synchronised retry storm
 * (every worker hammering at the same 2s/4s/8s tick).
 */

const processEmailJob = async (job: any): Promise<void> => {
  const d = job.data as EmailJobData;
  const attempts = Number(job.opts?.attempts) || 1;
  const isLastAttempt = job.attemptsMade + 1 >= attempts;

  const result = await emailService.sendEmail({
    to: d.to,
    subject: d.subject,
    html: d.html,
    text: d.text,
    from: d.from,
    replyTo: d.replyTo,
  });

  if (result.mock) {
    await EmailRepository.markSkipped(d.deliveryId, 'email provider not configured (mock)');
    console.log(`[EMAIL-WORKER] MOCK job ${job.id} -> ${d.to}`);
    return;
  }

  if (result.success) {
    await EmailRepository.markAccepted(d.deliveryId, result.messageId ?? null);
    return;
  }

  // Failure: record the attempt, then either let BullMQ retry or finalise it.
  //
  // The delay before the next attempt is decided by the producer's `backoff`
  // option (exponential with jitter). BullMQ reads it from the job options
  // when the job fails — a `job.backoff` property set here is ignored, so
  // there is nothing for the worker to compute.
  const reason = result.failureReason || 'send_failed';
  await EmailRepository.recordAttemptFailure(d.deliveryId, reason);
  if (isLastAttempt) {
    await EmailRepository.markFailed(d.deliveryId, reason);
    console.error(
      `[EMAIL-WORKER] FINAL FAILURE job ${job.id} delivery ${d.deliveryId} -> ${reason}`,
    );
  }
  // Throwing keeps the job retryable; on the last attempt it moves to the DLQ.
  throw new Error(reason);
};

let _worker: any = null;

const initEmailWorker = async () => {
  await new Promise((r) => setTimeout(r, 2000));
  if (!isQueueReady()) {
    console.log('[EMAIL-WORKER] Redis unavailable — email worker not started (queue in fallback mode).');
    return;
  }
  try {
    const { Worker } = await import('bullmq');
    _worker = new Worker('emails', processEmailJob, {
      connection: redisConnectionOptions,
    });

    _worker.on('completed', (job: any) => console.log(`[EMAIL-WORKER] job ${job.id} accepted`));
    _worker.on('failed', (job: any, err: Error) =>
      console.error(`[EMAIL-WORKER] job ${job?.id} attempt failed: ${err.message}`),
    );

    console.log('[EMAIL-WORKER] Email worker started.');
  } catch (err: any) {
    console.warn(`[EMAIL-WORKER] Could not start email worker: ${err.message}`);
  }
};

initEmailWorker().catch(() => {});

export const getEmailWorker = () => _worker;
