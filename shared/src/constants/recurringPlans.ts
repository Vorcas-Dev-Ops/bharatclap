/**
 * The recurring-plan vocabularies.
 *
 * The frequency is what a plan schedules on; the actions are the lifecycle
 * transitions a plan supports. The actions are also the POST suffixes of the
 * recurring-plan routes (`/recurring-plans/:id/pause`), so the vocabulary and
 * the API surface cannot drift apart.
 */
export const RECURRING_FREQUENCIES = ['daily', 'weekly', 'monthly'] as const;
export type RecurringFrequency = (typeof RECURRING_FREQUENCIES)[number];

export const RECURRING_PLAN_ACTIONS = ['pause', 'resume', 'cancel'] as const;
export type RecurringPlanAction = (typeof RECURRING_PLAN_ACTIONS)[number];

export const isRecurringFrequency = (value: unknown): value is RecurringFrequency =>
  typeof value === 'string' && (RECURRING_FREQUENCIES as readonly string[]).includes(value);

export const isRecurringPlanAction = (value: unknown): value is RecurringPlanAction =>
  typeof value === 'string' && (RECURRING_PLAN_ACTIONS as readonly string[]).includes(value);