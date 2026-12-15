import { OtpRepository, OtpChallengeRecord } from '../repositories/otpRepository';
import { maskIdentifier, sanitizeProviderText } from '../utils/mask';

/**
 * Read-model + retention for the centralized OTP audit log.
 *
 * This layer is the single choke point between auth.otp_challenges and anything
 * an admin can see. It guarantees the three security invariants:
 *   1. never emit the raw identifier (maskIdentifier) — and the repository query
 *      already excludes otp_hash, so the code/hash cannot leak from either side;
 *   2. never emit a verbatim provider payload (sanitizeProviderText);
 *   3. present a human-readable lifecycle event instead of leaking internals.
 *
 * The retention sweeper bounds how long challenge rows live (OTP_LOG_RETENTION_DAYS).
 */

const ROLE_LABELS: Record<string, string> = {
  customer: 'Customer (Web)',
  user: 'Customer (Web)',
  provider: 'Provider / Partner',
  partner: 'Provider / Partner',
  admin: 'Admin',
};

export interface OtpAuditView {
  eventId: string;
  maskedIdentifier: string;
  audience: string;
  purpose: string;
  lifecycleEvent: string;
  status: string;
  channel: string | null;
  deliveryStatus: string | null;
  providerRef: string | null;
  providerCode: string | null;
  failureReason: string;
  attempts: number;
  deliveryAttempts: number;
  correlationId: string | null;
  createdAt: string;
  deliveredAt: string | null;
  consumedAt: string | null;
  lockedAt: string | null;
  expiresAt: string;
}

/** Collapse the (status, delivery_status, expiry) tuple into one lifecycle label. */
export function buildLifecycleEvent(row: OtpChallengeRecord): string {
  if (row.status === 'locked') return 'Locked (max attempts)';
  if (row.status === 'consumed') return 'Verified';
  // active
  if (row.expires_at && new Date(row.expires_at).getTime() <= Date.now()) return 'Expired';
  switch (row.delivery_status) {
    case 'failed': return 'Delivery failed';
    case 'pending': return 'Pending delivery';
    case 'skipped': return 'Skipped (no provider)';
    case 'accepted': return 'Issued & delivered';
    default: return 'Issued';
  }
}

/** Project a stored row onto the safe admin view. Never copies otp_hash. */
export function toAuditView(row: OtpChallengeRecord): OtpAuditView {
  const iso = (v?: Date | string | null) => (v ? new Date(v).toISOString() : null);
  return {
    eventId: row.id,
    maskedIdentifier: maskIdentifier(row.identifier),
    audience: ROLE_LABELS[(row.role || '').toLowerCase()] || row.role || 'Unknown',
    purpose: row.purpose,
    lifecycleEvent: buildLifecycleEvent(row),
    status: row.status,
    channel: row.delivery_channel ?? null,
    deliveryStatus: row.delivery_status ?? null,
    providerRef: row.delivery_provider_id ?? null,
    providerCode: row.delivery_provider_code ?? null,
    failureReason: row.delivery_status === 'failed' ? sanitizeProviderText(row.delivery_error) : '',
    attempts: Number(row.attempts || 0),
    deliveryAttempts: Number(row.delivery_attempts || 0),
    correlationId: row.correlation_id ?? null,
    createdAt: iso(row.created_at) || '',
    deliveredAt: iso(row.delivered_at),
    consumedAt: iso(row.consumed_at),
    lockedAt: iso(row.locked_at),
    expiresAt: iso(row.expires_at) || '',
  };
}

export interface OtpAuditFilters {
  page: number;
  limit: number;
  audience?: string;
  purpose?: string;
  status?: string;
  channel?: string;
  deliveryStatus?: string;
  from?: string;
  to?: string;
  search?: string;
}

export async function listOtpAudit(
  filters: OtpAuditFilters,
): Promise<{ data: OtpAuditView[]; total: number }> {
  const { rows, total } = await OtpRepository.listForAudit(filters);
  return { data: rows.map(toAuditView), total };
}

// ─── Retention sweeper ──────────────────────────────────────────────────────

const RETENTION_DAYS = Math.max(1, Number(process.env.OTP_LOG_RETENTION_DAYS) || 90);
const SWEEP_MS = Math.max(60_000, Number(process.env.OTP_RETENTION_SWEEP_MS) || 24 * 60 * 60 * 1000);

export function otpRetentionDays(): number {
  return RETENTION_DAYS;
}

export async function purgeExpiredOtpChallenges(): Promise<number> {
  const cutoff = new Date(Date.now() - RETENTION_DAYS * 24 * 60 * 60 * 1000);
  const removed = await OtpRepository.purgeOlderThan(cutoff);
  if (removed > 0) {
    console.log(`[OTP-RETENTION] Purged ${removed} challenge row(s) older than ${RETENTION_DAYS} days.`);
  }
  return removed;
}

/**
 * Scrub the hashes of challenges that can no longer be used.
 *
 * The row survives for the admin OTP audit log (delivery trace, masked
 * identifier), but the hash does not: once a challenge is consumed, locked or
 * expired, its code is worthless, so there is no reason to keep a value that
 * could be recovered offline by anyone who also gets hold of the pepper.
 */
export async function scrubUnusableOtpHashes(): Promise<number> {
  const scrubbed = await OtpRepository.scrubUnusableHashes();
  if (scrubbed > 0) {
    console.log(`[OTP-RETENTION] Scrubbed ${scrubbed} spent challenge hash(es).`);
  }
  return scrubbed;
}

let _timer: NodeJS.Timeout | null = null;

export function startOtpRetentionSweeper(): NodeJS.Timeout | null {
  if (_timer) return _timer;
  const sweep = () => {
    void scrubUnusableOtpHashes().catch((err) =>
      console.error('[OTP-RETENTION] scrub error:', err?.message),
    );
    void purgeExpiredOtpChallenges().catch((err) =>
      console.error('[OTP-RETENTION] sweep error:', err?.message),
    );
  };
  // Run once shortly after boot, then on the configured cadence.
  setTimeout(sweep, 8000).unref();
  _timer = setInterval(sweep, SWEEP_MS);
  _timer.unref();
  console.log(`[OTP-RETENTION] Sweeper started (retention ${RETENTION_DAYS}d, every ${SWEEP_MS}ms).`);
  return _timer;
}

export function stopOtpRetentionSweeper(): void {
  if (_timer) {
    clearInterval(_timer);
    _timer = null;
  }
}
