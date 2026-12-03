/**
 * rescheduleAmendment.test.ts — customer reschedule lifecycle contracts.
 *
 * Locks the plan's acceptance gates against the real controller (SQL-boundary
 * mocked, same harness style as scopeChangeAmendment.test.ts):
 *   * eligibility gate (pre-service-start only) -> 422 otherwise;
 *   * fee waived within grace / before acceptance, policy fee otherwise;
 *   * request creates a 'quoted' amendment with the fee + staleness tokens;
 *   * one-open-reschedule guard -> 409;
 *   * approve is APPLY-THEN-COLLECT: one txn folds the new slot + fee via
 *     applyScopeChange (scheduled_at present) + a snapshot carrying the fee in
 *     its OWN reschedule_fee component (NOT platform_fee) + quoted->approved->
 *     applied + an 'online' payment obligation; a link is opened post-commit;
 *   * staleness (booking version/provider moved) -> 409 AMENDMENT_STALE, no write;
 *   * authoritative slot conflict -> 409, no booking write;
 *   * snapshot-write null -> VERSION 409 (whole txn rolls back);
 *   * decline -> customer_declined, nothing charged.
 */

let state: any = {};
const run: { applyParams: any[][]; snapshotParams: any[][]; bookingUpdated: boolean } = {
  applyParams: [], snapshotParams: [], bookingUpdated: false,
};

const impl = async (sql: string, params?: any[]) => {
  const s = String(sql);

  if (/SELECT id FROM auth\.users/.test(s)) {
    return { rows: [{ id: String(params?.[0] ?? '') }], rowCount: 1 };
  }
  // getBooking (has the explicit column list).
  if (/SELECT id, booking_id, user_id, provider_id/.test(s)) {
    return { rows: [state.booking()], rowCount: 1 };
  }
  // loadRescheduleExtras (created_at + booking_time) — BEFORE the generic FOR UPDATE.
  if (/SELECT created_at, booking_time FROM booking\.bookings/.test(s)) {
    return { rows: [state.extras()], rowCount: 1 };
  }
  // Approve booking row lock.
  if (/SELECT id FROM booking\.bookings[\s\S]*FOR UPDATE/.test(s)) {
    return { rows: [{ id: 'b-1' }], rowCount: 1 };
  }
  // Amendment FOR UPDATE (locked read).
  if (/FROM booking\.booking_amendments[\s\S]*FOR UPDATE/.test(s)) {
    return { rows: state.locked ? [state.locked()] : [], rowCount: state.locked ? 1 : 0 };
  }
  // findPending / findOpenAmendment (kind = ANY).
  if (/FROM booking\.booking_amendments[\s\S]*kind = ANY/.test(s)) {
    return state.pendingFound() ? { rows: [state.quotedAmendment()], rowCount: 1 } : { rows: [], rowCount: 0 };
  }
  if (/INSERT INTO booking\.booking_amendments/.test(s)) {
    return { rows: [state.createdAmendment()], rowCount: 1 };
  }
  if (/UPDATE booking\.booking_amendments/.test(s)) {
    if (state.transitionNull) return { rows: [], rowCount: 0 };
    return { rows: [state.transitionRow()], rowCount: 1 };
  }
  // providerScheduleFree overlap scan (whitespace-tolerant: the real SQL breaks
  // the two predicates across lines).
  if (/planned_end_time > \$4[\s\S]*scheduled_at < \$5/.test(s)) {
    return state.slotFree() ? { rows: [], rowCount: 0 } : { rows: [{ x: 1 }], rowCount: 1 };
  }
  // applyScopeChange (the SET keyword is on its own line in the real SQL).
  if (/UPDATE booking\.bookings[\s\S]*SET[\s\S]*service_price = service_price/.test(s)) {
    run.bookingUpdated = true;
    if (params) run.applyParams.push(params);
    return { rows: [state.appliedBooking()], rowCount: 1 };
  }
  // getLatestFinancialSnapshot.
  if (/SELECT \* FROM booking\.booking_financial_snapshots/.test(s)) {
    return state.latestSnapshot() ? { rows: [state.snapshot()], rowCount: 1 } : { rows: [], rowCount: 0 };
  }
  // writeFinancialSnapshot.
  if (/INSERT INTO booking\.booking_financial_snapshots/.test(s)) {
    if (params) run.snapshotParams.push(params);
    if (state.snapshotConflict) return { rows: [], rowCount: 0 };
    return { rows: [{ id: 'snap-2', snapshot_version: 2 }], rowCount: 1 };
  }
  if (/INSERT INTO booking\.booking_amendment_payments/.test(s)) {
    return { rows: [{ id: 'pay-1', method: 'online', amount: state.fee, status: 'pending' }], rowCount: 1 };
  }
  if (/SELECT \* FROM booking\.booking_amendment_payments/.test(s)) {
    return state.existingPayment() ? { rows: [state.existingPayment()], rowCount: 1 } : { rows: [], rowCount: 0 };
  }
  if (/UPDATE booking\.booking_amendment_payments/.test(s)) {
    return { rows: [{ id: 'pay-1' }], rowCount: 1 };
  }
  return { rows: [], rowCount: 0 };
};

