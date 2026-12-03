/**
 * End-to-end verification of the geospatial dispatch path against the real
 * development database.
 *
 * Nothing is mocked: the REAL PostGIS extension, the REAL repository queries,
 * the REAL Tier-3 SQL and the REAL dispatch controller are exercised. This
 * proves what the unit suite cannot:
 *
 *   * PostGIS is installed and the geography columns + GIST indexes really
 *     exist (migration 056 was applied),
 *   * `ST_Distance` / `ST_DWithin` really compute a distance on the live
 *     schema — the Tier-1/Tier-2 `findNearby` queries really execute and
 *     return a REAL `distance_meters` instead of falling through with 0,
 *   * the Tier-3 fallback really runs and really orders by the real distance,
 *   * the REAL controller creates an offer for a partner that is within the
 *     radius (Tier 1) and for one that is outside every radius (Tier 3),
 *   * a booking whose customer address carries no usable coordinates is
 *     REFUSED with a 422 and NO offer is created — the hard-coded Bengaluru
 *     fallback can never come back.
 *
 * Everything the script creates is removed again before it exits.
 *
 * Run with:
 *   npx ts-node --transpile-only scripts/verify_dispatch_geospatial.ts
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import dotenv from 'dotenv';

dotenv.config({ path: path.resolve(__dirname, '..', '..', '.env') });

import { getDb } from '../src/config/db';
import { ProviderRepository } from '../src/repositories/providerRepository';
import { dispatchToProviders, buildTier3Query } from '../src/controllers/dispatchController';

let steps = 0;
const step = (message: string) => {
  steps += 1;
  console.log(`  ✔ ${message}`);
};

// ── Express doubles ─────────────────────────────────────────────────────────

type Captured = { statusCode: number; body: any };

const makeRes = (): { res: any; captured: Captured } => {
  const captured: Captured = { statusCode: 200, body: null };
  const res: any = {
    status(code: number) {
      captured.statusCode = code;
      return res;
    },
    json(payload: any) {
      captured.body = payload;
      return res;
    },
    send(payload: any) {
      captured.body = payload;
      return res;
    },
  };
  return { res, captured };
};

const call = async (handler: any, req: any): Promise<Captured> => {
  const { res, captured } = makeRes();
  await handler(req, res);
  return captured;
};

// ── The fixtures ───────────────────────────────────────────────────────────

/** Metres per degree of latitude — good enough to place a fixture. */
const METRES_PER_DEGREE = 111320;

const NEAR_METRES = 500;
const MID_METRES = 2000;
const FAR_METRES = 60000;
const FAR_MOVED_METRES = 80000;

const customerUserId = randomUUID();
const createdUserIds: string[] = [];
const createdProviderIds: string[] = [];
const createdBookingIds: string[] = [];
const createdServiceIds: string[] = [];

let subserviceId = '';
let addressId = '';
let addressRow: any = null;
let bookingId = '';

/** The three partners: near, mid and far. */
const NEAR = 'near';
const MID = 'mid';
const FAR = 'far';
const partnerDocIds: Record<string, string> = {};
const partnerUserIds: Record<string, string> = {};

const createUser = async (): Promise<string> => {
  const id = randomUUID();
  await pool.query('INSERT INTO auth.users (id) VALUES ($1)', [id]);
  createdUserIds.push(id);
  return id;
};

/**
 * A partner who satisfies EVERY eligibility condition, is registered for the
 * fixture subservice and sits `metresNorth` away from the customer.
 */
const createProvider = async (tag: string, metresNorth: number): Promise<string> => {
  const userId = await createUser();
  const res = await pool.query(
    'INSERT INTO provider.providers (user_id) VALUES ($1) RETURNING id',
    [userId]
  );
  const docId = String(res.rows[0].id);
  createdProviderIds.push(docId);
  partnerDocIds[tag] = docId;
  partnerUserIds[tag] = userId;

  const latitude = Number(addressRow.latitude) + metresNorth / METRES_PER_DEGREE;
  const longitude = Number(addressRow.longitude);

  await pool.query(
    `UPDATE provider.providers
        SET status = 'active',
            onboarding_status = 'APPROVED',
            kyc_status = 'verified',
            kit_payment_status = 'PAID',
            kit_collection_status = 'COLLECTED',
            access_status = 'ACTIVE',
            availability_status = 'available',
            is_busy = FALSE,
            is_online = TRUE,
            is_wallet_blocked = FALSE,
            dispatch_paused = FALSE,
            subscription_type = 'free_access',
            wallet_balance = 0,
            credit_limit = 0,
            reserved_balance = 0,
            gender = 'ANY',
            rating_sum = 0,
            rating_count = 0,
            average_rating = 4.5,
            live_location = ST_SetSRID(ST_MakePoint($2, $3), 4326)::geography,
            live_location_updated_at = NOW()
      WHERE id = $1`,
    [docId, longitude, latitude]
  );

  // Register the partner for the fixture subservice.
  const ps = await pool.query(
    'INSERT INTO provider.provider_services (provider_id, is_active) VALUES ($1, TRUE) RETURNING id',
    [docId]
  );
  const providerServiceId = String(ps.rows[0].id);
  createdServiceIds.push(providerServiceId);
  await pool.query(
    `INSERT INTO provider.provider_service_subservices (provider_service_id, subservice_id)
     VALUES ($1, $2)`,
    [providerServiceId, subserviceId]
  );

  return docId;
};

