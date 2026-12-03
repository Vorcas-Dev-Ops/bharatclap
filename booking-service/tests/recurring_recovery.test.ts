/**
 * recurring_recovery.test.ts
 *
 * Crash-safe contract for the recurring booking worker. These tests lock the
 * invariants the plan calls out:
 *
 *   1. Registration uses `ON CONFLICT (plan_id, scheduled_for) DO NOTHING`,
 *      so a duplicate tick/restart/replica cannot create a second run (and
 *      therefore a second booking) for the same occurrence.
 *   2. Claim uses `FOR UPDATE SKIP LOCKED`, so two workers running at the
 *      same time receive disjoint rows and never both fulfil the same run.
 *   3. Lease recovery flips a stuck PROCESSING row (whose `locked_until` is
 *      past) back to retryable FAILED with `next_retry_at = NOW()`, so a
 *      crashed worker's claim does not strand the occurrence.
 *   4. Fulfilment is idempotent via a stable key (`recur:<planId>:<ISO>`),
 *      and an existing booking replayed back through the createBookingSet
 *      error path is recorded CREATED — never a second booking.
 *   5. Occurrences older than the catch-up grace window are SKIPPED, so a
 *      restart after downtime does not fire a burst of stale bookings.
 *   6. A computed price above `max_authorized_price` is HELD as
 *      AWAITING_PRICE_APPROVAL and never auto-booked. A per-occurrence
 *      approval (`price_approved_for_occurrence`, migration 063) releases
 *      exactly that run — never the plan's permanent cap.
 *
 * We mock `getDb()` and `withTransaction()` at their module boundaries and
 * capture the SQL the worker emits. That is enough to assert on the contract
 * without needing a live Postgres (the DB-level behaviours themselves were
 * verified separately via a psql smoke script).
 */

const captured: string[] = [];
const client: any = {
  query: jest.fn(async (sql: string, _params?: any[]): Promise<any> => {
    captured.push(String(sql));
    return { rows: [], rowCount: 0 };
  }),
  release: jest.fn(),
};
const pool: any = {
  connect: jest.fn(async () => client),
  query: jest.fn(async (sql: string, params?: any[]): Promise<any> => {
    captured.push(String(sql));
    return { rows: [], rowCount: 0 };
  }),
};

jest.mock('../src/config/db', () => ({
  __esModule: true,
  default: pool,
  getDb: jest.fn(() => pool),
}));

jest.mock('@bharatclap/shared', () => ({
  __esModule: true,
  withTransaction: jest.fn(async (_p: any, fn: (c: any) => Promise<any>) => fn(client)),
}));

// Silence network/DB side effects while still exercising the worker's logic.
jest.mock('../src/utils/internalApi', () => ({
  __esModule: true,
  getCatalogBatch: jest.fn(async () => ({ subservices: [] })),
  sendNotification: jest.fn(async () => undefined),
  sendAdminNotification: jest.fn(async () => undefined),
  sendProviderNotification: jest.fn(async () => undefined),
}));

// createBookingSet is asserted directly in the "replay returns existing"
// scenario, and stubbed to succeed otherwise.
const createBookingSetMock: jest.Mock = jest.fn(async (_input: any): Promise<any> => ({
  order: { id: 'order-1' },
  bookings: [{ id: 'booking-1', booking_id: 'B1' }],
}));
jest.mock('../src/services/bookingCreationService', () => ({
  __esModule: true,
  createBookingSet: (input: any) => createBookingSetMock(input),
  BookingCreationError: class BookingCreationError extends Error {
    status: number;
    payload: any;
    constructor(msg: string, status: number, payload?: any) {
      super(msg);
      this.status = status;
      this.payload = payload;
    }
  },
}));

jest.mock('../src/services/pricingEngine', () => ({
  __esModule: true,
  pricingEngine: { calculateQuote: jest.fn(async () => ({ final_total: 0 })) },
}));

import {
  RecurringPlanRepository,
} from '../src/repositories/recurringPlanRepository';
import { processRecurringOccurrences } from '../src/services/recurringBookingWorker';

type RunRow = {
  id: string;
  plan_id: string;
  scheduled_for: Date;
  status: string;
  attempt_count: number;
  locked_until: Date | null;
};