const fakeClient: any = { query: async (s: string, p: any[]) => impl(s, p), release: jest.fn() };

jest.mock('../src/config/db', () => ({
  __esModule: true,
  default: { connect: async () => fakeClient, query: async (s: string, p: any[]) => impl(s, p) },
  getDb: () => ({ connect: async () => fakeClient, query: async (s: string, p: any[]) => impl(s, p) }),
}));

jest.mock('@bharatclap/shared', () => ({
  __esModule: true,
  withTransaction: jest.fn(async (_p: any, fn: (c: any) => Promise<any>) => fn(fakeClient)),
}));

jest.mock('../src/utils/internalApi', () => ({
  __esModule: true,
  getCatalogBatch: jest.fn(async () => ({ subservices: [] })),
  sendNotification: jest.fn(async () => undefined),
  sendProviderNotification: jest.fn(async () => undefined),
  createAmendmentCollectionLink: jest.fn(async () => ({ payment_link_id: 'pl-123', short_url: 'https://rzp.example/pl-123' })),
}));

// Keep resolveRescheduleFee REAL (pure); only script the active-policy read.
jest.mock('../src/repositories/reschedulePolicyRepository', () => {
  const actual = jest.requireActual('../src/repositories/reschedulePolicyRepository');
  return {
    __esModule: true,
    resolveRescheduleFee: actual.resolveRescheduleFee,
    ReschedulePolicyRepository: {
      getActivePolicy: jest.fn(async () => state.policy()),
      createPolicyVersion: jest.fn(async () => state.policy()),
      listPolicyVersions: jest.fn(async () => [state.policy()]),
    },
  };
});

// amendmentController (reused for assertOwner/findOpenAmendment) pulls in
// bookingCreationService -> bookingDispatchService -> BullMQ/Redis at import
// time, which keeps the jest process alive. Mock it like the other suites.
jest.mock('../src/services/bookingCreationService', () => ({
  __esModule: true,
  createBookingSet: jest.fn(async () => ({ order: {}, bookings: [] })),
  BookingCreationError: class BookingCreationError extends Error {},
}));
jest.mock('../src/services/pricingEngine', () => ({
  __esModule: true,
  pricingEngine: { calculateQuote: jest.fn(async () => ({ subtotal: 0, final_total: 0 })) },
}));

import * as resched from '../src/controllers/booking/rescheduleController';
import { createAmendmentCollectionLink } from '../src/utils/internalApi';

const makeRes = (): any => {
  const r: any = { _status: 200, _json: null };
  r.status = (c: number) => { r._status = c; return r; };
  r.json = (b: any) => { r._json = b; return r; };
  return r;
};
const ownerReq = (body: any = {}) => ({
  params: { id: 'b-1' }, body,
  user: { _id: 'user-1', role: 'customer' },
  headers: { authorization: 'Bearer x' },
} as any);