/** Move a partner to another distance from the customer. */
const moveProvider = async (docId: string, metresNorth: number): Promise<void> => {
  const latitude = Number(addressRow.latitude) + metresNorth / METRES_PER_DEGREE;
  await pool.query(
    `UPDATE provider.providers
        SET live_location = ST_SetSRID(ST_MakePoint($2, $3), 4326)::geography,
            live_location_updated_at = NOW()
      WHERE id = $1`,
    [docId, Number(addressRow.longitude), latitude]
  );
};

/**
 * A real booking row — `provider.job_requests.booking_id` is a foreign key,
 * so an offer can only exist for a booking that really exists.
 */
const createBooking = async (tag: string): Promise<string> => {
  const res = await pool.query(
    `INSERT INTO booking.bookings
       (booking_id, user_id, subservice_id, address_id, status,
        scheduled_at, booking_time, provider_search_expires_at)
     VALUES ($1, $2, $3, $4, 'pending',
             NOW() + INTERVAL '1 day', '10:00', NOW() + INTERVAL '30 minutes')
     RETURNING id`,
    [`E2E-GEO-${tag}-${randomUUID()}`, customerUserId, subserviceId, addressId]
  );
  const id = String(res.rows[0].id);
  createdBookingIds.push(id);
  return id;
};

/** The controller payload of a booking. */
const bookingPayload = (id: string) => ({
  id,
  _id: id,
  booking_id: `E2E-GEO-${id}`,
  user_id: customerUserId,
  subservice_id: subserviceId,
  address_id: addressId,
  status: 'pending',
  scheduled_at: new Date(Date.now() + 86400000),
  booking_time: '10:00',
});

// ── Run ────────────────────────────────────────────────────────────────────

let pool: any;

