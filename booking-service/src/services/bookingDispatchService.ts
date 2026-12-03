import axios from 'axios';
import { getAddressesBatch } from '../utils/internalApi';
import {
  config,
  getInternalServiceKey,
  withTransaction,
  resolveAddressCoordinates,
  DISPATCH_ADDRESS_COORDS_INVALID,
} from '@bharatclap/shared';
import { getDb } from '../config/db';
import { mapBookingRow } from '../repositories/bookingRepository';
import { lockProviderAdvisory } from '../utils/providerLock';

const PROVIDER_SERVICE_URL = process.env.PROVIDER_SERVICE_URL || 'http://127.0.0.1:5003';

const internalHeaders = () => {
  return { 'x-internal-service-key': getInternalServiceKey() };
};

const redisOptions = {
  // config.redis.host / .port fall back to REDIS_URL, so the queue reaches the
  // same Redis as the rest of the service even when only REDIS_URL is set
  // (docker-compose sets no REDIS_HOST).
  host: config.redis.host,
  port: config.redis.port,
  maxRetriesPerRequest: null,
};

const DISPATCH_RETRY_BASE_MS = Number(process.env.DISPATCH_RETRY_BASE_MS) || 2000;

/**
 * Percentage of the backoff window that is randomised.
 *
 * BullMQ's built-in exponential backoff has no jitter unless this is set, so
 * every booking that failed during a provider outage retries on the same tick
 * — the exact moment the provider comes back is the moment it is hit by the
 * whole herd. 0.5 keeps a floor under the delay and spreads the herd across
 * the upper half of the window.
 */
const DISPATCH_RETRY_JITTER = Number(process.env.DISPATCH_RETRY_JITTER) || 0.5;

// ─── Core dispatch logic (no Redis dependency) ────────────────────────────────

/**
 * Write a dispatch result back onto the booking under the SAME provider-scope
 * advisory lock the extend quote/approve paths take, so a concurrent
 * extension cannot slip a booking into this provider's slot between overlap
 * check and write. Booking row lock + provider lock are taken in one txn; a
 * booking that went non-dispatchable meanwhile is skipped. Returns true when
 * the assignment was written.
 */
export const applyDispatchWriteBack = async (input: {
  bookingRef: string;
  providerUserId: string;
}): Promise<boolean> => {
  const db = getDb();
  return withTransaction(db, async (client) => {
    const bRes = await client.query(
      `SELECT id, status FROM booking.bookings
       WHERE id = public.try_uuid($1) OR legacy_mongo_id = $1 OR booking_id = $1
       FOR UPDATE`,
      [String(input.bookingRef)]
    );
    const row = bRes.rows[0];
    if (!row || !['provider_searching', 'pending', 'unassigned_timeout'].includes(row.status)) {
      console.log(`[DISPATCH BATCH] ⛔ Booking ${input.bookingRef} no longer dispatchable (${row?.status}); skipping.`);
      return false;
    }
    await lockProviderAdvisory(client, String(input.providerUserId));
    await client.query(
      `UPDATE booking.bookings
       SET provider_id = (SELECT id FROM auth.users WHERE id = public.try_uuid($1) OR legacy_mongo_id = $1 LIMIT 1),
           version = version + 1,
           updated_at = NOW()
       WHERE id = $2`,
      [String(input.providerUserId), row.id]
    );
    return true;
  });
};

/**
 * Put the bookings back into `pending` after a dispatch was refused because the
 * customer location could not be resolved.
 *
 * The booking stays re-dispatchable: as soon as the address is corrected the
 * next dispatch cycle picks it up again. The activity row records the reason
 * so the admin panel can review it.
 */
const markBookingsAddressInvalid = async (
  bookingIds: string[],
  details: Record<string, unknown>
): Promise<void> => {
  if (!bookingIds || bookingIds.length === 0) return;
  const db = getDb();

  await db.query(
    `UPDATE booking.bookings
        SET status = 'pending',
            provider_search_expires_at = NULL,
            version = version + 1,
            updated_at = NOW()
      WHERE id::text = ANY($1::text[])`,
    [bookingIds]
  );

  for (const bookingId of bookingIds) {
    await db.query(
      `INSERT INTO booking.booking_activities (booking_id, action, actor, details)
       VALUES (
         (SELECT id FROM booking.bookings WHERE id::text = $1 LIMIT 1),
         'dispatch_address_invalid', 'system', $2
       )`,
      [bookingId, JSON.stringify(details)]
    );
  }
};