const FUTURE = new Date(Date.now() + 3 * 24 * 3600_000).toISOString();
const TWO_HOURS_AGO = new Date(Date.now() - 2 * 3600_000).toISOString();

const baseBooking = (over: any = {}) => ({
  id: 'b-1', booking_id: 'BC-1', user_id: 'user-1', provider_id: 'prov-9',
  subservice_id: 'sub-1', address_id: 'addr-1', status: 'accepted',
  estimated_duration: 90, planned_end_time: FUTURE, scheduled_at: FUTURE,
  service_price: 600, payable_amount: 600, payment_method: 'online', version: 5,
  ...over,
});

const quotedAmendment = (over: any = {}) => ({
  id: 'a-1', booking_id: 'b-1', kind: 'reschedule', status: 'quoted',
  delta_amount: state.fee, version: 1,
  expires_at: new Date(Date.now() + 3600_000),
  proposed_snapshot: {
    scheduled_at: FUTURE, booking_time: '10:30 AM', reschedule_fee: state.fee,
    reason: 'different_time', policy_version: 1, waiver_reason: null,
    booking_version: 5, provider_id: 'prov-9', estimated_duration: 90,
  },
  ...over,
});

const defaultState = (over: any = {}) => ({
  fee: 75,
  booking: () => baseBooking(over.booking || {}),
  extras: () => ({ created_at: over.created_at ?? TWO_HOURS_AGO, booking_time: '10:30 AM' }),
  policy: () => ({ id: 'p1', fee_amount: 75, free_within_minutes: 2, policy_version: 1, effective_at: new Date().toISOString() }),
  pendingFound: () => !!over.pending,
  quotedAmendment: () => quotedAmendment(over.amendment || {}),
  locked: () => quotedAmendment(over.amendment || {}),
  createdAmendment: () => ({ id: 'a-1', booking_id: 'b-1', kind: 'reschedule', status: 'requested', version: 0, proposed_snapshot: {}, delta_amount: over.fee ?? 75 }),
  transitionRow: () => ({ id: 'a-1', booking_id: 'b-1', kind: 'reschedule', status: 'quoted', version: 2, proposed_snapshot: {}, delta_amount: over.fee ?? 75 }),
  transitionNull: false,
  slotFree: () => over.slotFree !== false,
  appliedBooking: () => ({ id: 'b-1', scheduled_at: FUTURE, planned_end_time: FUTURE, payable_amount: 675, service_price: 600, version: 6, booking_time: '10:30 AM' }),
  latestSnapshot: () => over.noSnapshot !== true,
  snapshot: () => ({ snapshot_version: 1, base_price: 600, platform_fee: 49, platform_fee_base: 41.53, platform_fee_gst: 7.47, platform_fee_rule_version: 7, commission_pct: 15, commission_amount: 90, gst_amount: 30, provider_share: 500, customer_payable: 600, service_gst_rate_pct: 5, service_gst_amount: 30, provider_net_amount: 500, cod_due_amount: 0, tax_regime: 'SECTION_9_5_ECO', commission_gst_amount: 0, tds_amount: 0, tcs_amount: 0, commission_rule_version: 4, commission_rule_source: 'fee_rules', platform_fee_source: 'fee_rules', tax_config_version: 'v1', tax_config_source: 'default_regime', calc_inputs: {}, discount_amount: 0, coupon_code: null }),
  snapshotConflict: !!over.snapshotConflict,
  existingPayment: () => over.existingPayment ?? null,
});

beforeEach(() => {
  jest.clearAllMocks();
  run.applyParams = [];
  run.snapshotParams = [];
  run.bookingUpdated = false;
});

// ── ELIGIBILITY ───────────────────────────────────────────────────────────
test('request refuses a booking whose service has started (422)', async () => {
  state = defaultState({ booking: { status: 'in_progress' } });
  const res = makeRes();
  await resched.requestReschedule(ownerReq({ reason: 'different_time', scheduled_at: FUTURE, booking_time: '11:00 AM' }), res);
  expect(res._status).toBe(422);
  expect(res._json.error).toBe('NOT_RESCHEDULE_ELIGIBLE');
});

