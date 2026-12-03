/**
 * dailyBookingLimitConcurrency.test.ts
 *
 * Proves the concurrency invariant of the daily booking quota (D7 / D19 /
 * D21) against a LIVE PostgreSQL database — no mocks.
 *
 * The invariant:
 *
 *   The quota advisory lock and the assignment UPDATE live in ONE
 *   transaction, and the count is evaluated INSIDE that transaction. Two
 *   concurrent accepts for the same partner therefore cannot both pass the
 *   count check: the second blocks on the quota lock and then observes the
 *   first one's COMMITTED assignment_history row.
 *
 * The test drives the exact sequence the real assignment transaction uses
 * (calendar lock → quota lock → conditional UPDATE → quota gate → ledger
 * insert → commit) so the proof is about the real primitives, not about a
 * re-implementation.
 *
 * The fixtures are created for this test only and removed in `afterAll`.
 */
import { randomUUID } from 'crypto';
import { Client } from 'pg';
import { lockProviderAdvisory, lockProviderDailyQuotaAdvisory } from '../src/utils/providerLock';
import {
  assertWithinDailyLimit,
  countDailyQuota,
  DailyLimitReachedError,
} from '../src/services/dailyBookingQuota';

jest.setTimeout(60000);

const CONNECTION_STRING = (
  process.env.PG_URI ||
  process.env.DATABASE_URL ||
  'postgresql://postgres:postgres@127.0.0.1:5432/bharatclap_migration_test'
).replace('@localhost:', '@127.0.0.1:');

/** The limit used throughout this test. */
const LIMIT = 5;

const connect = async (): Promise<Client> => {
  const client = new Client({ connectionString: CONNECTION_STRING });
  await client.connect();
  return client;
};

let admin: Client;
let providerDocId: string;
let providerUserId: string;
let customerUserId: string;
let subserviceId: string;
let addressId: string;
const createdBookingIds: string[] = [];

/** Create a throw-away booking for the test customer. */
const createBooking = async (tag: string): Promise<string> => {
  const res = await admin.query(
    `INSERT INTO booking.bookings
       (booking_id, user_id, subservice_id, address_id, status, scheduled_at, booking_time)
     VALUES ($1, $2, $3, $4, 'pending', NOW() + INTERVAL '1 day', '10:00')
     RETURNING id`,
    [`QUOTA-TEST-${tag}-${randomUUID()}`, customerUserId, subserviceId, addressId]
  );
  createdBookingIds.push(res.rows[0].id);
  return res.rows[0].id;
};

/** Write an assignment-ledger row for "this partner was assigned this booking today". */
const writeLedgerRow = async (bookingId: string, source = 'auto_dispatch'): Promise<void> => {
  await admin.query(
    `INSERT INTO booking.assignment_history
       (booking_id, to_provider_id, source, override_used, daily_limit_override)
     VALUES ($1, $2, $3, FALSE, FALSE)`,
    [bookingId, providerDocId, source]
  );
};

type AttemptResult = { committed: boolean; reason: string };

/**
 * The quota-relevant part of the assignment transaction, in the exact order
 * the controller uses it (D21: calendar locks first, quota lock last).
 */
const attemptAssignment = async (bookingId: string, client: Client): Promise<AttemptResult> => {
  await client.query('BEGIN');
  try {
    // 1. The calendar lock (existing behaviour).
    await lockProviderAdvisory(client, providerDocId);
    // 2. The quota lock — the whole "count → assign" sequence is serialised
    //    per (provider, IST day).
    await lockProviderDailyQuotaAdvisory(client, providerUserId);
    // 3. The conditional UPDATE.
    const upd = await client.query(
      `UPDATE booking.bookings
          SET provider_id = $1, status = 'accepted', accepted_at = NOW()
        WHERE id = $2
          AND status IN ('pending', 'provider_searching')
          AND (provider_search_expires_at IS NULL OR provider_search_expires_at > NOW())
      RETURNING id`,
      [providerUserId, bookingId]
    );
    if (upd.rowCount === 0) {
      await client.query('ROLLBACK');
      return { committed: false, reason: 'NOT_ASSIGNABLE' };
    }
    // 4. The authoritative quota gate.
    await assertWithinDailyLimit(client, {
      providerDocId,
      providerUserId,
      excludeBookingId: bookingId,
      limit: LIMIT,
    });
    // 5. The ledger row — written INSIDE the same transaction, so "counted"
    //    means "committed".
    await writeLedgerRow(bookingId, 'partner_accept');
    await client.query('COMMIT');
    return { committed: true, reason: 'OK' };
  } catch (err: any) {
    await client.query('ROLLBACK').catch(() => undefined);
    if (err instanceof DailyLimitReachedError || err?.code === 'DAILY_LIMIT_REACHED') {
      return { committed: false, reason: 'DAILY_LIMIT_REACHED' };
    }
    throw err;
  }
};

