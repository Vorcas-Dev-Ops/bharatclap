import { redisConnectionOptions, isQueueReady } from '../config/queue';
import { enqueueEmail } from '../config/emailQueue';
import { emailTemplates } from '../utils/emailLayout';

const PLATFORM_NAME = process.env.PLATFORM_NAME || 'BharatClap';

// ─── Job handler ────────────────────────────────────────────────────────────────
const processJob = async (job: any): Promise<void> => {
  const { type, recipient, title, body, metadata = {} } = job.data;

  console.log(`[WORKER] Processing job ${job.id} | type=${type} | recipient=${recipient}`);

  switch (type) {
    // ── Provider welcome onboarding email ──────────────────────────────────────
    case 'provider_welcome': {
      const providerName = metadata.providerName || 'Provider';
      const t = emailTemplates.providerWelcome(providerName);
      // Routed through the central email queue so the send is retried, deduped
      // and recorded in notification.email_deliveries (not fired inline here).
      await enqueueEmail({
        to: recipient,
        subject: `Welcome to ${PLATFORM_NAME} — Your Registration is Confirmed!`,
        html: t.html,
        text: t.text,
        templateKey: 'providerWelcome',
        idempotencyKey: `provider_welcome:${recipient}:${job.id || ''}`,
        metadata: { providerName },
      });
      break;
    }

    // ── Generic email ──────────────────────────────────────────────────────────
    case 'email': {
      if (!recipient) {
        console.warn(`[WORKER] Job ${job.id}: email type but no recipient provided.`);
        break;
      }
      const bodyHtml = body || `<p>${title || 'Notification from ' + PLATFORM_NAME}</p>`;
      await enqueueEmail({
        to: recipient,
        subject: title || `${PLATFORM_NAME} Notification`,
        html: bodyHtml,
        idempotencyKey: `email:${recipient}:${job.id || ''}`,
      });
      break;
    }

    // ── SMS (stub — integrate Twilio/Fast2SMS in production) ───────────────────
    case 'sms': {
      console.log(`[WORKER][MOCK SMS] Would send SMS to ${recipient}: ${body}`);
      break;
    }

    // ── Push notification via FCM ─────────────────────────────────────────────
    case 'push':
    case 'fcm': {
      const { fcmService } = await import('../services/fcmService');
      const token = metadata.fcmToken || recipient;
      await fcmService.sendPushNotification({
        token,
        title: title || `${PLATFORM_NAME} Notification`,
        body: body || '',
        data: metadata,
      });
      break;
    }

    default:
      console.log(`[WORKER] Unknown notification type "${type}" for job ${job.id}. Skipping.`);
  }
};

// ─── Worker initialisation ──────────────────────────────────────────────────────
let _worker: any = null;

const initWorker = async () => {
  // Wait briefly for the queue init to settle
  await new Promise(r => setTimeout(r, 2000));

  if (!isQueueReady()) {
    console.log('[WORKER] Redis unavailable — notification worker not started (queue in fallback mode).');
    return;
  }

  try {
    const { Worker } = await import('bullmq');

    _worker = new Worker('notifications', processJob, {
      connection: redisConnectionOptions,
    });

    _worker.on('completed', (job: any) => {
      console.log(`[WORKER] Job ${job.id} completed successfully`);
    });

    _worker.on('failed', (job: any, err: Error) => {
      console.error(`[WORKER] Job ${job?.id} failed:`, err.message);
    });

    console.log('[WORKER] Notification worker started successfully.');
  } catch (err: any) {
    console.warn(`[WORKER] Could not start notification worker: ${err.message}`);
  }
};

initWorker().catch(() => {});

export const getWorker = () => _worker;
