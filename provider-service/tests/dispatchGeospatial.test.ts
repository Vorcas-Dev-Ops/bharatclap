/**
 * Dispatch geospatial safety — the coordinate resolver, the refusal to guess a
 * dispatch point, and the GPS path.
 *
 * ── Why this suite exists ────────────────────────────────────────────────────
 *
 * `auth.addresses` carries the coordinates as the scalar columns `latitude` /
 * `longitude`. The dispatch controller used to read only the GeoJSON shapes
 * (`location.coordinates`, `coordinates.coordinates`), which never exist on
 * that payload — so the lookup ALWAYS failed and the dispatch silently fell
 * back to a hard-coded Bengaluru city centre. Every offer was therefore
 * computed against the wrong point, whatever the customer's real address.
 *
 * These assertions cover:
 *
 *   1. the shared resolver (valid, missing, zero, out-of-range, GeoJSON),
 *   2. the structural pins that prove the hard-coded fallback is GONE and that
 *      the 422 refusal path exists in BOTH dispatch entry points,
 *   3. the batch path grouping by address instead of using the first booking's
 *      address for everybody,
 *   4. the GPS path: real positions in the admin bootstrap, no fabricated
 *      coordinates, and the dead Redis live-location cache removed.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  resolveAddressCoordinates,
  DISPATCH_ADDRESS_COORDS_INVALID,
  DISPATCH_ADDRESS_COORDS_MISSING,
} from '@bharatclap/shared';

const readRepoFile = (...segments: string[]): string =>
  fs.readFileSync(path.resolve(__dirname, ...segments), 'utf8');

const countOf = (source: string, needle: string): number =>
  source.split(needle).length - 1;

const providerSrc = (...segments: string[]): string =>
  readRepoFile('..', 'src', ...segments);

const bookingSrc = (...segments: string[]): string =>
  readRepoFile('..', '..', 'booking-service', 'src', ...segments);

const frontendSrc = (...segments: string[]): string =>
  readRepoFile('..', '..', 'frontend', ...segments);

// ─── The resolver: the happy path ───────────────────────────────────────────

test('the resolver reads the scalar latitude / longitude columns', () => {
  const result = resolveAddressCoordinates({ latitude: 12.9716, longitude: 77.5946 });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.latitude, 12.9716);
  assert.equal(result.longitude, 77.5946);
});

test('the resolver coerces numeric strings', () => {
  const result = resolveAddressCoordinates({ latitude: '12.9716', longitude: '77.5946' });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.latitude, 12.9716);
  assert.equal(result.longitude, 77.5946);
});

test('the resolver prefers the scalars over the GeoJSON shapes', () => {
  const result = resolveAddressCoordinates({
    latitude: 12.9716,
    longitude: 77.5946,
    location: { type: 'Point', coordinates: [1, 2] },
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.latitude, 12.9716);
  assert.equal(result.longitude, 77.5946);
});

// ─── The resolver: the GeoJSON shapes ───────────────────────────────────────

test('the resolver reads a GeoJSON location.coordinates array', () => {
  const result = resolveAddressCoordinates({
    location: { type: 'Point', coordinates: [77.5946, 12.9716] },
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  // The GeoJSON order is [longitude, latitude].
  assert.equal(result.longitude, 77.5946);
  assert.equal(result.latitude, 12.9716);
});

test('the resolver reads a coordinates.coordinates array', () => {
  const result = resolveAddressCoordinates({
    coordinates: { type: 'Point', coordinates: [77.5946, 12.9716] },
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.longitude, 77.5946);
  assert.equal(result.latitude, 12.9716);
});

test('the resolver reads a bare coordinate array', () => {
  const result = resolveAddressCoordinates({ coordinates: [77.5946, 12.9716] });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.longitude, 77.5946);
  assert.equal(result.latitude, 12.9716);
});

test('the resolver reads a { lat, lng } object', () => {
  const result = resolveAddressCoordinates({ location: { lat: 12.9716, lng: 77.5946 } });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.latitude, 12.9716);
  assert.equal(result.longitude, 77.5946);
});

// ─── The resolver: the failure paths ─────────────────────────────────────────

test('a missing address is reported, never guessed', () => {
  for (const missing of [null, undefined, 'not-an-object', 42, []]) {
    const result = resolveAddressCoordinates(missing);
    assert.equal(result.ok, false);
    if (result.ok) continue;
    assert.equal(result.code, DISPATCH_ADDRESS_COORDS_MISSING);
  }
});

test('an address with no coordinate fields at all is reported as missing', () => {
  const result = resolveAddressCoordinates({ address_line: 'Indiranagar', city: 'Bengaluru' });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, DISPATCH_ADDRESS_COORDS_MISSING);
});

test('an address with a broken coordinate field is reported as invalid', () => {
  const result = resolveAddressCoordinates({ latitude: 12.9716 });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, DISPATCH_ADDRESS_COORDS_INVALID);
});

test('the (0, 0) null island is never a dispatch point', () => {
  const scalars = resolveAddressCoordinates({ latitude: 0, longitude: 0 });
  assert.equal(scalars.ok, false);
  if (scalars.ok) return;
  assert.equal(scalars.code, DISPATCH_ADDRESS_COORDS_INVALID);

  const geojson = resolveAddressCoordinates({ location: { type: 'Point', coordinates: [0, 0] } });
  assert.equal(geojson.ok, false);
  if (geojson.ok) return;
  assert.equal(geojson.code, DISPATCH_ADDRESS_COORDS_INVALID);
});

test('an out-of-range latitude is rejected', () => {
  for (const latitude of [90.1, -90.1, 1000, -1000]) {
    const result = resolveAddressCoordinates({ latitude, longitude: 77.5946 });
    assert.equal(result.ok, false, `latitude ${latitude} must be rejected`);
    if (result.ok) continue;
    assert.equal(result.code, DISPATCH_ADDRESS_COORDS_INVALID);
  }
});

test('an out-of-range longitude is rejected', () => {
  for (const longitude of [180.1, -180.1, 1000, -1000]) {
    const result = resolveAddressCoordinates({ latitude: 12.9716, longitude });
    assert.equal(result.ok, false, `longitude ${longitude} must be rejected`);
    if (result.ok) continue;
    assert.equal(result.code, DISPATCH_ADDRESS_COORDS_INVALID);
  }
});

test('a non-finite coordinate is rejected', () => {
  for (const latitude of [Number.NaN, Number.POSITIVE_INFINITY, 'abc', '']) {
    const result = resolveAddressCoordinates({ latitude, longitude: 77.5946 });
    assert.equal(result.ok, false, `latitude ${latitude} must be rejected`);
  }
});

test('the extreme but legal coordinates are accepted', () => {
  const north = resolveAddressCoordinates({ latitude: 90, longitude: 180 });
  assert.equal(north.ok, true);
  const south = resolveAddressCoordinates({ latitude: -90, longitude: -180 });
  assert.equal(south.ok, true);
});

test('the resolver never returns NaN', () => {
  const samples: unknown[] = [
    null,
    {},
    { latitude: Number.NaN, longitude: 77.5946 },
    { location: { coordinates: ['x', 'y'] } },
    { coordinates: { coordinates: [] } },
    { latitude: 12.9716, longitude: 77.5946 },
  ];
  for (const sample of samples) {
    const result = resolveAddressCoordinates(sample);
    if (!result.ok) continue;
    assert.ok(Number.isFinite(result.latitude));
    assert.ok(Number.isFinite(result.longitude));
  }
});

// ─── The dispatch path ──────────────────────────────────────────────────────

test('the hard-coded Bengaluru fallback is GONE from the dispatch controller', () => {
  const dispatch = providerSrc('controllers', 'dispatchController.ts');
  assert.equal(/77\.5946/.test(dispatch), false, 'the Bengaluru longitude must not appear');
  assert.equal(/12\.9716/.test(dispatch), false, 'the Bengaluru latitude must not appear');
  assert.equal(/Bengaluru/i.test(dispatch), false);
});

test('both dispatch entry points resolve the dispatch point through the shared resolver', () => {
  const dispatch = providerSrc('controllers', 'dispatchController.ts');
  assert.equal(countOf(dispatch, 'resolveAddressCoordinates(address)'), 2);
  assert.equal(dispatch.includes("from '@bharatclap/shared'"), true);
});

test('both dispatch entry points refuse to dispatch and answer 422', () => {
  const dispatch = providerSrc('controllers', 'dispatchController.ts');
  assert.equal(countOf(dispatch, 'res.status(422)'), 2);
  assert.equal(countOf(dispatch, 'error: DISPATCH_ADDRESS_COORDS_INVALID'), 2);

  // Every 422 block must RETURN before anything is dispatched.
  const blocks = dispatch.match(/res\.status\(422\)\.json\(\{[\s\S]*?\}\);\s*return;/g);
  assert.ok(blocks, 'the 422 blocks must be followed by a return');
  assert.equal(blocks.length, 2);
});

test('the 422 response names the booking so the caller can react to it', () => {
  const dispatch = providerSrc('controllers', 'dispatchController.ts');
  assert.equal(dispatch.includes('booking_id: bookingIdStr'), true);
  assert.equal(dispatch.includes('booking_ids:'), true);
});

test('the dispatch point comes from the resolved address, not from a constant', () => {
  const dispatch = providerSrc('controllers', 'dispatchController.ts');
  assert.equal(countOf(dispatch, 'const userLng = resolvedCoords.longitude;'), 2);
  assert.equal(countOf(dispatch, 'const userLat = resolvedCoords.latitude;'), 2);
});

// ─── The batch path ─────────────────────────────────────────────────────────

test('the batch path groups the bookings by address instead of using the first one', () => {
  const service = bookingSrc('services', 'bookingDispatchService.ts');
  assert.equal(service.includes('const groups = new Map<string, any[]>()'), true);
  assert.equal(service.includes('groups.get(key)'), true);
  // The batch is dispatched one address-group at a time.
  assert.equal(service.includes('dispatchableGroups'), true);
  assert.equal(service.includes('for (const group of dispatchableGroups)'), true);
});

test('the batch path returns an unresolvable booking to pending with an audit trail', () => {
  const service = bookingSrc('services', 'bookingDispatchService.ts');
  assert.equal(service.includes('markBookingsAddressInvalid'), true);
  assert.equal(service.includes("SET status = 'pending'"), true);
  assert.equal(service.includes('provider_search_expires_at = NULL'), true);
  assert.equal(service.includes('dispatch_address_invalid'), true);
  assert.equal(service.includes('booking.booking_activities'), true);
});

test('the batch path handles the 422 refusal from the provider service', () => {
  const service = bookingSrc('services', 'bookingDispatchService.ts');
  assert.equal(service.includes('status === 422'), true);
  assert.equal(service.includes('DISPATCH_ADDRESS_COORDS_INVALID'), true);
});

test('the booking service uses the ONE resolver', () => {
  const admin = bookingSrc('controllers', 'booking', 'adminAssignmentController.ts');
  const scope = bookingSrc('controllers', 'booking', 'scopeChangeController.ts');
  assert.equal(admin.includes('resolveAddressCoordinates'), true);
  assert.equal(scope.includes('resolveAddressCoordinates'), true);
  // The private GeoJSON helper is gone — there is a single implementation.
  assert.equal(admin.includes('coordFromGeoJson'), false);
  assert.equal(scope.includes('coordFromGeoJson'), false);
});

// ─── The GPS path ───────────────────────────────────────────────────────────

test('the admin live-tracking bootstrap reads the REAL PostGIS position', () => {
  const location = providerSrc('controllers', 'provider', 'locationController.ts');
  assert.equal(location.includes('ST_Y(p.live_location::geometry)'), true);
  assert.equal(location.includes('ST_X(p.live_location::geometry)'), true);
});

test('a partner without a GPS fix is reported with no coordinates, never a fabricated one', () => {
  const location = providerSrc('controllers', 'provider', 'locationController.ts');
  assert.equal(location.includes('hasLocation: hasFix'), true);
  assert.ok(location.includes('coordinates: hasFix'), 'the coordinates must be conditional');
  // No synthesised position from the row index any more.
  assert.equal(/index\s*\*\s*0\.0/.test(location), false);
  assert.equal(/latitude:\s*12\.9/.test(location), false);
});

test('the dead Redis live-location cache is gone', () => {
  const socket = providerSrc('services', 'socketService.ts');
  assert.equal(socket.includes('saveLiveLocationToRedis'), false);
  assert.equal(socket.includes('getLiveLocationsFromRedis'), false);
  assert.equal(socket.includes('removeLiveLocationFromRedis'), false);
  assert.equal(socket.includes('provider:live_location:'), false);
  assert.equal(socket.includes('provider:active_online_set'), false);

  const location = providerSrc('controllers', 'provider', 'locationController.ts');
  assert.equal(location.includes('saveLiveLocationToRedis'), false);

  const cron = providerSrc('utils', 'locationCleanupCron.ts');
  assert.equal(cron.includes('removeLiveLocationFromRedis'), false);
});

test('the location-change socket emission is KEPT, because it has a consumer', () => {
  const socket = providerSrc('services', 'socketService.ts');
  assert.equal(socket.includes('emitProviderLocationChanged'), true);
  assert.equal(socket.includes("emit('provider_location_changed'"), true);

  const client = frontendSrc('components', 'admin', 'live-tracking', 'LiveTrackingClient.tsx');
  assert.equal(client.includes('provider_location_changed'), true);
});

test('the REST endpoint stays the authoritative source of the position', () => {
  const location = providerSrc('controllers', 'provider', 'locationController.ts');
  assert.equal(location.includes('live_location'), true);
  assert.equal(location.includes('live_location_updated_at'), true);
  // The GPS validation and the accuracy threshold are preserved.
  assert.ok(
    /accuracy/i.test(location),
    'the accuracy threshold must survive'
  );
});

test('the admin map tolerates a partner without a position', () => {
  const client = frontendSrc('components', 'admin', 'live-tracking', 'LiveTrackingClient.tsx');
  assert.equal(client.includes('coordinates: [number, number] | null'), true);
  assert.equal(client.includes('hasLocation'), true);
});
