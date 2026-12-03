import assert from 'node:assert/strict';
import test from 'node:test';
import jwt from 'jsonwebtoken';
import {
  authenticateSocketToken,
  bookingIdFromRoom,
  canAccessAdminTracking,
  canAccessBookingRoom,
  type SocketBookingQuery,
} from '../src/services/socketAuthorization';

const SECRET = 'socket-test-secret';
const sign = (claims: Record<string, unknown>, options: jwt.SignOptions = {}) =>
  jwt.sign(claims, SECRET, { expiresIn: '5m', ...options });

function dbWith(rows: any[]): SocketBookingQuery {
  return { query: async () => ({ rows }) };
}

test('socket authentication requires a token', () => {
  assert.throws(() => authenticateSocketToken(undefined, SECRET), /required/);
  assert.throws(() => authenticateSocketToken('not-a-jwt', SECRET));
  assert.throws(() => authenticateSocketToken(sign({ id: 'u-1', role: 'user' }), undefined), /JWT_SECRET/);
});

test('socket authentication accepts only a complete HS256 identity', () => {
  const principal = authenticateSocketToken(sign({ id: 'u-1', role: 'provider' }), SECRET);
  assert.deepEqual(principal, { _id: 'u-1', role: 'provider', admin_role: undefined, name: undefined });
  assert.throws(() => authenticateSocketToken(sign({ role: 'provider' }), SECRET), /identity/);
  assert.throws(() => authenticateSocketToken(sign({ id: 'u-1' }), SECRET), /identity/);
  assert.throws(
    () => authenticateSocketToken(jwt.sign({ id: 'u-1', role: 'user' }, 'different-secret'), SECRET)
  );
  assert.throws(
    () => authenticateSocketToken(sign({ id: 'u-1', role: 'user' }, { algorithm: 'HS384' }), SECRET)
  );
});

test('socket authentication rejects expired tokens', () => {
  const token = sign({ id: 'u-1', role: 'user' }, { expiresIn: -1 });
  assert.throws(() => authenticateSocketToken(token, SECRET));
});

test('booking room parsing rejects malformed and unrelated rooms', () => {
  assert.equal(bookingIdFromRoom('booking:123e4567-e89b-12d3-a456-426614174000'), '123e4567-e89b-12d3-a456-426614174000');
  assert.equal(bookingIdFromRoom('booking:BC123456'), 'BC123456');
  assert.equal(bookingIdFromRoom('admin:tracking'), null);
  assert.equal(bookingIdFromRoom('booking:'), null);
  assert.equal(bookingIdFromRoom('booking:../../secret'), null);
});

test('booking owner and assigned provider can join their booking room', async () => {
  assert.equal(await canAccessBookingRoom({ _id: 'customer-1', role: 'user' }, 'b-1', dbWith([{ allowed: 1 }])), true);
  assert.equal(await canAccessBookingRoom({ _id: 'provider-user-1', role: 'provider' }, 'b-1', dbWith([{ allowed: 1 }])), true);
});

test('a different or unassigned provider cannot join a booking room', async () => {
  assert.equal(await canAccessBookingRoom({ _id: 'provider-user-2', role: 'provider' }, 'b-1', dbWith([])), false);
  assert.equal(await canAccessBookingRoom(undefined, 'b-1', dbWith([{ allowed: 1 }])), false);
});

test('a scoped operations or support admin can join; an unscoped or finance admin cannot', async () => {
  assert.equal(
    await canAccessBookingRoom({ _id: 'admin-1', role: 'admin', admin_role: 'operations_admin' }, 'b-1', dbWith([{ allowed: 1 }])),
    true
  );
  assert.equal(
    await canAccessBookingRoom({ _id: 'admin-1', role: 'admin', admin_role: 'support_admin' }, 'b-1', dbWith([{ allowed: 1 }])),
    true
  );
  assert.equal(
    await canAccessBookingRoom({ _id: 'admin-1', role: 'admin' }, 'b-1', dbWith([])),
    false
  );
  assert.equal(
    await canAccessBookingRoom({ _id: 'admin-1', role: 'admin', admin_role: 'finance_admin' }, 'b-1', dbWith([])),
    false
  );
});

test('admin tracking is limited to operational booking admins', () => {
  assert.equal(canAccessAdminTracking({ _id: 'admin-1', role: 'admin', admin_role: 'super_admin' }), true);
  assert.equal(canAccessAdminTracking({ _id: 'admin-1', role: 'admin', admin_role: 'operations_admin' }), true);
  assert.equal(canAccessAdminTracking({ _id: 'admin-1', role: 'admin', admin_role: 'support_admin' }), false);
  assert.equal(canAccessAdminTracking({ _id: 'admin-1', role: 'admin', admin_role: 'finance_admin' }), false);
  assert.equal(canAccessAdminTracking({ _id: 'admin-1', role: 'admin' }), false);
  assert.equal(canAccessAdminTracking({ _id: 'provider-1', role: 'provider', admin_role: 'operations_admin' }), false);
});

test('an unknown booking fails closed', async () => {
  assert.equal(await canAccessBookingRoom({ _id: 'customer-1', role: 'user' }, 'missing', dbWith([])), false);
});
