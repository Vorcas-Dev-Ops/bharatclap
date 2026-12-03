/**
 * The time-slot pricing rules.
 *
 * `evaluateTimeSlotRules` decides what a customer pays for a slot: a peak
 * surcharge, a discount, or nothing. It is a money path that runs on every
 * booking quote, so the rules that decide the amount are asserted here:
 *
 *   * what makes a rule eligible (status, validity window, weekday, city,
 *     category, subservice and the slot window itself),
 *   * how each pricing type turns into a charge,
 *   * the cap on a surcharge,
 *   * and the exclusivity rules -- an exclusive rule supersedes everything
 *     below it, and a non-stackable rule stops the stack.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  evaluateTimeSlotRules,
  type ITimeSlotRule,
} from '../src/services/ruleEvaluationService';

const rule = (overrides: Partial<ITimeSlotRule> = {}): ITimeSlotRule => ({
  _id: 'rule-1',
  ruleName: 'Evening peak',
  pricingType: 'FIXED_SURCHARGE',
  startTime: '18:00',
  endTime: '21:00',
  extraCharge: 100,
  priority: 10,
  isStackable: true,
  isExclusive: false,
  status: 'active',
  version: 1,
  isActive: true,
  ...overrides,
});

// A fixed weekday so the day-of-week rules do not depend on when the suite runs.
const MONDAY = new Date('2026-01-05T12:00:00.000Z');

test('an inactive rule is ignored', () => {
  const result = evaluateTimeSlotRules(
    [rule({ isActive: false })],
    { slotTime: '19:00', basePrice: 500, date: MONDAY }
  );

  assert.equal(result.appliedRules.length, 0);
  assert.equal(result.ignoredRules.length, 1);
  assert.equal(result.netSlotSurcharge, 0);
});

test('a draft rule is ignored', () => {
  const result = evaluateTimeSlotRules(
    [rule({ status: 'draft' })],
    { slotTime: '19:00', basePrice: 500, date: MONDAY }
  );

  assert.equal(result.appliedRules.length, 0);
  assert.equal(result.ignoredRules.length, 1);
});

test('a fixed surcharge adds its amount', () => {
  const result = evaluateTimeSlotRules(
    [rule({ extraCharge: 150 })],
    { slotTime: '19:00', basePrice: 500, date: MONDAY }
  );

  assert.equal(result.appliedRules.length, 1);
  assert.equal(result.totalExtraCharge, 150);
  assert.equal(result.totalDiscount, 0);
  assert.equal(result.netSlotSurcharge, 150);
  assert.equal(result.isPeak, true);
});

test('a percentage surcharge is a share of the base price', () => {
  const result = evaluateTimeSlotRules(
    [rule({ pricingType: 'PERCENTAGE_SURCHARGE', extraCharge: 10 })],
    { slotTime: '19:00', basePrice: 500, date: MONDAY }
  );

  assert.equal(result.appliedRules[0].chargeDelta, 50);
  assert.equal(result.netSlotSurcharge, 50);
});

test('a fixed discount reduces the price', () => {
  const result = evaluateTimeSlotRules(
    [rule({ pricingType: 'FIXED_DISCOUNT', extraCharge: 200 })],
    { slotTime: '19:00', basePrice: 500, date: MONDAY }
  );

  assert.equal(result.totalDiscount, 200);
  assert.equal(result.netSlotSurcharge, -200);
  assert.equal(result.isPeak, false);
});

test('a percentage discount reduces the price', () => {
  const result = evaluateTimeSlotRules(
    [rule({ pricingType: 'PERCENTAGE_DISCOUNT', extraCharge: 20 })],
    { slotTime: '19:00', basePrice: 500, date: MONDAY }
  );

  assert.equal(result.totalDiscount, 100);
  assert.equal(result.netSlotSurcharge, -100);
});

test('a surcharge never exceeds its cap', () => {
  const result = evaluateTimeSlotRules(
    [rule({ pricingType: 'PERCENTAGE_SURCHARGE', extraCharge: 50, maxExtraCharge: 100 })],
    { slotTime: '19:00', basePrice: 1000, date: MONDAY }
  );

  assert.equal(result.appliedRules[0].chargeDelta, 100);
  assert.equal(result.netSlotSurcharge, 100);
});

test('a slot outside the rule window is ignored', () => {
  const result = evaluateTimeSlotRules(
    [rule({ startTime: '18:00', endTime: '21:00' })],
    { slotTime: '10:00', basePrice: 500, date: MONDAY }
  );

  assert.equal(result.appliedRules.length, 0);
  assert.equal(result.ignoredRules.length, 1);
});

test('an overnight rule covers the slots on both sides of midnight', () => {
  const overnight = rule({ startTime: '22:00', endTime: '06:00' });

  const lateEvening = evaluateTimeSlotRules([overnight], { slotTime: '23:00', date: MONDAY });
  assert.equal(lateEvening.appliedRules.length, 1);

  const afterMidnight = evaluateTimeSlotRules([overnight], { slotTime: '02:00', date: MONDAY });
  assert.equal(afterMidnight.appliedRules.length, 1);

  const midday = evaluateTimeSlotRules([overnight], { slotTime: '12:00', date: MONDAY });
  assert.equal(midday.appliedRules.length, 0);
});

test('a slot range uses its start time', () => {
  const result = evaluateTimeSlotRules(
    [rule({ startTime: '18:00', endTime: '21:00' })],
    { slotTime: '19:00-20:00', date: MONDAY }
  );

  assert.equal(result.appliedRules.length, 1);
});

test('a rule for another weekday is ignored', () => {
  // 2026-01-05 is a Monday.
  const result = evaluateTimeSlotRules(
    [rule({ daysOfWeek: [2, 3, 4] })],
    { slotTime: '19:00', date: MONDAY }
  );

  assert.equal(result.appliedRules.length, 0);
  assert.equal(result.ignoredRules.length, 1);
});

test('a rule for another city is ignored', () => {
  const result = evaluateTimeSlotRules(
    [rule({ city: 'Mumbai' })],
    { slotTime: '19:00', city: 'Bengaluru', date: MONDAY }
  );

  assert.equal(result.appliedRules.length, 0);
});

test('a rule for another category is ignored', () => {
  const result = evaluateTimeSlotRules(
    [rule({ categoryId: 'cat-2' })],
    { slotTime: '19:00', categoryId: 'cat-1', date: MONDAY }
  );

  assert.equal(result.appliedRules.length, 0);
});

test('a rule that is not valid yet is ignored', () => {
  const result = evaluateTimeSlotRules(
    [rule({ validFrom: new Date('2026-06-01T00:00:00.000Z') })],
    { slotTime: '19:00', date: MONDAY }
  );

  assert.equal(result.appliedRules.length, 0);
});

test('an expired rule is ignored', () => {
  const result = evaluateTimeSlotRules(
    [rule({ validUntil: new Date('2025-06-01T00:00:00.000Z') })],
    { slotTime: '19:00', date: MONDAY }
  );

  assert.equal(result.appliedRules.length, 0);
});

test('an exclusive rule supersedes the rules below it', () => {
  const result = evaluateTimeSlotRules(
    [
      rule({ _id: 'stackable', ruleName: 'Stackable', priority: 5, extraCharge: 50 }),
      rule({ _id: 'exclusive', ruleName: 'Exclusive', priority: 20, isExclusive: true, extraCharge: 300 }),
    ],
    { slotTime: '19:00', basePrice: 500, date: MONDAY }
  );

  assert.equal(result.appliedRules.length, 1);
  assert.equal(result.appliedRules[0].ruleId, 'exclusive');
  assert.equal(result.netSlotSurcharge, 300);
  assert.equal(result.ignoredRules.length, 1);
  assert.match(result.ignoredRules[0].reason, /Superseded/);
});

test('a non-stackable rule stops the stack', () => {
  const result = evaluateTimeSlotRules(
    [
      rule({ _id: 'first', ruleName: 'First', priority: 20, isStackable: false, extraCharge: 100 }),
      rule({ _id: 'second', ruleName: 'Second', priority: 5, extraCharge: 50 }),
    ],
    { slotTime: '19:00', basePrice: 500, date: MONDAY }
  );

  assert.equal(result.appliedRules.length, 1);
  assert.equal(result.appliedRules[0].ruleId, 'first');
  assert.equal(result.netSlotSurcharge, 100);
});

test('stackable rules add up', () => {
  const result = evaluateTimeSlotRules(
    [
      rule({ _id: 'a', ruleName: 'A', priority: 20, extraCharge: 100 }),
      rule({ _id: 'b', ruleName: 'B', priority: 10, extraCharge: 50 }),
    ],
    { slotTime: '19:00', basePrice: 500, date: MONDAY }
  );

  assert.equal(result.appliedRules.length, 2);
  assert.equal(result.totalExtraCharge, 150);
  assert.equal(result.netSlotSurcharge, 150);
});

test('the higher priority rule is applied first', () => {
  const result = evaluateTimeSlotRules(
    [
      rule({ _id: 'low', ruleName: 'Low', priority: 1, extraCharge: 10 }),
      rule({ _id: 'high', ruleName: 'High', priority: 99, extraCharge: 20 }),
    ],
    { slotTime: '19:00', basePrice: 500, date: MONDAY }
  );

  assert.equal(result.appliedRules[0].ruleId, 'high');
});

test('a surcharge and a discount net out', () => {
  const result = evaluateTimeSlotRules(
    [
      rule({ _id: 'surcharge', ruleName: 'Surcharge', priority: 20, extraCharge: 300 }),
      rule({
        _id: 'discount',
        ruleName: 'Discount',
        priority: 10,
        pricingType: 'FIXED_DISCOUNT',
        extraCharge: 100,
      }),
    ],
    { slotTime: '19:00', basePrice: 500, date: MONDAY }
  );

  assert.equal(result.totalExtraCharge, 300);
  assert.equal(result.totalDiscount, 100);
  assert.equal(result.netSlotSurcharge, 200);
  assert.equal(result.isPeak, true);
});