const main = async () => {
  pool = getDb();

  const dbName = (await pool.query('SELECT current_database() AS d')).rows[0].d;
  if (dbName !== 'bharatclap_migration_test') {
    throw new Error(`Refusing to run the verification against ${dbName}`);
  }

  console.log('\n=== Dispatch geospatial path ===\n');

  // ── 1. PostGIS and the restored geography schema ──────────────────────
  const postgis = (await pool.query('SELECT postgis_version() AS v')).rows[0]?.v;
  assert.ok(postgis, 'PostGIS must be installed in the development database');

  const geographyColumns = (
    await pool.query(
      `SELECT table_schema, table_name, column_name
         FROM information_schema.columns
        WHERE udt_name = 'geography'`
    )
  ).rows.map((r: any) => `${r.table_schema}.${r.table_name}.${r.column_name}`);

  for (const expected of [
    'auth.addresses.location',
    'auth.locations.location',
    'provider.providers.live_location',
    'provider.provider_locations.location',
    'provider.provider_location_history.location',
  ]) {
    assert.ok(
      geographyColumns.includes(expected),
      `the geography column ${expected} must exist (migration 056)`
    );
  }

  const gistIndexes = (
    await pool.query(
      `SELECT schemaname, tablename, indexname
         FROM pg_indexes
        WHERE indexdef ILIKE '%gist%'`
    )
  ).rows.map((r: any) => `${r.schemaname}.${r.tablename}.${r.indexname}`);
  assert.ok(
    gistIndexes.includes('provider.providers.ix_provider_location'),
    'the GIST index on provider.providers.live_location must exist'
  );
  assert.ok(
    gistIndexes.includes('auth.addresses.ix_address_location'),
    'the GIST index on auth.addresses.location must exist'
  );

  const freshnessColumn = (
    await pool.query(
      `SELECT 1
         FROM information_schema.columns
        WHERE table_schema = 'provider'
          AND table_name = 'providers'
          AND column_name = 'live_location_updated_at'`
    )
  ).rows.length;
  assert.equal(freshnessColumn, 1, 'live_location_updated_at must exist');
  step(`PostGIS ${String(postgis).split(' ').slice(0, 2).join(' ')} — all geography columns and GIST indexes are in place`);

  // ── Fixtures ──────────────────────────────────────────────────────────
  await pool.query('INSERT INTO auth.users (id) VALUES ($1)', [customerUserId]);
  createdUserIds.push(customerUserId);

  addressRow = (
    await pool.query(
      `SELECT id, latitude, longitude, address_line_1, city, pincode
         FROM auth.addresses
        WHERE latitude IS NOT NULL
          AND longitude IS NOT NULL
          AND deleted_at IS NULL
        LIMIT 1`
    )
  ).rows[0];
  if (!addressRow) throw new Error('No address with coordinates in the dev database.');
  addressId = addressRow.id;

  const template = (
    await pool.query(
      `SELECT subservice_id
         FROM booking.bookings
        WHERE deleted_at IS NULL AND subservice_id IS NOT NULL
        LIMIT 1`
    )
  ).rows[0];
  if (!template) throw new Error('No booking template available in the dev database.');
  subserviceId = template.subservice_id;

  await createProvider(NEAR, NEAR_METRES);
  await createProvider(MID, MID_METRES);
  await createProvider(FAR, FAR_METRES);

  bookingId = await createBooking('tier1');
  step('the fixtures are created (3 partners at 500 m / 2 km / 60 km and one booking)');

  // ── 2. The address data itself ────────────────────────────────────────
  const addressStats = (
    await pool.query(
      `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE latitude IS NOT NULL AND longitude IS NOT NULL)::int AS with_coords,
              COUNT(*) FILTER (WHERE location IS NOT NULL)::int AS with_geo
         FROM auth.addresses
        WHERE deleted_at IS NULL`
    )
  ).rows[0];
  assert.equal(
    Number(addressStats.with_coords),
    Number(addressStats.total),
    'every address must carry latitude / longitude'
  );
  assert.equal(
    Number(addressStats.with_geo),
    Number(addressStats.total),
    'every address must carry the backfilled geography column'
  );
  step('every address carries its coordinates and the backfilled geography column');

  // ── 3. ST_Distance / ST_DWithin really compute ─────────────────────────
  const distance = (
    await pool.query(
      `SELECT ST_Distance(p.live_location,
                          ST_SetSRID(ST_MakePoint($2, $3), 4326)::geography)::int AS metres
         FROM provider.providers p
        WHERE p.id = $1`,
      [partnerDocIds[NEAR], Number(addressRow.longitude), Number(addressRow.latitude)]
    )
  ).rows[0]?.metres;
  assert.ok(distance !== null && distance !== undefined, 'ST_Distance must return a value');
  assert.ok(
    Math.abs(Number(distance) - NEAR_METRES) < 100,
    `the NEAR partner must be ~${NEAR_METRES} m away (got ${distance})`
  );
  assert.ok(Number(distance) > 0, 'the distance must not be zero');

  const within = (
    await pool.query(
      `SELECT ST_DWithin(p.live_location,
                         ST_SetSRID(ST_MakePoint($2, $3), 4326)::geography, $4) AS ok
         FROM provider.providers p
        WHERE p.id = $1`,
      [partnerDocIds[NEAR], Number(addressRow.longitude), Number(addressRow.latitude), 1000]
    )
  ).rows[0]?.ok;
  const outside = (
    await pool.query(
      `SELECT ST_DWithin(p.live_location,
                         ST_SetSRID(ST_MakePoint($2, $3), 4326)::geography, $4) AS ok
         FROM provider.providers p
        WHERE p.id = $1`,
      [partnerDocIds[FAR], Number(addressRow.longitude), Number(addressRow.latitude), 1000]
    )
  ).rows[0]?.ok;
  assert.equal(within, true, 'the NEAR partner must be inside a 1 km radius');
  assert.equal(outside, false, 'the FAR partner must be outside a 1 km radius');
  step(`ST_Distance really computes (${distance} m) and ST_DWithin really filters`);

  // ── 4. The REAL Tier-1 query executes ──────────────────────────────────
  const tier1 = await ProviderRepository.findNearby({
    latitude: Number(addressRow.latitude),
    longitude: Number(addressRow.longitude),
    radiusMeters: 30000,
    subserviceId,
    onlyAvailable: true,
  });
  const tier1Near = tier1.find((p: any) => String(p.id) === partnerDocIds[NEAR]);
  const tier1Mid = tier1.find((p: any) => String(p.id) === partnerDocIds[MID]);
  const tier1Far = tier1.find((p: any) => String(p.id) === partnerDocIds[FAR]);
  assert.ok(tier1Near, 'the Tier-1 query must return the NEAR partner');
  assert.ok(tier1Mid, 'the Tier-1 query must return the MID partner');
  assert.equal(tier1Far, undefined, 'a partner 60 km away must not be a Tier-1 candidate');
  assert.ok(
    Number(tier1Near.distance_meters) > 0,
    'the Tier-1 distance must be real, not the old hard-coded 0'
  );
  assert.ok(Math.abs(Number(tier1Near.distance_meters) - NEAR_METRES) < 100);
  step(`the Tier-1 query really executes and returns a real distance (${tier1Near.distance_meters} m)`);

  // ── 5. The REAL Tier-2 query executes ──────────────────────────────────
  // A busy partner is dropped by Tier 1 (onlyAvailable = true) but is still a
  // Tier-2 candidate (onlyAvailable = false).
  await pool.query(
    `UPDATE provider.providers
        SET availability_status = 'busy', is_busy = TRUE
      WHERE id = $1`,
    [partnerDocIds[NEAR]]
  );

  const tier1Again = await ProviderRepository.findNearby({
    latitude: Number(addressRow.latitude),
    longitude: Number(addressRow.longitude),
    radiusMeters: 30000,
    subserviceId,
    onlyAvailable: true,
  });
  assert.equal(
    tier1Again.find((p: any) => String(p.id) === partnerDocIds[NEAR]),
    undefined,
    'a busy partner must be dropped by Tier 1'
  );

  const tier2 = await ProviderRepository.findNearby({
    latitude: Number(addressRow.latitude),
    longitude: Number(addressRow.longitude),
    radiusMeters: 30000,
    subserviceId,
    onlyAvailable: false,
  });
  const tier2Near = tier2.find((p: any) => String(p.id) === partnerDocIds[NEAR]);
  assert.ok(tier2Near, 'the Tier-2 query must return the busy partner');
  assert.ok(
    Math.abs(Number(tier2Near.distance_meters) - NEAR_METRES) < 100,
    'the Tier-2 distance must be real'
  );

  await pool.query(
    `UPDATE provider.providers
        SET availability_status = 'available', is_busy = FALSE
      WHERE id = $1`,
    [partnerDocIds[NEAR]]
  );
  step('the Tier-2 query really executes and returns the busy partner with a real distance');

  // ── 6. The REAL Tier-3 query executes ──────────────────────────────────
  const qualifiedIds = [partnerDocIds[NEAR], partnerDocIds[MID], partnerDocIds[FAR]];
  const tier3 = await pool.query(buildTier3Query(true), [
    qualifiedIds,
    Number(addressRow.longitude),
    Number(addressRow.latitude),
  ]);
  assert.equal(tier3.rows.length, 3, 'the Tier-3 query must return every qualified partner');
  assert.ok(
    tier3.rows.every((r: any) => Number(r.distance_meters) > 0),
    'the Tier-3 distance must be real, not the old hard-coded 0'
  );
  const tier3Order = tier3.rows.map((r: any) => String(r.id));
  assert.deepEqual(
    tier3Order,
    [partnerDocIds[NEAR], partnerDocIds[MID], partnerDocIds[FAR]],
    'the Tier-3 order must be by the real distance'
  );
  step('the Tier-3 query really executes and orders by the real PostGIS distance');

  // ── 7. The REAL controller dispatches to the near partner ──────────────
  const tier1Dispatch = await call(dispatchToProviders, {
    body: { booking: bookingPayload(bookingId), address: addressRow },
  });
  assert.equal(tier1Dispatch.statusCode, 200);
  assert.ok(tier1Dispatch.body?.provider_id, 'the dispatch must pick a partner');
  assert.equal(
    String(tier1Dispatch.body.provider_id),
    partnerDocIds[NEAR],
    'the closest eligible partner must be offered the booking'
  );

  const offer = (
    await pool.query(
      `SELECT id, provider_id, status FROM provider.job_requests WHERE booking_id = $1`,
      [bookingId]
    )
  ).rows;
  assert.equal(offer.length, 1, 'exactly one offer must have been created');
  assert.equal(String(offer[0].provider_id), partnerDocIds[NEAR]);
  step('the real controller creates the offer for the closest eligible partner (Tier 1)');

  // ── 8. A booking WITHOUT usable coordinates is REFUSED ─────────────────
  const invalidBookingId = await createBooking('no-coordinates');
  const invalidAddressBooking = bookingPayload(invalidBookingId);
  const refused = await call(dispatchToProviders, {
    body: {
      booking: invalidAddressBooking,
      // No latitude / longitude / GeoJSON at all.
      address: { address_line_1: 'Somewhere without coordinates', city: 'Nowhere', pincode: '000000' },
    },
  });
  assert.equal(refused.statusCode, 422, 'the dispatch must be refused with a 422');
  assert.equal(refused.body?.error, 'DISPATCH_ADDRESS_COORDS_INVALID');
  assert.ok(refused.body?.message, 'the 422 must explain itself');
  assert.equal(refused.body?.provider_id, undefined, 'no partner may be returned');

  const refusedOffer = (
    await pool.query(
      `SELECT id FROM provider.job_requests WHERE booking_id = $1`,
      [invalidBookingId]
    )
  ).rows;
  assert.equal(refusedOffer.length, 0, 'NO offer may be created for an unresolvable address');

  const refusedHolds = (
    await pool.query(
      `SELECT id FROM provider.wallet_transactions WHERE reference_id = $1`,
      [invalidBookingId]
    )
  ).rows;
  assert.equal(refusedHolds.length, 0, 'NO wallet hold may be created for an unresolvable address');
  step('a booking without usable coordinates is refused with a 422 and NO offer is created');

  // ── 9. The Tier-3 fallback really dispatches ───────────────────────────
  // Nobody is inside the 30 km radius any more, so Tier 1 and Tier 2 find
  // nobody and the fallback tier takes over.
  await moveProvider(partnerDocIds[NEAR], FAR_MOVED_METRES);
  await moveProvider(partnerDocIds[MID], FAR_MOVED_METRES);

  const fallbackBookingId = await createBooking('fallback');
  const fallback = await call(dispatchToProviders, {
    body: { booking: bookingPayload(fallbackBookingId), address: addressRow },
  });
  assert.equal(fallback.statusCode, 200, `the fallback dispatch failed: ${JSON.stringify(fallback.body)}`);
  assert.ok(fallback.body?.provider_id, 'the fallback tier must pick a partner');
  assert.equal(
    String(fallback.body.provider_id),
    partnerDocIds[FAR],
    'the closest partner of the fallback tier must be picked'
  );

  const fallbackOffer = (
    await pool.query(
      `SELECT id, provider_id FROM provider.job_requests WHERE booking_id = $1`,
      [fallbackBookingId]
    )
  ).rows;
  assert.equal(fallbackOffer.length, 1, 'the fallback tier must create the offer');
  step('the Tier-3 fallback really dispatches when nobody is inside the radius');

  console.log(`\n✅ ${steps} checks passed — the geospatial dispatch path verified end-to-end.\n`);
};