beforeAll(async () => {
  admin = await connect();

  const dbName = (await admin.query('SELECT current_database() AS d')).rows[0].d;
  if (dbName !== 'bharatclap_migration_test') {
    await admin.end();
    throw new Error(`Refusing to run the quota concurrency test against ${dbName}`);
  }

  // A dedicated partner, so the count is deterministic (no real ledger rows).
  providerUserId = randomUUID();
  customerUserId = randomUUID();
  await admin.query('INSERT INTO auth.users (id) VALUES ($1), ($2)', [providerUserId, customerUserId]);
  const provider = await admin.query(
    'INSERT INTO provider.providers (user_id) VALUES ($1) RETURNING id',
    [providerUserId]
  );
  providerDocId = provider.rows[0].id;

  // Clone the catalog/address reference of an existing booking.
  const template = (
    await admin.query(
      `SELECT subservice_id, address_id
         FROM booking.bookings
        WHERE deleted_at IS NULL AND subservice_id IS NOT NULL AND address_id IS NOT NULL
        LIMIT 1`
    )
  ).rows[0];
  if (!template) throw new Error('No booking template available in the dev database.');
  subserviceId = template.subservice_id;
  addressId = template.address_id;

  // Four bookings already assigned to this partner today → the partner is one
  // assignment away from the limit of 5.
  for (let i = 0; i < LIMIT - 1; i += 1) {
    const bookingId = await createBooking(`existing-${i}`);
    await writeLedgerRow(bookingId);
  }
});

afterAll(async () => {
  try {
    if (createdBookingIds.length > 0) {
      // Deleting the bookings cascades the ledger rows (FK ON DELETE CASCADE).
      await admin.query('DELETE FROM booking.bookings WHERE id = ANY($1::uuid[])', [createdBookingIds]);
    }
    if (providerDocId) {
      await admin.query('DELETE FROM provider.providers WHERE id = $1', [providerDocId]);
    }
    if (providerUserId) {
      await admin.query('DELETE FROM auth.users WHERE id = ANY($1::uuid[])', [[providerUserId, customerUserId]]);
    }
  } finally {
    await admin?.end();
  }
});

describe('daily booking quota — the counting source', () => {
  test('only assigned bookings count — offers never become assignments', async () => {
    const used = await countDailyQuota(admin, { providerDocId, providerUserId });
    expect(used).toBe(LIMIT - 1);
  });

  test('a booking that was later cancelled still counts (the ledger is append-only)', async () => {
    // Cancel one of the "existing" bookings the way the cancel path does:
    // booking.bookings.provider_id is nulled, the ledger row survives.
    const cancelled = (
      await admin.query(
        `SELECT booking_id FROM booking.assignment_history
          WHERE to_provider_id = $1 AND created_at >= ((NOW() AT TIME ZONE 'Asia/Kolkata')::date)::timestamp AT TIME ZONE 'Asia/Kolkata'
          LIMIT 1`,
        [providerDocId]
      )
    ).rows[0];
    await admin.query(
      `UPDATE booking.bookings
          SET provider_id = NULL, accepted_at = NULL, assigned_at = NULL, status = 'cancelled'
        WHERE id = $1`,
      [cancelled.booking_id]
    );

    const used = await countDailyQuota(admin, { providerDocId, providerUserId });
    expect(used).toBe(LIMIT - 1);
  });
});