// ── FEE POLICY ────────────────────────────────────────────────────────────
test('request waives the fee within the free-grace window', async () => {
  state = defaultState({ created_at: new Date().toISOString() });
  const res = makeRes();
  await resched.requestReschedule(ownerReq({ reason: 'different_time', scheduled_at: FUTURE, booking_time: '11:00 AM' }), res);
  expect(res._status).toBe(201);
  expect(res._json.fee.amount).toBe(0);
  expect(res._json.fee.waiver_reason).toBe('FREE_GRACE_WINDOW');
});

test('request waives the fee before the provider accepts', async () => {
  state = defaultState({ booking: { status: 'provider_searching' } });
  const res = makeRes();
  await resched.requestReschedule(ownerReq({ reason: 'different_time', scheduled_at: FUTURE, booking_time: '11:00 AM' }), res);
  expect(res._json.fee.amount).toBe(0);
  expect(res._json.fee.waiver_reason).toBe('NOT_YET_ACCEPTED');
});

test('request applies the flat policy fee outside grace, post-acceptance', async () => {
  state = defaultState({ fee: 75 });
  const res = makeRes();
  await resched.requestReschedule(ownerReq({ reason: 'different_time', scheduled_at: FUTURE, booking_time: '11:00 AM' }), res);
  expect(res._json.fee.amount).toBe(75);
  expect(res._json.fee.waived).toBe(false);
  expect(res._json.fee.policy_version).toBe(1);
});

test('request rejects an invalid reason (400)', async () => {
  state = defaultState();
  const res = makeRes();
  await resched.requestReschedule(ownerReq({ reason: 'i_changed_my_mind', scheduled_at: FUTURE, booking_time: '11:00 AM' }), res);
  expect(res._status).toBe(400);
});

// ── ONE-OPEN GUARD ────────────────────────────────────────────────────────
test('request blocks a second open reschedule (409)', async () => {
  state = defaultState({ pending: true });
  const res = makeRes();
  await resched.requestReschedule(ownerReq({ reason: 'different_time', scheduled_at: FUTURE, booking_time: '11:00 AM' }), res);
  expect(res._status).toBe(409);
  expect(res._json.error).toBe('RESCHEDULE_PENDING');
});

// ── APPROVE: APPLY-THEN-COLLECT ───────────────────────────────────────────
test('approve applies the slot + fee in one txn and collects online after', async () => {
  state = defaultState({ fee: 75, pending: true });
  const res = makeRes();
  await resched.approveReschedule(ownerReq(), res);
  expect(res._status).toBe(200);

  // The booking UPDATE (applyScopeChange) carried a scheduled_at (slot applied).
  expect(run.bookingUpdated).toBe(true);
  const applyParams = run.applyParams[0];
  expect(applyParams).toBeDefined();
  const scheduledAtIdx = applyParams.findIndex((p: any) => p instanceof Date);
  expect(scheduledAtIdx).toBeGreaterThan(-1);

  // Snapshot wrote the fee in its OWN component, and platform_fee stayed 49.
  expect(run.snapshotParams.length).toBe(1);
  const snap = run.snapshotParams[0];
  expect(Number(snap[snap.length - 1])).toBe(75); // reschedule_fee is the last param
  // customer_payable = latest 600 + fee 75
  expect(snap).toContain(675);
  expect(snap).toContain(49); // platform_fee untouched

  // An online payment obligation of the fee was created + a link opened post-commit.
  expect(res._json.payment.status).not.toBe('waived');
  expect((createAmendmentCollectionLink as jest.Mock)).toHaveBeenCalledTimes(1);
});