const isoDayAhead = () => new Date(Date.now() + 24 * 3600_000);
const nowMinusHours = (h: number) => new Date(Date.now() - h * 3600_000);

const basePlan = (over: Record<string, any> = {}) => ({
  id: 'plan-1',
  user_id: 'user-1',
  subservice_id: 'sub-1',
  address_id: 'addr-1',
  frequency: 'daily',
  days_of_week: null,
  day_of_month: null,
  time_of_day: '09:00',
  timezone: 'Asia/Kolkata',
  start_date: '2026-01-01',
  end_date: null,
  total_occurrences: null,
  occurrences_done: 0,
  payment_method: 'cod',
  max_authorized_price: null,
  status: 'active',
  next_run_at: new Date(Date.now() - 1000), // due now
  last_run_at: null,
  created_at: new Date(),
  updated_at: new Date(),
  ...over,
});

beforeEach(() => {
  captured.length = 0;
  // COD is disabled by default (the production policy). Tests that exercise the
  // recurring LEDGER MECHANICS (fulfilment / idempotency / price guard) opt in
  // to the rollback switch inline; the dedicated COD-disabled tests run with it
  // unset. This keeps every existing assertion testing exactly what it always
  // tested — nothing is weakened, the COD decision is simply made explicit.
  delete process.env.ALLOW_COD_NEW_BOOKINGS;
  createBookingSetMock.mockClear();
  (client.query as jest.Mock).mockClear();
  (pool.query as jest.Mock).mockClear();
  jest.restoreAllMocks();
});