/**
 * Dispatch a batch of bookings.
 *
 * The batch is GROUPED BY ADDRESS first. A batch can span several addresses,
 * and dispatching the whole batch against the FIRST address would offer every
 * booking to the partners around the wrong point.
 *
 * The customer coordinates are resolved by the shared resolver. An address
 * that carries no usable coordinates is NEVER replaced by a hard-coded point:
 * those bookings go back to `pending` (re-dispatchable once the address is
 * corrected) and an activity row records the reason.
 */
const processDispatchBatch = async (bookingIds: string[]) => {
  if (!bookingIds || bookingIds.length === 0) return;

  const db = getDb();
  const idStrings = bookingIds.map(String);
  const bRes = await db.query(
    `SELECT * FROM booking.bookings WHERE id::text = ANY($1::text[]) OR legacy_mongo_id = ANY($1::text[]) OR booking_id = ANY($1::text[])`,
    [idStrings]
  );

  const bookings = bRes.rows.map(mapBookingRow);
  if (bookings.length === 0) return;

  const graceMinutes = Number(process.env.BOOKING_START_GRACE_MINUTES) || 60;
  const cutoff = new Date(Date.now() - graceMinutes * 60 * 1000);

  const validBookings = bookings.filter(b => {
    if (b.scheduled_at && new Date(b.scheduled_at) < cutoff) {
      console.log(`[DISPATCH BATCH] ⛔ Booking ${b.id} is past grace period (scheduled: ${b.scheduled_at}). Skipping dispatch.`);
      return false;
    }
    return true;
  });

  if (validBookings.length === 0) return;

  const expiresAt = new Date(Date.now() + (Number(process.env.DISPATCH_TIMEOUT_MINUTES) || 30) * 60 * 1000);

  // ── 1. Group the batch by address ────────────────────────────────────────
  const groups = new Map<string, any[]>();
  for (const b of validBookings) {
    const key = String(b.address_id ?? '');
    const group = groups.get(key);
    if (group) group.push(b);
    else groups.set(key, [b]);
  }

  // ── 2. Resolve every address of the batch ────────────────────────────────
  const addressIds = [...groups.keys()].filter((id) => id.length > 0);
  const fetchedAddresses = addressIds.length > 0 ? await getAddressesBatch(addressIds) : [];
  const addressById = new Map<string, any>();
  for (const a of fetchedAddresses || []) {
    addressById.set(String(a?._id ?? ''), a);
  }

  // ── 3. Split the groups into dispatchable and unresolvable ───────────────
  const dispatchableGroups: Array<{ address: any; bookings: any[] }> = [];

  for (const [addressId, groupBookings] of groups) {
    const address = addressById.get(addressId) ?? null;
    const resolved = resolveAddressCoordinates(address);

    if (!resolved.ok) {
      console.warn(
        `[DISPATCH BATCH] ⛔ Booking(s) ${groupBookings.map((b) => b.id).join(', ')} have no usable customer coordinates (${resolved.code}). Returning them to 'pending'.`
      );
      await markBookingsAddressInvalid(groupBookings.map((b) => String(b.id)), {
        error: DISPATCH_ADDRESS_COORDS_INVALID,
        reason: resolved.code,
        message: resolved.message,
        address_id: addressId || null,
      });
      continue;
    }

    dispatchableGroups.push({ address, bookings: groupBookings });
  }

  if (dispatchableGroups.length === 0) return;

  // ── 4. Mark the dispatchable bookings as searching ───────────────────────
  const dispatchableIds = dispatchableGroups.flatMap(g => g.bookings.map(b => String(b.id)));
  await db.query(
    `UPDATE booking.bookings
     SET status = 'provider_searching',
         provider_search_expires_at = $1,
         version = version + 1,
         updated_at = NOW()
     WHERE id::text = ANY($2::text[])`,
    [expiresAt, dispatchableIds]
  );

  // ── 5. Dispatch one group per address ────────────────────────────────────
  for (const group of dispatchableGroups) {
    try {
      const response = await axios.post(`${PROVIDER_SERVICE_URL}/api/providers/internal/dispatch-batch`, {
        bookings: group.bookings,
        address: group.address
      }, {
        headers: internalHeaders()
      });

      if (response.data && response.data.results) {
        for (const res of response.data.results) {
          if (res.provider_id) {
            await applyDispatchWriteBack({ bookingRef: String(res.booking_id), providerUserId: String(res.provider_id) });
            console.log(`[DISPATCH BATCH] ✅ Provider ${res.provider_id} assigned to booking ${res.booking_id}`);
          } else {
            console.log(`[DISPATCH BATCH] ❌ No provider found for booking ${res.booking_id}`);
          }
        }
      }
    } catch (err: any) {
      const status = err?.response?.status;
      if (status === 422) {
        // The provider service refused to dispatch because the customer
        // location is unusable. The bookings go back to 'pending'.
        console.warn(
          `[DISPATCH BATCH] ⛔ Dispatch refused (422) for booking(s) ${group.bookings.map((b) => b.id).join(', ')}: ${err?.response?.data?.message || err.message}`
        );
        await markBookingsAddressInvalid(group.bookings.map((b) => String(b.id)), {
          error: err?.response?.data?.error || DISPATCH_ADDRESS_COORDS_INVALID,
          reason: err?.response?.data?.code || 'DISPATCH_ADDRESS_COORDS_INVALID',
          message: err?.response?.data?.message || err.message,
          address_id: group.address?._id ? String(group.address._id) : null,
        });
        continue;
      }
      throw err;
    }
  }
};