test('approve with a waived (zero) fee creates no payment obligation', async () => {
  state = defaultState({ fee: 0, pending: true, amendment: { delta_amount: 0, proposed_snapshot: { scheduled_at: FUTURE, booking_time: '10:30 AM', reschedule_fee: 0, booking_version: 5, provider_id: 'prov-9', estimated_duration: 90 } } });
  const res = makeRes();
  await resched.approveReschedule(ownerReq(), res);
  expect(res._status).toBe(200);
  expect(res._json.payment.status).toBe('waived');
  expect((createAmendmentCollectionLink as jest.Mock)).not.toHaveBeenCalled();
});

// ── STALENESS ─────────────────────────────────────────────────────────────
test('approve refuses a stale quote (booking version moved) with no write', async () => {
  state = defaultState({ pending: true, booking: { version: 9 }, amendment: { proposed_snapshot: { scheduled_at: FUTURE, booking_time: '10:30 AM', reschedule_fee: 75, booking_version: 5, provider_id: 'prov-9', estimated_duration: 90 } } });
  const res = makeRes();
  await resched.approveReschedule(ownerReq(), res);
  expect(res._status).toBe(409);
  expect(res._json.error).toBe('AMENDMENT_STALE');
  expect(run.bookingUpdated).toBe(false);
});

test('approve refuses when the provider changed since quoting', async () => {
  state = defaultState({ pending: true, booking: { provider_id: 'prov-OTHER' }, amendment: { proposed_snapshot: { scheduled_at: FUTURE, booking_time: '10:30 AM', reschedule_fee: 75, booking_version: 5, provider_id: 'prov-9', estimated_duration: 90 } } });
  const res = makeRes();
  await resched.approveReschedule(ownerReq(), res);
  expect(res._json.error).toBe('AMENDMENT_STALE');
  expect(run.bookingUpdated).toBe(false);
});

// ── SLOT CONFLICT (authoritative) ─────────────────────────────────────────
test('approve aborts with 409 on an authoritative slot conflict (no booking write)', async () => {
  state = defaultState({ pending: true, slotFree: false });
  const res = makeRes();
  await resched.approveReschedule(ownerReq(), res);
  expect(res._status).toBe(409);
  expect(res._json.error).toBe('PROVIDER_SLOT_CONFLICT');
  expect(run.bookingUpdated).toBe(false);
});

// ── SNAPSHOT-NULL ROLLBACK ────────────────────────────────────────────────
test('approve rolls back as VERSION (409) when the snapshot write is dropped', async () => {
  state = defaultState({ pending: true, snapshotConflict: true });
  const res = makeRes();
  await resched.approveReschedule(ownerReq(), res);
  expect(res._status).toBe(409);
  expect(res._json.error).toBe('BOOKING_CHANGED');
});

// ── RETRY: NO DUPLICATE LINK ──────────────────────────────────────────────
test('approve reuses an already-created link on retry (no second gateway link)', async () => {
  state = defaultState({ fee: 75, pending: true, existingPayment: { id: 'pay-1', status: 'link_created', payment_order_ref: 'pl-EXISTING' } });
  const res = makeRes();
  await resched.approveReschedule(ownerReq(), res);
  expect(res._status).toBe(200);
  expect(res._json.payment.collection_link.reused).toBe(true);
  expect((createAmendmentCollectionLink as jest.Mock)).not.toHaveBeenCalled();
});

// ── EXPIRY ────────────────────────────────────────────────────────────────
test('approve of an expired quote is refused (410)', async () => {
  state = defaultState({ pending: true, amendment: { expires_at: new Date(Date.now() - 1000) } });
  const res = makeRes();
  await resched.approveReschedule(ownerReq(), res);
  expect(res._status).toBe(410);
  expect(res._json.error).toBe('QUOTE_EXPIRED');
});

// ── DECLINE ───────────────────────────────────────────────────────────────
test('decline moves the quote to customer_declined and charges nothing', async () => {
  state = defaultState({ fee: 75, pending: true });
  const res = makeRes();
  await resched.declineReschedule(ownerReq(), res);
  expect(res._status).toBe(200);
  expect(run.bookingUpdated).toBe(false);
  expect((createAmendmentCollectionLink as jest.Mock)).not.toHaveBeenCalled();
});
