import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
  MONTH_LABELS,
  WEEKDAY_LABELS_MON_FIRST,
  WEEKDAY_LABELS_SUN_FIRST,
  PEAK_HOUR_LABELS,
  ADDRESS_TYPES,
  RECURRING_FREQUENCIES,
  RECURRING_PLAN_ACTIONS,
  GENDER_APPLICABILITIES,
  SETTLEMENT_PENDING_STATUSES,
  OTP_PURPOSES,
  ACCOUNT_SUBJECT_TYPES,
  DEFAULT_ACCOUNT_SUBJECT_TYPE,
  OTP_PURPOSE_OPTIONS,
} from './labels.ts';

/**
 * The vocabularies the canonical shared package (`@bharatclap/shared`) owns.
 *
 * This is the very same file the shared suite asserts the lists against
 * (shared/tests/fixtures/vocabularies.json). The frontend CI job does not
 * build `shared/`, so the fixture is read from disk instead of imported:
 * one file, two consumers. When a list changes, the shared suite fails first
 * and the fixture is regenerated; only then does the expectation below move.
 */
const VOCABULARIES = JSON.parse(
  readFileSync(
    new URL('../../shared/tests/fixtures/vocabularies.json', import.meta.url),
    'utf8'
  )
);

/**
 * The mirror has to be exact: a label the backend emits but the chart does
 * not know renders as an empty column, and a label the chart invents renders
 * a column the API never fills.
 */
test('the mirrored month labels match the canonical list', () => {
  assert.deepEqual([...MONTH_LABELS], VOCABULARIES.monthLabels);
});

test('the mirrored weekday labels match the canonical lists', () => {
  assert.deepEqual([...WEEKDAY_LABELS_MON_FIRST], VOCABULARIES.weekdayLabelsMonFirst);
  assert.deepEqual([...WEEKDAY_LABELS_SUN_FIRST], VOCABULARIES.weekdayLabelsSunFirst);
});

test('the mirrored peak hour labels match the canonical list', () => {
  assert.deepEqual([...PEAK_HOUR_LABELS], VOCABULARIES.peakHourLabels);
});

test('the mirrored address types match the canonical list', () => {
  assert.deepEqual([...ADDRESS_TYPES], VOCABULARIES.addressTypes);
});

test('the mirrored recurring vocabularies match the canonical lists', () => {
  assert.deepEqual([...RECURRING_FREQUENCIES], VOCABULARIES.recurringFrequencies);
  assert.deepEqual([...RECURRING_PLAN_ACTIONS], VOCABULARIES.recurringPlanActions);
});

test('the mirrored gender applicabilities match the canonical list', () => {
  assert.deepEqual([...GENDER_APPLICABILITIES], VOCABULARIES.genderApplicabilities);
});

test('the mirrored pending settlement statuses match the canonical list', () => {
  assert.deepEqual([...SETTLEMENT_PENDING_STATUSES], VOCABULARIES.settlementPendingStatuses);
});

test('the mirrored OTP purposes match the canonical list', () => {
  assert.deepEqual([...OTP_PURPOSES], VOCABULARIES.otpPurposes);
});

test('the mirrored account subject types match the canonical list', () => {
  assert.deepEqual([...ACCOUNT_SUBJECT_TYPES], VOCABULARIES.accountSubjectTypes);
  assert.equal(ACCOUNT_SUBJECT_TYPES.includes(DEFAULT_ACCOUNT_SUBJECT_TYPE), true);
});

test('every OTP purpose has exactly one option label', () => {
  assert.deepEqual(
    OTP_PURPOSE_OPTIONS.map((option) => option.value),
    [...OTP_PURPOSES]
  );
});

test('the two weekday orders hold the same seven days', () => {
  assert.deepEqual([...WEEKDAY_LABELS_MON_FIRST].sort(), [...WEEKDAY_LABELS_SUN_FIRST].sort());
});