const cleanup = async () => {
  try {
    if (createdBookingIds.length > 0) {
      await pool.query('DELETE FROM provider.job_requests WHERE booking_id = ANY($1::uuid[])', [
        createdBookingIds,
      ]);
      await pool.query('DELETE FROM booking.bookings WHERE id = ANY($1::uuid[])', [
        createdBookingIds,
      ]);
    }
    if (createdServiceIds.length > 0) {
      await pool.query(
        'DELETE FROM provider.provider_service_subservices WHERE provider_service_id = ANY($1::uuid[])',
        [createdServiceIds]
      );
      await pool.query('DELETE FROM provider.provider_services WHERE id = ANY($1::uuid[])', [
        createdServiceIds,
      ]);
    }
    if (createdProviderIds.length > 0) {
      await pool.query('DELETE FROM provider.wallets WHERE provider_id = ANY($1::uuid[])', [
        createdProviderIds,
      ]);
      await pool.query('DELETE FROM provider.providers WHERE id = ANY($1::uuid[])', [
        createdProviderIds,
      ]);
    }
    if (createdUserIds.length > 0) {
      await pool.query('DELETE FROM auth.users WHERE id = ANY($1::uuid[])', [createdUserIds]);
    }
  } catch (err: any) {
    console.error('cleanup failed:', err?.message || err);
  }
};

main()
  .catch((err) => {
    console.error('\n❌ verification failed:', err?.message || err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await cleanup();
    await pool?.end();
    process.exit(process.exitCode ?? 0);
  });