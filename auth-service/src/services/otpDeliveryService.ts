import { Msg91OtpResult } from '../utils/msg91';
import { OtpRepository } from '../repositories/otpRepository';

/**
 * OTP delivery accounting.
 *
 * The problem this solves: the old flow persisted an OTP challenge, answered the
 * HTTP request with "OTP sent successfully", and then threw the provider's reply
 * away in a `void … .catch(console.error)`. MSG91's own `{"type":"success",
 * "request_id":…}` only means *accepted for processing* — the send happens later
 * — so a rejected request (418 IP not whitelisted, 203 sender/DLT, 400 archived
 * template) and a delivered SMS were indistinguishable, in the product and in the
 * database. Nothing was observable after the console scrolled past.
 *
 * Every OTP dispatch now goes through here, and the outcome is written back to
 * `auth.otp_challenges`: status, channel, MSG91 `request_id` (the handle for their
 * delivery report and any support ticket), their error code, attempts, timestamp.
 *
 * The caller still does not block on the whole delivery: `dispatchOtpDelivery`
 * observes the send for a bounded window and, if the provider is still thinking,
 * returns `'pending'` while the attempt continues in the background and records
 * its real outcome when it lands. A slow SMS gateway costs the user at most
 * OTP_DELIVERY_OBSERVE_MS, and never costs them the truth.
 */

export type OtpDeliveryStatus = 'pending' | 'accepted' | 'failed' | 'skipped';

export interface OtpDeliveryTask {
  /** id of the already-persisted auth.otp_challenges row this delivery belongs to */
  challengeId: string;
  /** where it is going; masked in logs, never stored (the challenge already holds it) */
  identifier: string;
  channel: 'sms' | 'email';
  /** the primary provider call. Must resolve, never reject. */
  send: () => Promise<Msg91OtpResult>;
  /** optional provider-independent path, tried only when `send` never succeeded */
  fallback?: () => Promise<void>;
}

/** A single retry. Two were never needed in measurement; more would just stack latency. */
const MAX_ATTEMPTS = 2;
const RETRY_DELAY_MS = Number(process.env.OTP_DELIVERY_RETRY_MS) || 1200;
const OBSERVE_MS = Number(process.env.OTP_DELIVERY_OBSERVE_MS) || 3000;

/**
 * A deliberately ref'd timer: the pause between attempts is part of real work we
 * intend to finish, so it must be able to keep the process alive. Only the
 * observation window below is unref'd, because that one exists purely to stop
 * waiting and must never hold the process open itself.
 */
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Log-safe identifier: enough to correlate a complaint, never the full number. */
function maskIdentifier(identifier: string): string {
  if (identifier.includes('@')) {
    const [local, domain] = identifier.split('@');
    return `${local.slice(0, 2)}***@${domain}`;
  }
  const digits = identifier.replace(/\D/g, '');
  return digits.length >= 4 ? `******${digits.slice(-4)}` : '***';
}

function describe(outcome: Msg91OtpResult | undefined): string {
  const parts: string[] = [];
  if (outcome?.requestId) parts.push(`request_id=${outcome.requestId}`);
  if (outcome?.providerCode) parts.push(`code=${outcome.providerCode}`);
  if (!outcome?.success && outcome?.error) parts.push(`error="${String(outcome.error).slice(0, 160)}"`);
  return parts.length ? ` ${parts.join(' ')}` : '';
}

async function runTask(task: OtpDeliveryTask): Promise<OtpDeliveryStatus> {
  const started = Date.now();
  let attempts = 0;
  let outcome: Msg91OtpResult | undefined;

  try {
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      attempts = attempt;
      try {
        outcome = await task.send();
      } catch (sendError: any) {
        // A send wrapper that rejects instead of reporting an outcome is a bug,
        // but it must still be written down: letting it escape here would leave
        // the challenge row at 'pending' forever with no reason anywhere, which
        // is the exact silence this service exists to remove.
        outcome = {
          success: false,
          error: sendError?.message || String(sendError),
          retryable: true,
          transport: 'msg91',
        };
      }
      if (outcome.success) break;
      // Configuration rejections are deterministic: a second POST to the same
      // misconfigured account cannot deliver, it only delays the answer.
      if (!outcome.retryable || outcome.transport === 'mock' || attempt === MAX_ATTEMPTS) break;
      console.warn(
        `[OTP DELIVERY] ${task.channel} attempt ${attempt} failed for ${maskIdentifier(task.identifier)} ` +
        `(${outcome.providerCode || outcome.error}); retrying in ${RETRY_DELAY_MS}ms`
      );
      await delay(RETRY_DELAY_MS);
    }

    if (!outcome?.success && task.fallback) {
      try {
        await task.fallback();
        attempts += 1;
        outcome = { success: true, retryable: false, transport: 'smtp' };
      } catch (fallbackError: any) {
        outcome = {
          success: false,
          error: fallbackError?.message || String(fallbackError),
          retryable: false,
          transport: 'smtp',
        };
      }
    }

    const status: OtpDeliveryStatus = outcome?.success
      ? 'accepted'
      : outcome?.transport === 'mock'
        ? 'skipped'
        : 'failed';

    // Recording is a separate concern from the verdict: if the write fails, the
    // OTP still went out (or didn't), and the user must be told the truth about
    // the provider, not about our database. An unwritable row is an alarm, not a
    // delivery failure.
    let recorded = false;
    try {
      recorded = await OtpRepository.recordDelivery({
        id: task.challengeId,
        channel: task.channel,
        status,
        providerRequestId: outcome?.requestId ?? null,
        providerCode: outcome?.providerCode ?? null,
        error: status === 'accepted' ? null : (outcome?.error ?? 'delivery failed'),
        attempts,
      });
    } catch (recordError: any) {
      console.error(
        `[OTP DELIVERY] outcome NOT persisted for challenge ${task.challengeId} ` +
        `(real status was ${status}): ${recordError?.message || recordError}`
      );
    }

    if (!recorded) {
      console.error(
        `[OTP DELIVERY] no challenge row accepted the outcome: id=${task.challengeId} ` +
        `(status=${status}, ${task.channel} -> ${maskIdentifier(task.identifier)})`
      );
    }

    const line = `[OTP DELIVERY] ${status.toUpperCase()} ${task.channel} -> ${maskIdentifier(task.identifier)} ` +
      `attempts=${attempts} ${Date.now() - started}ms${describe(outcome)}`;
    if (status === 'failed') {
      // This is the line that used to be invisible. It is the whole diagnosis.
      console.error(line);
    } else {
      console.log(line);
    }

    return status;
  } catch (unexpectedError: any) {
    // Delivery accounting must never become the reason an OTP request fails.
    // Reaching here means something above its own guard threw, so the row is
    // left as it is and the alarm is raised at whoever reads the logs.
    console.error(
      `[OTP DELIVERY] bookkeeping error for ${maskIdentifier(task.identifier)}: ` +
      `${unexpectedError?.message || unexpectedError}`
    );
    return 'failed';
  }
}

/**
 * Dispatch an OTP and settle its delivery, without ever rejecting.
 *
 * Resolves with the real status if the provider answers within OBSERVE_MS,
 * otherwise with 'pending' while the delivery continues and records itself.
 */
export function dispatchOtpDelivery(task: OtpDeliveryTask): Promise<OtpDeliveryStatus> {
  const work = runTask(task);

  return Promise.race([
    work,
    new Promise<OtpDeliveryStatus>((resolve) => {
      setTimeout(() => resolve('pending'), OBSERVE_MS).unref();
    }),
  ]);
}