describe('recurring worker registration contract', () => {
  it('enqueues each occurrence with ON CONFLICT (plan_id, scheduled_for) DO NOTHING', async () => {
    // Exactly one due plan; then advance to "no more due" so we don't loop.
    let firstCall = true;
    jest.spyOn(RecurringPlanRepository, 'getDuePlans').mockImplementation(async () => {
      if (firstCall) { firstCall = false; return [basePlan()]; }
      return [];
    });
    client.query.mockImplementation(async (sql: string) => {
      captured.push(String(sql));
      if (/FROM booking\.recurring_plans/.test(sql) && /FOR UPDATE/.test(sql)) {
        return { rows: [basePlan()], rowCount: 1 };
      }
      return { rows: [], rowCount: 1 };
    });

    await processRecurringOccurrences();

    const insert = captured.find((s) => /INSERT INTO booking\.recurring_runs/.test(s));
    expect(insert).toBeDefined();
    expect(insert!).toMatch(/ON CONFLICT \(plan_id, scheduled_for\) DO NOTHING/);

    const advance = captured.find((s) => /UPDATE booking\.recurring_plans/.test(s));
    expect(advance).toBeDefined();
  });

  it('locks the plan FOR UPDATE inside the registration txn so a second replica cannot double-advance', async () => {
    let fired = false;
    jest.spyOn(RecurringPlanRepository, 'getDuePlans').mockImplementation(async () => {
      if (fired) return [];
      fired = true;
      return [basePlan()];
    });
    client.query.mockImplementation(async (sql: string) => {
      captured.push(String(sql));
      if (/SELECT \* FROM booking\.recurring_plans/.test(sql) && /FOR UPDATE/.test(sql)) {
        return { rows: [basePlan()], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    });
    await processRecurringOccurrences();
    const lock = captured.find((s) => /SELECT \* FROM booking\.recurring_plans/.test(s));
    expect(lock).toBeDefined();
    expect(lock!).toMatch(/FOR UPDATE/);
  });
});

describe('recurring worker claim + recovery contract', () => {
  it('claims due PENDING/FAILED runs FOR UPDATE SKIP LOCKED (disjoint across replicas)', async () => {
    jest.spyOn(RecurringPlanRepository, 'getDuePlans').mockResolvedValue([]);
    client.query.mockImplementation(async (sql: string) => {
      captured.push(String(sql));
      if (/SELECT id, plan_id, scheduled_for, attempt_count/.test(sql)) {
        return { rows: [], rowCount: 0 };
      }
      return { rows: [], rowCount: 0 };
    });
    await processRecurringOccurrences();
    const claim = captured.find((s) => /SELECT id, plan_id, scheduled_for, attempt_count/.test(s));
    expect(claim).toBeDefined();
    expect(claim!).toMatch(/FOR UPDATE SKIP LOCKED/);
    expect(claim!).toMatch(/status IN \('PENDING', 'FAILED'\)/);
  });

  it('flips PROCESSING rows whose lease expired back to retryable FAILED', async () => {
    jest.spyOn(RecurringPlanRepository, 'getDuePlans').mockResolvedValue([]);
    pool.query.mockImplementation(async (sql: string) => {
      captured.push(String(sql));
      return { rows: [{ id: 'run-old' }], rowCount: 1 };
    });
    await processRecurringOccurrences();
    const recover = captured.find((s) => /SET status = 'FAILED'/.test(s) && /locked_until < NOW\(\)/.test(s));
    expect(recover).toBeDefined();
    expect(recover!).toMatch(/status = 'PROCESSING'/);
    expect(recover!).toMatch(/next_retry_at = NOW\(\)/);
  });
});

describe('recurring fulfil: idempotency, missed window, price guard', () => {
  const claimOneRun = (run: RunRow) => {
    client.query.mockImplementation(async (sql: string) => {
      captured.push(String(sql));
      if (/SELECT \* FROM booking\.recurring_plans/.test(sql) && /FOR UPDATE/.test(sql)) {
        return { rows: [], rowCount: 0 };
      }
      if (/SELECT id, plan_id, scheduled_for, attempt_count/.test(sql)) {
        return { rows: [run], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    });
    pool.query.mockImplementation(async (sql: string) => {
      captured.push(String(sql));
      return { rows: [], rowCount: 0 };
    });
    jest.spyOn(RecurringPlanRepository, 'getDuePlans').mockResolvedValue([]);
  };

  it('keys each fulfilment with a stable recur:<planId>:<ISO> idempotency token', async () => {
    process.env.ALLOW_COD_NEW_BOOKINGS = 'true'; // this test is about ledger mechanics, not COD policy
    const scheduledFor = nowMinusHours(0.5);
    claimOneRun({
      id: 'run-a', plan_id: 'plan-1', scheduled_for: scheduledFor,
      status: 'PENDING', attempt_count: 1, locked_until: null,
    });
    jest.spyOn(RecurringPlanRepository, 'findById').mockResolvedValue(basePlan({
      next_run_at: isoDayAhead(),
    }));
    await processRecurringOccurrences();
    expect(createBookingSetMock).toHaveBeenCalled();
    const call = createBookingSetMock.mock.calls[0][0];
    expect(call.idempotencyKey).toBe(`recur:plan-1:${scheduledFor.toISOString()}`);
    expect(call.recurring_plan_id).toBe('plan-1');
  });

  it('SKIPS an occurrence older than the catch-up grace window instead of firing a stale burst', async () => {
    claimOneRun({
      id: 'run-stale', plan_id: 'plan-1', scheduled_for: nowMinusHours(24),
      status: 'PENDING', attempt_count: 1, locked_until: null,
    });
    jest.spyOn(RecurringPlanRepository, 'findById').mockResolvedValue(basePlan());
    await processRecurringOccurrences();
    expect(createBookingSetMock).not.toHaveBeenCalled();
    const markSkip = captured.find(
      (s) => /UPDATE booking\.recurring_runs/.test(s) && /SET status = \$2/.test(s)
    );
    expect(markSkip).toBeDefined();
  });

  it('does NOT auto-book an occurrence whose computed price exceeds max_authorized_price', async () => {
    process.env.ALLOW_COD_NEW_BOOKINGS = 'true'; // keep testing the price guard, not the COD pause
    claimOneRun({
      id: 'run-price', plan_id: 'plan-1', scheduled_for: nowMinusHours(0.5),
      status: 'PENDING', attempt_count: 1, locked_until: null,
    });
    jest.spyOn(RecurringPlanRepository, 'findById').mockResolvedValue(basePlan({
      max_authorized_price: '100.00',
    }));
    // Make catalog + pricing engine agree on a price that jumps past the cap.
    const { getCatalogBatch } = require('../src/utils/internalApi');
    getCatalogBatch.mockResolvedValueOnce({ subservices: [{ _id: 'sub-1', base_price: 500, duration_minutes: 60 }] });
    const { pricingEngine } = require('../src/services/pricingEngine');
    pricingEngine.calculateQuote.mockResolvedValueOnce({ final_total: 500 });

    await processRecurringOccurrences();
    expect(createBookingSetMock).not.toHaveBeenCalled();
  });

  it('treats a BookingCreationError(201, bookings:[..]) replay as an already-CREATED run', async () => {
    process.env.ALLOW_COD_NEW_BOOKINGS = 'true'; // replay/ledger mechanics, not COD policy
    const { BookingCreationError } = require('../src/services/bookingCreationService');
    claimOneRun({
      id: 'run-replay', plan_id: 'plan-1', scheduled_for: nowMinusHours(0.5),
      status: 'PENDING', attempt_count: 1, locked_until: null,
    });
    jest.spyOn(RecurringPlanRepository, 'findById').mockResolvedValue(basePlan());
    createBookingSetMock.mockRejectedValueOnce(new BookingCreationError(
      'replay', 201, { bookings: [{ id: 'existing-booking' }] }
    ));
    await processRecurringOccurrences();
    const markCreated = captured.find(
      (s) => /UPDATE booking\.recurring_runs/.test(s)
    );
    expect(markCreated).toBeDefined();
    // Only one call — no second attempt.
    expect(createBookingSetMock).toHaveBeenCalledTimes(1);
  });
});

// ────────────────────────────────────────────────────────────────────
// Blocker 2/3 + P1 permanent-failure + quote-expiry sweep.
// ────────────────────────────────────────────────────────────────────
describe('recurring worker Blocker 2/3 + P1 corrections', () => {
  const claimOneRun = (run: any) => {
    client.query.mockImplementation(async (sql: string) => {
      captured.push(String(sql));
      if (/SELECT \* FROM booking\.recurring_plans/.test(sql) && /FOR UPDATE/.test(sql)) {
        return { rows: [], rowCount: 0 };
      }
      if (/SELECT id, plan_id, scheduled_for, attempt_count/.test(sql)) {
        return { rows: [run], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    });
    pool.query.mockImplementation(async (sql: string) => {
      captured.push(String(sql));
      return { rows: [], rowCount: 0 };
    });
    jest.spyOn(RecurringPlanRepository, 'getDuePlans').mockResolvedValue([]);
  };

  it('Blocker 2: registration advances occurrences_scheduled (not occurrences_done)', async () => {
    let fired = false;
    jest.spyOn(RecurringPlanRepository, 'getDuePlans').mockImplementation(async () => {
      if (fired) return [];
      fired = true;
      return [basePlan({ occurrences_scheduled: 0, occurrences_done: 0, total_occurrences: 5 })];
    });
    client.query.mockImplementation(async (sql: string) => {
      captured.push(String(sql));
      if (/FROM booking\.recurring_plans[\s\S]*FOR UPDATE/.test(sql)) {
        return { rows: [basePlan({ occurrences_scheduled: 0, occurrences_done: 0, total_occurrences: 5 })], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    });
    await processRecurringOccurrences();
    const advance = captured.find(
      (s) => /UPDATE booking\.recurring_plans/.test(s) && /occurrences_scheduled = \$/.test(s)
    );
    expect(advance).toBeDefined();
    // And crucially the plan UPDATE at registration does NOT bump occurrences_done.
    expect(advance!).not.toMatch(/occurrences_done = occurrences_done \+ 1/);
    expect(advance!).not.toMatch(/occurrences_done = \$/);
  });

  it('Blocker 2: markRun(CREATED) bumps occurrences_done with the done<scheduled guard', async () => {
    process.env.ALLOW_COD_NEW_BOOKINGS = 'true'; // occurrences_done mechanics, not COD policy
    claimOneRun({
      id: 'run-done', plan_id: 'plan-1', scheduled_for: nowMinusHours(0.5),
      status: 'PENDING', attempt_count: 1, locked_until: null,
    });
    jest.spyOn(RecurringPlanRepository, 'findById').mockResolvedValue(basePlan());
    await processRecurringOccurrences();
    const bump = captured.find(
      (s) => /UPDATE booking\.recurring_plans/.test(s) && /occurrences_done = occurrences_done \+ 1/.test(s)
    );
    expect(bump).toBeDefined();
    expect(bump!).toMatch(/occurrences_done < occurrences_scheduled/);
  });

  it('Blocker 2: reconcile pass reopens a completed plan whose runs are still open', async () => {
    jest.spyOn(RecurringPlanRepository, 'getDuePlans').mockResolvedValue([]);
    await processRecurringOccurrences();
    const reconcile = captured.find(
      (s) => /UPDATE booking\.recurring_plans p/.test(s) &&
             /status = 'completed'/.test(s) &&
             /NOT IN \('CREATED', 'SKIPPED'\)/.test(s)
    );
    expect(reconcile).toBeDefined();
    expect(reconcile!).toMatch(/SET status = 'active'/);
  });

  it('Blocker 3: price-exceeds-authorization parks the run as AWAITING_PRICE_APPROVAL (not SKIPPED)', async () => {
    process.env.ALLOW_COD_NEW_BOOKINGS = 'true'; // keep exercising the price guard, not the COD pause
    claimOneRun({
      id: 'run-await', plan_id: 'plan-1', scheduled_for: nowMinusHours(0.5),
      status: 'PENDING', attempt_count: 1, locked_until: null,
    });
    jest.spyOn(RecurringPlanRepository, 'findById').mockResolvedValue(basePlan({
      max_authorized_price: '100.00',
    }));
    const { getCatalogBatch } = require('../src/utils/internalApi');
    getCatalogBatch.mockResolvedValueOnce({ subservices: [{ _id: 'sub-1', base_price: 500, duration_minutes: 60 }] });
    const { pricingEngine } = require('../src/services/pricingEngine');
    pricingEngine.calculateQuote.mockResolvedValueOnce({ final_total: 500 });
    await processRecurringOccurrences();
    // The update parameter for status must be 'AWAITING_PRICE_APPROVAL'.
    const statusUpdate = client.query.mock.calls.find(
      (call: any[]) => /UPDATE booking\.recurring_runs/.test(String(call[0])) && call[1]?.[1] === 'AWAITING_PRICE_APPROVAL'
    );
    expect(statusUpdate).toBeDefined();
    // computed_price is carried through (param index 6).
    expect(Number(statusUpdate![1][6])).toBe(500);
    // Reason tag identifies the hold.
    expect(statusUpdate![1][3]).toBe('price_exceeds_authorization');
  });

  it('Blocker 3 follow-up: a per-occurrence approval releases ONLY that run past the price guard', async () => {
    process.env.ALLOW_COD_NEW_BOOKINGS = 'true'; // price-guard release mechanics, not COD policy
    claimOneRun({
      id: 'run-released', plan_id: 'plan-1', scheduled_for: nowMinusHours(0.5),
      status: 'PENDING', attempt_count: 1, locked_until: null,
      price_approved_for_occurrence: true,
    });
    jest.spyOn(RecurringPlanRepository, 'findById').mockResolvedValue(basePlan({
      max_authorized_price: '100.00',
    }));
    await processRecurringOccurrences();
    // The claim SELECT must fetch the per-occurrence flag (migration 063).
    expect(captured.some((s) => /attempt_count, max_attempts, price_approved_for_occurrence/.test(s))).toBe(true);
    // Guard bypassed for THIS run only — booking proceeds despite price > cap.
    expect(createBookingSetMock).toHaveBeenCalled();
    // The worker never rewrites the plan's permanent cap.
    expect(captured.some((s) => /UPDATE booking\.recurring_plans/.test(s) && /max_authorized_price/.test(s))).toBe(false);
  });

  it('P1 permanent-failure: attempt_count > max_attempts terminal-SKIPs with reason=permanent_failure', async () => {
    claimOneRun({
      id: 'run-poison', plan_id: 'plan-1', scheduled_for: nowMinusHours(0.5),
      status: 'PENDING', attempt_count: 9, max_attempts: 8, locked_until: null,
    });
    jest.spyOn(RecurringPlanRepository, 'findById').mockResolvedValue(basePlan());
    await processRecurringOccurrences();
    // createBookingSet must NOT have been called (short-circuit at cap check).
    expect(createBookingSetMock).not.toHaveBeenCalled();
    const statusUpdate = client.query.mock.calls.find(
      (call: any[]) => /UPDATE booking\.recurring_runs/.test(String(call[0])) && call[1]?.[3] === 'permanent_failure'
    );
    expect(statusUpdate).toBeDefined();
    expect(statusUpdate![1][1]).toBe('SKIPPED');
  });

  it('P1 quote-expiry sweep: expireStaleQuotes runs at the top of every tick', async () => {
    const { BookingAmendmentRepository } = require('../src/repositories/bookingAmendmentRepository');
    const spy = jest.spyOn(BookingAmendmentRepository, 'expireStaleQuotes').mockResolvedValue(0);
    jest.spyOn(RecurringPlanRepository, 'getDuePlans').mockResolvedValue([]);
    await processRecurringOccurrences();
    expect(spy).toHaveBeenCalled();
  });
});

describe('COD-disabled policy: the worker pauses a COD plan instead of renewing it (D1)', () => {
  // Reuse the same claim plumbing as the mechanic tests: a single run is
  // claimed, then RecurringPlanRepository.findById returns the plan row.
  const claimOneRun = (run: RunRow) => {
    client.query.mockImplementation(async (sql: string) => {
      captured.push(String(sql));
      if (/SELECT \* FROM booking\.recurring_plans/.test(sql) && /FOR UPDATE/.test(sql)) {
        return { rows: [], rowCount: 0 };
      }
      if (/SELECT id, plan_id, scheduled_for, attempt_count/.test(sql)) {
        return { rows: [run], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    });
    pool.query.mockImplementation(async (sql: string) => {
      captured.push(String(sql));
      return { rows: [], rowCount: 0 };
    });
    jest.spyOn(RecurringPlanRepository, 'getDuePlans').mockResolvedValue([]);
  };

  it('pauses the plan, marks the run SKIPPED (cod_disabled_plan_paused), does NOT book, does NOT bump occurrences_done', async () => {
    // Policy is COD-disabled by default; beforeEach() cleared the rollback flag.
    expect(process.env.ALLOW_COD_NEW_BOOKINGS).toBeUndefined();

    claimOneRun({
      id: 'run-cod-pause', plan_id: 'plan-1', scheduled_for: nowMinusHours(0.5),
      status: 'PENDING', attempt_count: 1, locked_until: null,
    });
    jest.spyOn(RecurringPlanRepository, 'findById').mockResolvedValue(
      basePlan({ payment_method: 'cod', status: 'active' }) as any
    );

    await processRecurringOccurrences();

    // (3) createBookingSet must NOT be invoked for a COD occurrence.
    expect(createBookingSetMock).not.toHaveBeenCalled();

    // (1) The plan is paused via a guarded UPDATE (... status = 'paused' ... WHERE ... status = 'active'),
    //     issued on the pool connection (getDb().query), never auto-resumed.
    const pause = captured.find(
      (s) => /UPDATE booking\.recurring_plans/.test(s) && /SET status = 'paused'/.test(s)
    );
    expect(pause).toBeDefined();
    expect(pause!).toMatch(/status = 'active'/);

    // (2) + reason: the run reaches a terminal SKIPPED with the cod_disabled_plan_paused reason.
    //     markRun writes recurring_runs through the transaction client.
    const skip = client.query.mock.calls.find(
      (call: any[]) => /UPDATE booking\.recurring_runs/.test(String(call[0])) && call[1]?.[1] === 'SKIPPED'
    );
    expect(skip).toBeDefined();
    expect(skip![1][3]).toBe('cod_disabled_plan_paused');

    // (4) No occurrence counter is advanced: the SKIPPED path never emits the
    //     occurrences_done bump (only markRun('CREATED', bumpOccurrencesDone) does).
    expect(captured.some((s) => /occurrences_done = occurrences_done \+ 1/.test(s))).toBe(false);
  });
});
