/**
 * The masking-service's number handling and webhook authentication.
 *
 * The service exists to keep the two phone numbers apart: a customer and a
 * partner must be able to talk without either of them learning the other's
 * number. Two things protect that:
 *
 *   1. `maskPhone` never lets a subscriber digit reach a log line, a push
 *      payload or an API response, and `normalizeE164` refuses anything that
 *      is not a valid number rather than storing a half-normalised value.
 *   2. The telephony webhook is authenticated, and it FAILS CLOSED: with no
 *      secret configured a production deployment rejects the webhook instead
 *      of accepting an unsigned one.
 *
 * The webhook body contains both numbers in clear, so `sanitizeRawPayload`
 * strips the phone fields before the payload is stored.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  maskPhone,
  normalizeE164,
  addVirtualNumberSchema,
  blockSessionSchema,
  openSessionSchema,
  virtualNumberStatusSchema,
} from '../src/utils/masking.validators';
import { assertWebhookSecret, sanitizeRawPayload } from '../src/utils/webhookSecret';

// ---------------------------------------------------------------------------
// Masking
// ---------------------------------------------------------------------------

test('a masked number keeps only the country code', () => {
  assert.equal(maskPhone('+919876543210'), '+91••••••••••');
});

test('a masked number never leaks a subscriber digit', () => {
  const masked = maskPhone('+919876543210');
  // Only the country code survives; the subscriber part is all bullets.
  const subscriber = masked.replace('+91', '');
  assert.equal(/\d/.test(subscriber), false);
  assert.equal(subscriber.length, 10);
});

test('a missing or short number is masked completely', () => {
  assert.equal(maskPhone(null), '••••••');
  assert.equal(maskPhone(undefined), '••••••');
  assert.equal(maskPhone(''), '••••••');
  assert.equal(maskPhone('12345'), '••••••');
});

// ---------------------------------------------------------------------------
// E.164 normalisation
// ---------------------------------------------------------------------------

test('a ten digit Indian mobile becomes +91 prefixed', () => {
  assert.equal(normalizeE164('9876543210'), '+919876543210');
});

test('a zero prefixed eleven digit number is normalised', () => {
  assert.equal(normalizeE164('09876543210'), '+919876543210');
});

test('a twelve digit number that already carries the country code is kept', () => {
  assert.equal(normalizeE164('919876543210'), '+919876543210');
});

test('an international number is kept', () => {
  assert.equal(normalizeE164('+919876543210'), '+919876543210');
});

test('an invalid number is refused instead of half-normalised', () => {
  assert.equal(normalizeE164('12345'), '');
  assert.equal(normalizeE164('5876543210'), '');
  assert.equal(normalizeE164(''), '');
  assert.equal(normalizeE164(null), '');
});

// ---------------------------------------------------------------------------
// Request validation
// ---------------------------------------------------------------------------

test('a virtual number has to be E.164', () => {
  const valid = addVirtualNumberSchema.safeParse({ body: { number: '+919876543210' } });
  assert.equal(valid.success, true);

  const withoutPlus = addVirtualNumberSchema.safeParse({ body: { number: '9876543210' } });
  assert.equal(withoutPlus.success, false);

  const tooShort = addVirtualNumberSchema.safeParse({ body: { number: '+12345' } });
  assert.equal(tooShort.success, false);
});

test('the blocked flag accepts the string form a form posts', () => {
  assert.equal(blockSessionSchema.safeParse({ body: { blocked: 'true' } }).success, true);
  assert.equal(blockSessionSchema.safeParse({ body: { blocked: 'false' } }).success, true);
  assert.equal(blockSessionSchema.safeParse({ body: {} }).success, true);
  assert.equal(blockSessionSchema.safeParse({ body: { blocked: 'maybe' } }).success, false);
});

test('a virtual number status is one of the known states', () => {
  assert.equal(virtualNumberStatusSchema.safeParse({ body: { status: 'active' } }).success, true);
  assert.equal(virtualNumberStatusSchema.safeParse({ body: { status: 'retired' } }).success, true);
  assert.equal(virtualNumberStatusSchema.safeParse({ body: { status: 'melted' } }).success, false);
});

test('opening a session needs a booking id', () => {
  assert.equal(openSessionSchema.safeParse({ body: { booking_id: 'b-1' } }).success, true);
  assert.equal(openSessionSchema.safeParse({ body: { booking_id: '' } }).success, false);
  assert.equal(openSessionSchema.safeParse({ body: {} }).success, false);
});

// ---------------------------------------------------------------------------
// Webhook authentication
// ---------------------------------------------------------------------------

const webhookRequest = (headers: Record<string, string> = {}, query: any = {}) =>
  ({ headers, query } as any);

test('a webhook with the wrong secret is rejected', () => {
  assert.throws(
    () => assertWebhookSecret(webhookRequest({ 'x-webhook-secret': 'wrong' }), 'right'),
    (err: any) => err?.statusCode === 401
  );
});

test('a webhook with the right secret is accepted', () => {
  assert.doesNotThrow(() => assertWebhookSecret(webhookRequest({ 'x-webhook-secret': 'right' }), 'right'));
});

test('an unconfigured secret does not authenticate anything outside production', () => {
  // With no secret configured there is nothing to compare against, so the
  // request cannot be authenticated. Outside production the webhook is let
  // through with a loud warning (that is what keeps the local mock flow
  // working); in production it is a configuration error.
  assert.doesNotThrow(() => assertWebhookSecret(webhookRequest(), ''));
});

test('the legacy query parameter is accepted', () => {
  assert.doesNotThrow(() => assertWebhookSecret(webhookRequest({}, { token: 'right' }), 'right'));
});

test('a missing configuration fails closed in production', () => {
  const previous = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  try {
    assert.throws(
      () => assertWebhookSecret(webhookRequest(), ''),
      (err: any) => err?.statusCode === 503
    );
  } finally {
    if (previous === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previous;
  }
});

// ---------------------------------------------------------------------------
// PII minimisation
// ---------------------------------------------------------------------------

test('the phone fields are stripped from a stored webhook payload', () => {
  const sanitized = sanitizeRawPayload({
    from: '+919876543210',
    to: '+919876543211',
    caller: '+919876543210',
    callee: '+919876543211',
    CallStatus: 'completed',
    CallDuration: 42,
  });

  assert.equal(sanitized.from, undefined);
  assert.equal(sanitized.to, undefined);
  assert.equal(sanitized.caller, undefined);
  assert.equal(sanitized.callee, undefined);
  assert.equal(sanitized.CallStatus, 'completed');
  assert.equal(sanitized.CallDuration, 42);
});

test('a payload that is not an object is not stored at all', () => {
  assert.equal(sanitizeRawPayload(null), null);
  assert.equal(sanitizeRawPayload('nope'), null);
});