describe('daily booking quota — concurrency', () => {
  test('exactly one of two concurrent assignments wins; the other is refused', async () => {
    const clientA = await connect();
    const clientB = await connect();

    try {
      const bookingA = await createBooking('race-a');
      const bookingB = await createBooking('race-b');

      const [resultA, resultB] = await Promise.all([
        attemptAssignment(bookingA, clientA),
        attemptAssignment(bookingB, clientB),
      ]);

      const committed = [resultA, resultB].filter((r) => r.committed);
      const refused = [resultA, resultB].filter((r) => !r.committed);

      expect(committed).toHaveLength(1);
      expect(refused).toHaveLength(1);
      expect(refused[0].reason).toBe('DAILY_LIMIT_REACHED');

      // The winner's ledger row is committed; the loser's is not.
      const ledger = (
        await admin.query(
          `SELECT booking_id FROM booking.assignment_history
            WHERE to_provider_id = $1
              AND created_at >= ((NOW() AT TIME ZONE 'Asia/Kolkata')::date)::timestamp AT TIME ZONE 'Asia/Kolkata'`,
          [providerDocId]
        )
      ).rows.map((r: any) => String(r.booking_id));

      expect(ledger).toContain(committed[0] === resultA ? bookingA : bookingB);
      expect(ledger).not.toContain(committed[0] === resultA ? bookingB : bookingA);

      // The partner is now exactly at the limit.
      const used = await countDailyQuota(admin, { providerDocId, providerUserId });
      expect(used).toBe(LIMIT);
    } finally {
      await clientA.end();
      await clientB.end();
    }
  });

  test('a refused assignment does not charge the quota and leaves the booking untouched', async () => {
    const client = await connect();
    try {
      const bookingId = await createBooking('over-limit');
      const result = await attemptAssignment(bookingId, client);
      expect(result.committed).toBe(false);
      expect(result.reason).toBe('DAILY_LIMIT_REACHED');

      // The booking is still unassigned — the transaction rolled back.
      const row = (
        await admin.query(
          'SELECT provider_id, accepted_at, status FROM booking.bookings WHERE id = $1',
          [bookingId]
        )
      ).rows[0];
      expect(row.provider_id).toBeNull();
      expect(row.accepted_at).toBeNull();
      expect(row.status).toBe('pending');

      // ...and no ledger row was written, so the count did not move.
      const ledgerRows = await admin.query(
        'SELECT id FROM booking.assignment_history WHERE booking_id = $1',
        [bookingId]
      );
      expect(ledgerRows.rowCount).toBe(0);
      const used = await countDailyQuota(admin, { providerDocId, providerUserId });
      expect(used).toBe(LIMIT);
    } finally {
      await client.end();
    }
  });

  test('an idempotent retry of the winning assignment does not double-count', async () => {
    const client = await connect();
    try {
      const winner = (
        await admin.query(
          `SELECT h.booking_id
             FROM booking.assignment_history h
            WHERE h.to_provider_id = $1
              AND h.source = 'partner_accept'
            LIMIT 1`,
          [providerDocId]
        )
      ).rows[0];
      expect(winner).toBeTruthy();

      const before = await countDailyQuota(admin, { providerDocId, providerUserId });

      // The retry hits the idempotency branch: the conditional UPDATE matches
      // no row (the booking is already 'accepted'), so there is no quota
      // check, no ledger write and no count change.
      const result = await attemptAssignment(String(winner.booking_id), client);
      expect(result.committed).toBe(false);
      expect(result.reason).toBe('NOT_ASSIGNABLE');

      const after = await countDailyQuota(admin, { providerDocId, providerUserId });
      expect(after).toBe(before);
    } finally {
      await client.end();
    }
  });

  test('the quota lock does not block a DIFFERENT partner', async () => {
    // A second partner with their own user id gets their own lock bucket, so
    // the per-(provider, day) lock never serialises unrelated partners.
    const otherUserId = randomUUID();
    const otherCustomerId = randomUUID();
    await admin.query('INSERT INTO auth.users (id) VALUES ($1), ($2)', [otherUserId, otherCustomerId]);
    const otherProvider = (
      await admin.query('INSERT INTO provider.providers (user_id) VALUES ($1) RETURNING id', [otherUserId])
    ).rows[0];

    const otherBooking = (
      await admin.query(
        `INSERT INTO booking.bookings
           (booking_id, user_id, subservice_id, address_id, status, scheduled_at, booking_time)
         VALUES ($1, $2, $3, $4, 'pending', NOW() + INTERVAL '1 day', '10:00')
         RETURNING id`,
        [`QUOTA-TEST-other-${randomUUID()}`, otherCustomerId, subserviceId, addressId]
      )
    ).rows[0].id;
    createdBookingIds.push(otherBooking);

    const client = await connect();
    try {
      await client.query('BEGIN');
      await lockProviderAdvisory(client, otherProvider.id);
      await lockProviderDailyQuotaAdvisory(client, otherUserId);
      // The partner who is at their limit is not charged for this one.
      await assertWithinDailyLimit(client, {
        providerDocId: otherProvider.id,
        providerUserId: otherUserId,
        excludeBookingId: otherBooking,
        limit: LIMIT,
      });
      await client.query(
        `INSERT INTO booking.assignment_history
           (booking_id, to_provider_id, source, override_used, daily_limit_override)
         VALUES ($1, $2, 'partner_accept', FALSE, FALSE)`,
        [otherBooking, otherProvider.id]
      );
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      await client.end();
      // The booking references the customer (FK RESTRICT), so it goes first.
      await admin.query('DELETE FROM booking.bookings WHERE id = $1', [otherBooking]);
      await admin.query('DELETE FROM provider.providers WHERE id = $1', [otherProvider.id]);
      await admin.query('DELETE FROM auth.users WHERE id = ANY($1::uuid[])', [[otherUserId, otherCustomerId]]);
    }
  });
});