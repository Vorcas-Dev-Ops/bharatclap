/**
 * The shared vocabularies — the suite that keeps them honest.
 *
 * Every list here is a CONTRACT with at least one other consumer: the
 * catalog validates the gender applicability, the booking service validates
 * the recurring frequency, the database CHECK constrains the address type and
 * the frontend renders all of them.
 *
 * The frontend cannot import this package (it is a CommonJS library with
 * express/pg dependencies and the Next.js edge middleware must not pull them
 * into the edge bundle), so the frontend MIRRORS these lists. The mirror is
 * checked against the same fixture this suite asserts — one file, two
 * consumers:
 *
 *   - when a list changes here, THIS suite fails first;
 *   - the fixture is regenerated, and only then does the frontend expectation
 *     move (frontend/lib/labels.test.mjs).
 *
 * It runs against the BUILT module on purpose: every service consumes
 * `shared/dist`, so a stale build must not be able to pass here.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  MONTH_LABELS,
  WEEKDAY_LABELS_MON_FIRST,
  WEEKDAY_LABELS_SUN_FIRST,
  PEAK_HOUR_LABELS,
  PEAK_HOUR_SLOTS,
} = require('../dist/constants/calendarLabels.js');
const { ADDRESS_TYPES, DEFAULT_ADDRESS_TYPE, isAddressType } = require('../dist/constants/addressTypes.js');
const {
  RECURRING_FREQUENCIES,
  RECURRING_PLAN_ACTIONS,
  isRecurringFrequency,
  isRecurringPlanAction,
} = require('../dist/constants/recurringPlans.js');
const {
  GENDER_APPLICABILITIES,
  PROVIDER_GENDERS,
  MALE_GENDER_ALIASES,
  FEMALE_GENDER_ALIASES,
  isGenderApplicability,
  matchingApplicabilities,
  normalizeProviderGender,
} = require('../dist/constants/gender.js');
const {
  PAYOUT_STATUSES,
  PROVIDER_SETTLEMENT_STATUSES,
  PAYOUT_TERMINAL_FAILURE_STATUSES,
  PAYOUT_IN_FLIGHT_STATUSES,
  PAYOUT_SETTLED_STATUSES,
  SETTLEMENT_PENDING_STATUSES,
  isPayoutTerminalFailure,
  isPayoutInFlight,
  isPayoutSettled,
  isPendingProviderSettlement,
} = require('../dist/constants/payoutStatus.js');
const {
  ACCOUNT_SUBJECT_TYPES,
  DEFAULT_ACCOUNT_SUBJECT_TYPE,
  OTP_PURPOSES,
  isOtpPurpose,
  isAccountSubjectType,
} = require('../dist/constants/accountTypes.js');
const {
  RECIPIENT_TYPES,
  DEFAULT_RECIPIENT_TYPE,
  isRecipientType,
} = require('../dist/constants/recipientTypes.js');
const {
  VOID_BOOKING_STATUSES,
  COMPLETED_BOOKING_STATUSES,
  PRE_ASSIGNMENT_BOOKING_STATUSES,
  RESCHEDULE_ELIGIBLE_BOOKING_STATUSES,
  isVoidBookingStatus,
  isPreAssignmentStatus,
  isRescheduleEligibleStatus,
} = require('../dist/constants/bookingStatus.js');

const VOCABULARIES = require('./fixtures/vocabularies.json');

// ─── The fixture (the shared half of the mirror) ────────────────────────────

test('the month labels match the fixture', () => {
  assert.deepEqual([...MONTH_LABELS], VOCABULARIES.monthLabels);
});

test('the weekday labels match the fixture', () => {
  assert.deepEqual([...WEEKDAY_LABELS_MON_FIRST], VOCABULARIES.weekdayLabelsMonFirst);
  assert.deepEqual([...WEEKDAY_LABELS_SUN_FIRST], VOCABULARIES.weekdayLabelsSunFirst);
});

test('the peak hour labels match the fixture', () => {
  assert.deepEqual([...PEAK_HOUR_LABELS], VOCABULARIES.peakHourLabels);
});

test('the address types match the fixture', () => {
  assert.deepEqual([...ADDRESS_TYPES], VOCABULARIES.addressTypes);
});

test('the recurring vocabularies match the fixture', () => {
  assert.deepEqual([...RECURRING_FREQUENCIES], VOCABULARIES.recurringFrequencies);
  assert.deepEqual([...RECURRING_PLAN_ACTIONS], VOCABULARIES.recurringPlanActions);
});

test('the gender applicabilities match the fixture', () => {
  assert.deepEqual([...GENDER_APPLICABILITIES], VOCABULARIES.genderApplicabilities);
});

test('the pending settlement statuses match the fixture', () => {
  assert.deepEqual([...SETTLEMENT_PENDING_STATUSES], VOCABULARIES.settlementPendingStatuses);
});

test('the OTP purposes match the fixture', () => {
  assert.deepEqual([...OTP_PURPOSES], VOCABULARIES.otpPurposes);
});

test('the account subject types match the fixture', () => {
  assert.deepEqual([...ACCOUNT_SUBJECT_TYPES], VOCABULARIES.accountSubjectTypes);
});

// ─── The invariants the callers rely on ─────────────────────────────────────

test('the two weekday orders hold the same seven days', () => {
  assert.deepEqual([...WEEKDAY_LABELS_MON_FIRST].sort(), [...WEEKDAY_LABELS_SUN_FIRST].sort());
  // Monday-first is the Sunday-first list rotated by one.
  assert.deepEqual(
    [...WEEKDAY_LABELS_MON_FIRST],
    [...WEEKDAY_LABELS_SUN_FIRST.slice(1), WEEKDAY_LABELS_SUN_FIRST[0]],
  );
});

test('every peak hour bucket has a matching slot', () => {
  assert.equal(PEAK_HOUR_LABELS.length, PEAK_HOUR_SLOTS.length);
  PEAK_HOUR_LABELS.forEach((label, index) => {
    const hour = PEAK_HOUR_SLOTS[index];
    assert.equal(label, `${hour % 12 === 0 ? 12 : hour % 12}${hour < 12 ? 'am' : 'pm'}`);
  });
});

test('the default address type is one of the address types', () => {
  assert.equal(isAddressType(DEFAULT_ADDRESS_TYPE), true);
  assert.equal(isAddressType('home'), false);
  assert.equal(isAddressType('Office'), false);
  assert.equal(isAddressType(null), false);
});

test('only the three recurring frequencies are accepted', () => {
  for (const frequency of RECURRING_FREQUENCIES) {
    assert.equal(isRecurringFrequency(frequency), true, `${frequency} is a frequency`);
  }
  for (const value of ['hourly', 'yearly', '', 'Daily', null, 7]) {
    assert.equal(isRecurringFrequency(value), false, `${value} is not a frequency`);
  }
});

test('only the three recurring plan actions are accepted', () => {
  for (const action of RECURRING_PLAN_ACTIONS) {
    assert.equal(isRecurringPlanAction(action), true, `${action} is an action`);
  }
  for (const value of ['delete', 'resume ', 'PAUSE', null]) {
    assert.equal(isRecurringPlanAction(value), false, `${value} is not an action`);
  }
});

test('only the three audiences are accepted', () => {
  for (const value of GENDER_APPLICABILITIES) {
    assert.equal(isGenderApplicability(value), true, `${value} is an audience`);
  }
  for (const value of ['male', 'female', 'Men', '', null]) {
    assert.equal(isGenderApplicability(value), false, `${value} is not an audience`);
  }
});

test('an audience matches itself and unisex', () => {
  assert.deepEqual(matchingApplicabilities('men'), ['men', 'unisex']);
  assert.deepEqual(matchingApplicabilities('women'), ['women', 'unisex']);
  assert.deepEqual(matchingApplicabilities('unisex'), ['unisex']);
});

test('a provider gender folds onto the matching axis', () => {
  for (const alias of MALE_GENDER_ALIASES) {
    assert.equal(normalizeProviderGender(alias), 'MALE', `${alias} means MALE`);
    assert.equal(normalizeProviderGender(alias.toLowerCase()), 'MALE', `${alias} is case-insensitive`);
  }
  for (const alias of FEMALE_GENDER_ALIASES) {
    assert.equal(normalizeProviderGender(alias), 'FEMALE', `${alias} means FEMALE`);
    assert.equal(normalizeProviderGender(alias.toLowerCase()), 'FEMALE', `${alias} is case-insensitive`);
  }
  assert.equal(normalizeProviderGender('  male  '), 'MALE', 'surrounding space is trimmed');
});

test('an absent or unknown provider gender means ANY', () => {
  for (const value of [undefined, null, '', 'other', 'unknown', '  ']) {
    assert.equal(normalizeProviderGender(value), 'ANY', `${value} means ANY`);
  }
});

test('the provider gender axis is exactly the three values', () => {
  assert.deepEqual([...PROVIDER_GENDERS], ['MALE', 'FEMALE', 'ANY']);
});

// ─── The payout / settlement axis ──────────────────────────────────────────

test('the payout statuses are exactly the ones the schema allows', () => {
  assert.deepEqual(
    [...PAYOUT_STATUSES].sort(),
    ['approved', 'completed', 'failed', 'paid', 'pending', 'processing', 'rejected', 'reversed'],
  );
});

test('every payout status is a settlement status or a payout-only one', () => {
  const settlements = new Set(PROVIDER_SETTLEMENT_STATUSES);
  assert.equal(settlements.has('pending'), false);
  assert.equal(settlements.has('approved'), false);
  assert.equal(settlements.has('completed'), false);
  for (const status of PAYOUT_STATUSES) {
    assert.equal(typeof status, 'string');
  }
});

test('the payout groupings do not overlap', () => {
  const inFlight = new Set(PAYOUT_IN_FLIGHT_STATUSES);
  const settled = new Set(PAYOUT_SETTLED_STATUSES);
  const failed = new Set(PAYOUT_TERMINAL_FAILURE_STATUSES);
  for (const status of inFlight) {
    assert.equal(settled.has(status), false, `${status} is both in flight and settled`);
    assert.equal(failed.has(status), false, `${status} is both in flight and failed`);
  }
  for (const status of settled) {
    assert.equal(failed.has(status), false, `${status} is both settled and failed`);
  }
});

test('the payout groupings classify exactly like the raw lists', () => {
  for (const status of PAYOUT_STATUSES) {
    assert.equal(isPayoutInFlight(status), PAYOUT_IN_FLIGHT_STATUSES.includes(status));
    assert.equal(isPayoutSettled(status), PAYOUT_SETTLED_STATUSES.includes(status));
    assert.equal(isPayoutTerminalFailure(status), PAYOUT_TERMINAL_FAILURE_STATUSES.includes(status));
  }
  assert.equal(isPayoutInFlight('PENDING'), false);
  assert.equal(isPayoutTerminalFailure(null), false);
});

test('a pending provider settlement is one of the three waiting statuses', () => {
  for (const status of SETTLEMENT_PENDING_STATUSES) {
    assert.equal(isPendingProviderSettlement(status), true, `${status} is pending`);
  }
  assert.equal(isPendingProviderSettlement('paid'), false);
  assert.equal(isPendingProviderSettlement('cod_pending'), false);
});

// ─── The account / OTP axis ────────────────────────────────────────────────

test('only the four OTP purposes are accepted', () => {
  for (const purpose of OTP_PURPOSES) {
    assert.equal(isOtpPurpose(purpose), true, `${purpose} is a purpose`);
  }
  for (const value of ['login', 'LOGIN ', 'DELETE', '', null, 7]) {
    assert.equal(isOtpPurpose(value), false, `${value} is not a purpose`);
  }
});

test('only the two account subject types are accepted', () => {
  for (const type of ACCOUNT_SUBJECT_TYPES) {
    assert.equal(isAccountSubjectType(type), true, `${type} is a subject type`);
  }
  for (const value of ['customer', 'PROVIDER ', 'ADMIN', '', null]) {
    assert.equal(isAccountSubjectType(value), false, `${value} is not a subject type`);
  }
});

test('the default account subject type is one of the subject types', () => {
  assert.equal(isAccountSubjectType(DEFAULT_ACCOUNT_SUBJECT_TYPE), true);
  assert.equal(DEFAULT_ACCOUNT_SUBJECT_TYPE, 'CUSTOMER');
});

// ─── The notification recipient axis ───────────────────────────────────────

test('the recipient types are exactly the ones the schema allows', () => {
  // migrations/006_notification.sql: recipient_type IN
  // ('customer', 'provider', 'admin'), so a fourth name can never be written.
  assert.deepEqual([...RECIPIENT_TYPES], ['customer', 'provider', 'admin']);
});

test('only the three recipient types are accepted', () => {
  for (const type of RECIPIENT_TYPES) {
    assert.equal(isRecipientType(type), true, `${type} is a recipient type`);
  }
  for (const value of ['Customer', 'partner', 'super_admin', '', null, 3]) {
    assert.equal(isRecipientType(value), false, `${value} is not a recipient type`);
  }
});

test('the default recipient type is the one the column defaults to', () => {
  assert.equal(DEFAULT_RECIPIENT_TYPE, 'customer');
  assert.equal(isRecipientType(DEFAULT_RECIPIENT_TYPE), true);
});

// ─── The booking status groups ─────────────────────────────────────────────

test('a reschedulable booking is one that has not started', () => {
  assert.deepEqual([...RESCHEDULE_ELIGIBLE_BOOKING_STATUSES], ['pending', 'provider_searching', 'accepted']);
  for (const status of RESCHEDULE_ELIGIBLE_BOOKING_STATUSES) {
    assert.equal(isRescheduleEligibleStatus(status), true, `${status} can be rescheduled`);
  }
  // On the way / arrived / finished all close the gate.
  for (const status of ['on_the_way', 'arrived', 'in_progress', 'completed', 'cancelled', '', null]) {
    assert.equal(isRescheduleEligibleStatus(status), false, `${status} cannot be rescheduled`);
  }
});

test('a pre-assignment booking is one that never got a partner', () => {
  assert.deepEqual(
    [...PRE_ASSIGNMENT_BOOKING_STATUSES],
    ['pending', 'provider_searching', 'unassigned_timeout', 'no_availability'],
  );
  for (const status of PRE_ASSIGNMENT_BOOKING_STATUSES) {
    assert.equal(isPreAssignmentStatus(status), true, `${status} is pre-assignment`);
  }
  for (const status of ['assigned', 'accepted', 'completed', 'expired', '', null]) {
    assert.equal(isPreAssignmentStatus(status), false, `${status} is not pre-assignment`);
  }
});

test('the booking groups stay distinct', () => {
  const completed = new Set(COMPLETED_BOOKING_STATUSES);
  const voids = new Set(VOID_BOOKING_STATUSES);
  const preAssignment = new Set(PRE_ASSIGNMENT_BOOKING_STATUSES);
  assert.deepEqual([...completed].filter((s) => voids.has(s)), []);
  assert.deepEqual([...preAssignment].filter((s) => completed.has(s) || voids.has(s)), []);
  // The gates agree with the raw lists.
  for (const status of VOID_BOOKING_STATUSES) {
    assert.equal(isVoidBookingStatus(status), true);
  }
  assert.equal(isVoidBookingStatus('completed'), false);
  assert.equal(isVoidBookingStatus(undefined), false);
});