// ─── BullMQ setup with graceful fallback ──────────────────────────────────────

let queueReady = false;
let dispatchQueue: any = null;
let dispatchWorker: any = null;

const initBullMQ = async () => {
  try {
    const { Queue, Worker } = await import('bullmq');
    const { default: IORedis } = await import('ioredis');

    const testClient = new IORedis({ ...redisOptions, lazyConnect: true });
    await testClient.connect();
    const info = await testClient.info('server');
    await testClient.quit();

    const match = info.match(/redis_version:(\S+)/);
    if (match) {
      const [major] = match[1].split('.').map(Number);
      if (major < 5) {
        console.warn(`[DISPATCH] ⚠️  Redis ${match[1]} detected — BullMQ requires Redis ≥ 5. Falling back to direct async dispatch.`);
        return;
      }
    }

    dispatchQueue = new Queue('booking-dispatch-queue', { connection: redisOptions });

    dispatchWorker = new Worker(
      'booking-dispatch-queue',
      async (job: any) => {
        if (job.name === 'dispatchBatch') {
          await processDispatchBatch(job.data.bookingIds);
        }
      },
      { connection: redisOptions }
    );

    dispatchWorker.on('failed', (job: any, err: Error) => {
      console.error(`[DISPATCH WORKER] Job ${job?.id} failed:`, err.message);
    });

    queueReady = true;
    console.log('[DISPATCH] ✅ BullMQ queue initialised successfully.');
  } catch (err: any) {
    console.warn(`[DISPATCH] ⚠️  Could not connect to Redis (${err.message}). Falling back to direct async dispatch.`);
  }
};

initBullMQ().catch(() => {});

export const closeQueue = async (): Promise<void> => {
  if (dispatchQueue) {
    await dispatchQueue.close();
    console.log('[DISPATCH] Queue closed.');
  }
  if (dispatchWorker) {
    await dispatchWorker.close();
    console.log('[DISPATCH] Worker closed.');
  }
};

// ─── Public API ───────────────────────────────────────────────────────────────

export const dispatchNearbyProviders = async (bookingId: string, attempt?: number): Promise<void> => {
  let redispatchCount = attempt;
  if (redispatchCount === undefined) {
    try {
      const db = getDb();
      const rRes = await db.query(
        `SELECT redispatch_count FROM booking.bookings WHERE id = public.try_uuid($1) OR booking_id = $1 LIMIT 1`,
        [bookingId]
      );
      redispatchCount = rRes.rows[0]?.redispatch_count || 0;
    } catch {
      redispatchCount = 0;
    }
  }

  const deterministicJobId = `booking:dispatch:${bookingId}:${redispatchCount}`;

  if (queueReady && dispatchQueue) {
    await dispatchQueue.add(
      'dispatchBatch',
      { bookingIds: [bookingId] },
      {
        jobId: deterministicJobId,
        attempts: 3,
        backoff: { type: 'exponential', delay: DISPATCH_RETRY_BASE_MS, jitter: DISPATCH_RETRY_JITTER },
        removeOnComplete: true,
        removeOnFail: true,
      }
    );
  } else {
    processDispatchBatch([bookingId]).catch(err =>
      console.error(`[DISPATCH DIRECT] Error dispatching booking ${bookingId}:`, err.message)
    );
  }
};

export const dispatchBooking = dispatchNearbyProviders;

export const dispatchMultipleBookings = async (bookingIds: string[]): Promise<void> => {
  if (!bookingIds || bookingIds.length === 0) return;

  if (queueReady && dispatchQueue) {
    await dispatchQueue.add(
      'dispatchBatch',
      { bookingIds },
      {
        attempts: 3,
        backoff: { type: 'exponential', delay: DISPATCH_RETRY_BASE_MS, jitter: DISPATCH_RETRY_JITTER },
      }
    );
  } else {
    processDispatchBatch(bookingIds).catch(err =>
      console.error(`[DISPATCH DIRECT] Error dispatching batch:`, err.message)
    );
  }
};
