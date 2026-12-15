import { AccountDeletionRepository } from '../repositories/accountDeletionRepository';
import { UserRepository } from '../repositories/userRepository';
import axios from 'axios';
import { getInternalServiceKey, DEFAULT_ACCOUNT_SUBJECT_TYPE, type AccountSubjectType } from '@bharatclap/shared';

const MAX_ATTEMPTS = 5;
const OBLIGATION_TIMEOUT_MS = 5000;

export class ObligationCheckError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ObligationCheckError';
  }
}

export const processDeletionOutboxBatch = async (): Promise<number> => {
  const pendingOutboxEvents = await AccountDeletionRepository.findPendingOutbox(10);

  if (!pendingOutboxEvents || pendingOutboxEvents.length === 0) {
    return 0;
  }

  let processedCount = 0;

  for (const outboxItem of pendingOutboxEvents) {
    const attempts = outboxItem.attempts + 1;

    try {
      // 1. Double Obligation Validation
      const accountType = (outboxItem.payload?.account_type as AccountSubjectType) || DEFAULT_ACCOUNT_SUBJECT_TYPE;
      const obligations = await checkUserObligations(String(outboxItem.user_id), accountType);

      if (obligations.length > 0) {
        // An obligation is a retryable hold, not successful publication. Keep
        // the request pending until the authoritative services report clear.
        await AccountDeletionRepository.updateOutboxStatus(
          outboxItem.id,
          attempts >= MAX_ATTEMPTS ? 'DLQ' : 'PENDING',
          attempts
        );
        continue;
      }

      // 2. Anonymize user in auth.users
      const targetUser = await UserRepository.findById(outboxItem.user_id);
      if (targetUser) {
        await UserRepository.update(targetUser.id, {
          name: `DELETED_USER_${targetUser.id.slice(-6)}`,
          email: null,
          phone: null,
          profile_image: '',
          deleted_at: new Date(),
          is_anonymized: true,
          status: 'blocked',
          token_version: (targetUser.token_version || 0) + 100,
        });
      }

      // 3. Mark the request and outbox item completed. The outbox write is last
      // so a crash before it leaves a retryable event rather than a false success.
      if (outboxItem.payload?.request_id) {
        await AccountDeletionRepository.updateStatus(
          String(outboxItem.payload.request_id),
          'completed',
          new Date()
        );
      }
      await AccountDeletionRepository.updateOutboxStatus(outboxItem.id, 'PUBLISHED', attempts);
      processedCount++;
    } catch (err: any) {
      console.error(`[DELETION WORKER ERROR] Outbox item ${outboxItem.id} attempt ${attempts} failed:`, err?.message || err);

      if (attempts >= MAX_ATTEMPTS) {
        await AccountDeletionRepository.updateOutboxStatus(outboxItem.id, 'DLQ', attempts);
      } else {
        await AccountDeletionRepository.updateOutboxStatus(outboxItem.id, 'PENDING', attempts);
      }
    }
  }

  return processedCount;
};

// Helper: Microservice Obligation Pre-check. Deletion is destructive, so an
// unavailable or malformed dependency must never be interpreted as zero debt.
export const checkUserObligations = async (userId: string, accountType: AccountSubjectType): Promise<string[]> => {
  const obligations: string[] = [];
  const BOOKING_URL = process.env.BOOKING_SERVICE_URL || 'http://127.0.0.1:5004';
  const PAYMENT_URL = process.env.PAYMENT_SERVICE_URL || 'http://127.0.0.1:5005';
  let serviceKey: string;
  try {
    serviceKey = getInternalServiceKey();
  } catch {
    throw new ObligationCheckError('Internal service authentication is not configured');
  }
  const headers = { 'x-internal-service-key': serviceKey };

  try {
    if (accountType === 'CUSTOMER') {
      const bookingRes = await axios.get(`${BOOKING_URL}/api/bookings/internal/active-count`, {
        headers,
        params: { userId },
        timeout: OBLIGATION_TIMEOUT_MS,
      });
      const count = Number(bookingRes.data?.count);
      if (!Number.isInteger(count) || count < 0) {
        throw new ObligationCheckError('Booking service returned an invalid active count');
      }
      if (count > 0) {
        obligations.push('You have active or pending service bookings. Please complete or cancel them before deleting your account.');
      }
    } else if (accountType === 'PROVIDER') {
      const [jobRes, codRes] = await Promise.all([
        axios.get(`${BOOKING_URL}/api/bookings/internal/provider-active-count`, {
          headers,
          params: { providerId: userId },
          timeout: OBLIGATION_TIMEOUT_MS,
        }),
        axios.get(`${PAYMENT_URL}/api/payments/internal/provider-cod-pending`, {
          headers,
          params: { providerId: userId },
          timeout: OBLIGATION_TIMEOUT_MS,
        }),
      ]);
      const activeJobs = Number(jobRes.data?.count);
      const pendingCod = Number(codRes.data?.pendingAmount);
      if (!Number.isInteger(activeJobs) || activeJobs < 0) {
        throw new ObligationCheckError('Booking service returned an invalid provider job count');
      }
      if (!Number.isFinite(pendingCod) || pendingCod < 0) {
        throw new ObligationCheckError('Payment service returned an invalid COD balance');
      }
      if (activeJobs > 0) {
        obligations.push('You have assigned or in-progress provider jobs. Please complete or reassign them first.');
      }
      if (pendingCod > 0) {
        obligations.push('You have un-remitted Cash on Delivery (COD) collections. Please submit pending remittances first.');
      }
    }
  } catch (err: any) {
    if (err instanceof ObligationCheckError) throw err;
    throw new ObligationCheckError(`Obligation verification failed: ${err?.message || 'service unavailable'}`);
  }

  return obligations;
};
