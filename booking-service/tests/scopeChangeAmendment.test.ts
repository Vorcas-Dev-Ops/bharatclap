/**
 * scopeChangeAmendment.test.ts — Gate 4A scope-change lifecycle contracts.
 *
 * Locks in the financial gating that the brief requires and the atomicity the
 * engine must never violate:
 *   * POSITIVE delta  -> approval records an 'online' payment obligation and
 *     moves the amendment to customer_approved; it does NOT touch booking
 *     money and does NOT write the final snapshot until verified capture
 *     (Gate 4C). Proven by the ABSENCE of any `UPDATE booking.bookings`.
 *   * NEGATIVE delta  -> applied atomically: booking payable reduced, one
 *     refund OBLIGATION row created in 'pending', a new immutable snapshot
 *     written — and the refund is NEVER marked complete here.
 *   * ZERO delta      -> applied atomically with a snapshot, no refund, no
 *     payment.
 *   * Money + transitions + snapshot all run inside ONE withTransaction.
 *   * A stale quote_version (re-quote after the customer saw the price) is
 *     refused (409 STALE_QUOTE); an expired quote is refused (410); the booking
 *     owner check rejects a non-owner (403); a lost compare-and-swap on the
 *     booking yields 409 with no double write.
 *   * fail-closed pricing: an unconfigured rate surfaces as 503, never a quote.
 */

const capturedSql: string[] = [];
const capturedParams: any[][] = [];
const paymentInserts: number[] = [];

// Per-test scripted row-provider. `impl` dispatches on SQL shape, so a single
// withTransaction can drive every statement in order.
let state: any = {};
const impl = async (sql: string, params?: any[]) => {
  capturedSql.push(String(sql));
  if (Array.isArray(params)) capturedParams.push(params);
  const s = String(sql);

  if (/SELECT id FROM auth\.users/.test(s)) {
    // canonicalUserId: echo the requested id so owner/provider checks compare
    // the caller's own id against the booking's.
    return { rows: [{ id: String(params?.[0] ?? '') }], rowCount: 1 };
  }
  if (/FROM booking\.booking_amendments[\s\S]*FOR UPDATE/.test(s)) {
    return { rows: state.locked ? [state.locked()] : [], rowCount: state.locked ? 1 : 0 };
  }
  if (/UPDATE booking\.booking_amendments/.test(s)) {
    if (state.transitionNull) return { rows: [], rowCount: 0 };
    return { rows: [state.transitionRow()], rowCount: 1 };
  }
  if (/INSERT INTO booking\.booking_amendments/.test(s)) {
    return { rows: [state.pendingAmendment()], rowCount: 1 };
  }
  if (/FROM booking\.booking_amendments/.test(s)) {
    return { rows: state.pendingFound() ? [state.pendingAmendment()] : [], rowCount: state.pendingFound() ? 1 : 0 };
  }
  if (/SELECT \* FROM booking\.booking_financial_snapshots/.test(s)) {
    return { rows: state.snapshotFound() ? [state.snapshot()] : [], rowCount: state.snapshotFound() ? 1 : 0 };
  }
  if (/INSERT INTO booking\.booking_financial_snapshots/.test(s)) {
    // ON CONFLICT (booking_id, snapshot_version) DO NOTHING returns no rows:
    // the silent-drop case the concurrency closure test (S5) proves is only
    // survivable because the controller fails closed on it.
    if (state.snapshotConflict) return { rows: [], rowCount: 0 };
    return { rows: [{ id: 'snap-2', snapshot_version: 2 }], rowCount: 1 };
  }
  if (/INSERT INTO booking\.booking_amendment_refunds/.test(s)) {
    return { rows: [{ id: 'r-1', amendment_id: 'a-1', booking_id: 'b-1', amount: Math.abs(state.delta), status: 'pending', idempotency_key: 'a-1:SCOPE_REFUND' }], rowCount: 1 };
  }
  if (/INSERT INTO booking\.booking_amendment_payments/.test(s)) {
    const bound = Array.isArray(params) ? Number(params[2]) : state.delta;
    if (Array.isArray(params)) paymentInserts.push(bound); // bound amount
    return { rows: [{ id: 'pay-1', method: 'online', amount: bound }], rowCount: 1 };
  }
  if (/UPDATE booking\.bookings/.test(s)) {
    return { rows: state.applyMiss ? [] : [state.appliedBooking()], rowCount: state.applyMiss ? 0 : 1 };
  }
  // Gate 4B schedule scans (adjacency + conflict) target OTHER live assignments
  // of the same provider; these Gate 4A money-gating fixtures carry none, so the
  // authoritative overlap resolves to an empty set ("free"). Identified by the
  // `id <> $2::uuid` exclusion the schedule queries add over a plain getBooking.
  if (/id\s*<>\s*\$2::uuid/.test(s)) {
    return { rows: [], rowCount: 0 };
  }
  if (/SELECT id, booking_id, user_id, provider_id/.test(s) || /FROM booking\.bookings/.test(s)) {
    return { rows: [state.booking()], rowCount: 1 };
  }
  return { rows: [], rowCount: 0 };
};

jest.mock('../src/config/db', () => ({
  __esModule: true,
  default: { connect: async () => fakeClient, query: async (s: string, p: any[]) => impl(s, p) },
  getDb: () => ({ connect: async () => fakeClient, query: async (s: string, p: any[]) => impl(s, p) }),
}));
const fakeClient: any = { query: async (s: string, p: any[]) => impl(s, p), release: jest.fn() };

jest.mock('@bharatclap/shared', () => {
  // Pull ONLY the pure decimal/calc modules the amendment pricing resolver
  // needs. We deliberately do NOT requireActual the shared index here: it
  // builds the pg pool / eventBus / log pollers at import time, which keeps
  // the jest process alive after the suite finishes. The real calculateSettlement /
  // Money / resolveFeeRule behaviour is proven in amendmentPricingResolver.test.
  const { Money } = require('@bharatclap/shared/dist/utils/money');
  const { calculateSettlement } = require('@bharatclap/shared/dist/utils/settlementCalculator');
  const { resolveFeeRule } = require('@bharatclap/shared/dist/utils/feeResolver');
  // The shared address-coordinate resolver is PURE (no pg pool / eventBus), so it
  // is pulled from its own module the same way Money is. The controller uses it
  // to read the booking address; without it the Gate 4B travel window would
  // throw and every approve would collapse into a 500.
  const { resolveAddressCoordinates } = require('@bharatclap/shared/dist/utils/dispatchCoordinates');
  return {
    __esModule: true,
    Money,
    calculateSettlement,
    resolveFeeRule,
    resolveAddressCoordinates,
    withTransaction: jest.fn(async (_p: any, fn: (c: any) => Promise<any>) => fn(fakeClient)),
  };
});

jest.mock('../src/services/feeShadowValidator', () => ({
  __esModule: true,
  FeeShadowValidator: { loadActiveRules: jest.fn(async () => []) },
}));

// amendmentController imports bookingCreationService for the extend path; the
// REAL module pulls in bookingDispatchService -> BullMQ -> a live Redis
// connection that keeps the jest process alive. Same mock shape as the other
// amendment suites.
jest.mock('../src/services/bookingCreationService', () => ({
  __esModule: true,
  createBookingSet: jest.fn(async () => ({ order: {}, bookings: [] })),
  BookingCreationError: class BookingCreationError extends Error {
    status: number; payload: any;
    constructor(m: string, s: number, p?: any) { super(m); this.status = s; this.payload = p; }
  },
}));

let quoteSubtotal = 800;
jest.mock('../src/services/pricingEngine', () => ({
  __esModule: true,
  pricingEngine: { calculateQuote: jest.fn(async () => ({ subtotal: quoteSubtotal, final_total: quoteSubtotal })) },
}));

jest.mock('../src/utils/internalApi', () => ({
  __esModule: true,
  getCatalogBatch: jest.fn(async () => ({ subservices: [{ _id: 'sub-1', tax_regime: 'SECTION_9_5_ECO', base_price: 600 }] })),
  sendNotification: jest.fn(async () => undefined),
  sendProviderNotification: jest.fn(async () => undefined),
  createAmendmentCollectionLink: jest.fn(async () => null),
  // Gate 4B collaborators. The amended address resolves with coordinates so the
  // travel window can be built; there is no previous assignment, so no travel
  // hop is exercised and no alternates are detected (conflict path is covered by
  // g4b_schedule_concurrency_test.ts / g4b_http_e2e_test.ts, not these money
  // contracts). These stubs let the approve path reach the delta-gating branch.
  getAddressesBatch: jest.fn(async () => [{ _id: 'addr-1', id: 'addr-1', latitude: 12.9, longitude: 77.5 }]),
  getTravelEstimate: jest.fn(async () => ({ durationMinutes: 0, distanceMeters: 0, confidenceScore: 50, providerName: 'test' })),
  getAssignCandidates: jest.fn(async () => []),
  checkAssignEligibility: jest.fn(async () => null),
}));

jest.mock('axios', () => ({
  __esModule: true,
  default: { get: jest.fn(async () => ({ data: { user_id: { _id: 'prov-9' } } })) },
}));

// The grace modify-fee is FROZEN at request; approve reads it back from the
// amendment's proposed_snapshot, so these money contracts drive the fee via the
// fixture, not the policy. This mock only keeps requestScopeChange's
// getActivePolicy resolution working (so the existing request test still 201s).
jest.mock('../src/repositories/gracePolicyRepository', () => {
  const actual = jest.requireActual('../src/repositories/gracePolicyRepository');
  return {
    __esModule: true,
    ...actual,
    GracePolicyRepository: {
      getActivePolicy: jest.fn(async () => ({
        id: 'p-1', free_cancel_minutes: 3, cancel_fee: 99, free_modify_minutes: 5,
        modify_fee: 49, policy_version: 1, effective_at: new Date().toISOString(),
      })),
      createPolicyVersion: jest.fn(),
      listPolicyVersions: jest.fn(async () => []),
    },
  };
});

import * as scope from '../src/controllers/booking/scopeChangeController';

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
const providerReq = (body: any = {}) => ({
  params: { id: 'b-1' }, body,
  user: { _id: 'prov-9', role: 'provider' },
  headers: { authorization: 'Bearer x' },
} as any);

const breakdown = (gross: number, payable: number) => ({
  serviceTaxableValue: gross, serviceGstRatePct: 5, serviceGst: Math.round(gross * 0.05 * 100) / 100,
  platformFee: 49, platformFeeBase: 41.53, platformFeeGst: 7.47,
  commissionPct: 15, commission: Math.round(gross * 0.15 * 100) / 100, gstOnCommission: 0,
  tdsAmount: 1, tcsAmount: 0, providerNet: gross - Math.round(gross * 0.15 * 100) / 100 - 1,
  customerFinalPayable: payable, codDueAmount: 0,
  config: { taxRegime: 'SECTION_9_5_ECO', commissionRuleVersion: 4, commissionRuleSource: 'fee_rules',
    platformFeeRuleVersion: 7, platformFeeSource: 'fee_rules', taxConfigVersion: 'v1', taxConfigSource: 'default_regime' },
  inputs: { grossServiceValue: gross },
});

/** Build the quoted scope_change amendment row the controller reads back. */
const scopeAmendment = (opts: { delta: number; quoteVersion?: number; expiresAt?: Date | null; status?: string; modifyFee?: number }) => {
  const currentGross = 600, currentPayable = 600, currentNet = 509;
  const gross = opts.delta >= 0 ? 800 : 400;
  const payable = currentPayable + opts.delta;
  return {
    id: 'a-1', booking_id: 'b-1', kind: 'scope_change', status: opts.status || 'quoted',
    delta_amount: opts.delta, version: 5, quote_version: opts.quoteVersion ?? 1,
    expires_at: opts.expiresAt ?? new Date(Date.now() + 60 * 60_000),
    extra_minutes: null, subservice_id: 'sub-1', quantity: 2,
    proposed_snapshot: {
      requested_items: [{ subserviceId: 'sub-1', quantity: 2 }],
      estimated_duration: 90,
      current_snapshot: { base_price: currentGross, customer_payable: currentPayable, provider_net_amount: currentNet, snapshot_version: 1 },
      breakdown: breakdown(gross, payable),
      config: { taxRegime: 'SECTION_9_5_ECO' },
      // Frozen request-time modify fee (0 in the just-booked grace window).
      modify_fee: opts.modifyFee ?? 0,
    },
  };
};

const baseBooking = (over: any = {}) => ({
  id: 'b-1', booking_id: 'B-1', user_id: 'user-1', provider_id: 'prov-9',
  subservice_id: 'sub-1', address_id: 'addr-1', status: 'in_progress',
  estimated_duration: 60, planned_end_time: new Date(), scheduled_at: new Date(),
  service_price: 600, payable_amount: 600, payment_method: 'prepaid', version: 3, ...over,
});

const applyDefaults = (delta = 0) => {
  state = {
    delta,
    booking: () => baseBooking(),
    appliedBooking: () => baseBooking({ payable_amount: 600 + delta, service_price: delta >= 0 ? 800 : 400, version: 4 }),
    pendingAmendment: () => scopeAmendment({ delta }),
    pendingFound: () => true,
    locked: () => scopeAmendment({ delta }),
    snapshot: () => ({ base_price: 600, customer_payable: 600, provider_net_amount: 509, commission_pct: 15, snapshot_version: 1, tax_regime: 'SECTION_9_5_ECO' }),
    snapshotFound: () => true,
    transitionRow: () => scopeAmendment({ delta, status: 'applied' }),
    transitionNull: false,
    applyMiss: false,
    snapshotConflict: false,
  };
};

beforeEach(() => {
  capturedSql.length = 0;
  capturedParams.length = 0;
  paymentInserts.length = 0;
  quoteSubtotal = 800;
  process.env.AMENDMENT_PLATFORM_FEE_INCL = '49';
  // The shared mock is one module instance for the whole file; count the
  // transaction per test, not per suite.
  (require('@bharatclap/shared').withTransaction as jest.Mock).mockClear();
});
afterEach(() => { delete process.env.AMENDMENT_PLATFORM_FEE_INCL; });

const has = (re: RegExp) => capturedSql.some((s) => re.test(s));
const moneyWrite = () => has(/UPDATE booking\.bookings[\s\S]*payable_amount\s*=\s*payable_amount \+/);

describe('approveScopeChange — financial gating by delta direction', () => {
  it('POSITIVE delta: records an online payment obligation and does NOT touch booking money or write a snapshot', async () => {
    applyDefaults(200);
    const res = makeRes();
    await scope.approveScopeChange(ownerReq({ quote_version: 1 }), res);
    expect(res._status).toBe(202);
    expect(res._json.message).toMatch(/awaiting verified payment capture/);
    expect(has(/INSERT INTO booking\.booking_amendment_payments/)).toBe(true);
    expect(moneyWrite()).toBe(false);                         // booking money frozen until capture
    expect(has(/INSERT INTO booking\.booking_financial_snapshots/)).toBe(false);
    expect(has(/INSERT INTO booking\.booking_amendment_refunds/)).toBe(false);
  });

  it('NEGATIVE delta: applies now (payable reduced) + creates ONE pending refund obligation + a snapshot; refund not completed', async () => {
    applyDefaults(-200);
    const res = makeRes();
    await scope.approveScopeChange(ownerReq({ quote_version: 1 }), res);
    expect(res._status).toBe(200);
    expect(res._json.message).toMatch(/refund obligation created/);
    expect(moneyWrite()).toBe(true);
    // delta is negative => the bound payable delta passed to applyScopeChange is < 0
    const apply = capturedParams.find((p) => typeof p?.[2] === 'number' && p[2] < 0);
    expect(apply).toBeTruthy();
    expect(has(/INSERT INTO booking\.booking_amendment_refunds/)).toBe(true);
    expect(has(/INSERT INTO booking\.booking_financial_snapshots/)).toBe(true);
    expect(res._json.refund.status).toBe('pending');           // NEVER completed in 4A
    expect(has(/INSERT INTO booking\.booking_amendment_payments/)).toBe(false);
  });

  it('ZERO delta: applies atomically with a snapshot, no refund and no payment', async () => {
    applyDefaults(0);
    const res = makeRes();
    await scope.approveScopeChange(ownerReq({ quote_version: 1 }), res);
    expect(res._status).toBe(200);
    expect(res._json.message).toBe('Scope change applied');
    expect(has(/INSERT INTO booking\.booking_financial_snapshots/)).toBe(true);
    expect(has(/INSERT INTO booking\.booking_amendment_refunds/)).toBe(false);
    expect(has(/INSERT INTO booking\.booking_amendment_payments/)).toBe(false);
  });

  it('snapshot unique-version conflict fails closed: 409, no applied transition, no events', async () => {
    // Closure condition B: a unique-constraint conflict on the snapshot INSERT
    // must NEVER surface as an apparently successful application. The repo
    // returns null (ON CONFLICT DO NOTHING); the controller aborts the whole
    // transaction before touching the amendment state machine.
    applyDefaults(0);
    state.snapshotConflict = true;
    const res = makeRes();
    await scope.approveScopeChange(ownerReq({ quote_version: 1 }), res);
    expect(res._status).toBe(409);
    expect(res._json.error).toBe('BOOKING_CHANGED');
    expect(has(/UPDATE booking\.booking_amendments/)).toBe(false);
    expect(has(/INSERT INTO booking\.booking_amendment_events/)).toBe(false);
    expect(has(/INSERT INTO booking\.booking_amendment_refunds/)).toBe(false);
  });

  it('money + status transitions + snapshot all share ONE transaction (atomicity)', async () => {
    applyDefaults(-200);
    const res = makeRes();
    await scope.approveScopeChange(ownerReq({ quote_version: 1 }), res);
    expect(moneyWrite()).toBe(true);
    expect(has(/UPDATE booking\.booking_amendments/)).toBe(true);
    expect(has(/INSERT INTO booking\.booking_financial_snapshots/)).toBe(true);
    // A single withTransaction call handed us fakeClient for every one of them.
    const { withTransaction } = require('@bharatclap/shared');
    expect(withTransaction).toHaveBeenCalledTimes(1);
  });

  it('refuses a stale quote_version (a re-quote after approval) with 409 STALE_QUOTE and writes nothing', async () => {
    applyDefaults(200);
    state.pendingAmendment = () => scopeAmendment({ delta: 200, quoteVersion: 2 });
    const res = makeRes();
    await scope.approveScopeChange(ownerReq({ quote_version: 1 }), res);
    expect(res._status).toBe(409);
    expect(res._json.error).toBe('STALE_QUOTE');
    expect(moneyWrite()).toBe(false);
  });

  it('an expired quote yields 410 QUOTE_EXPIRED', async () => {
    applyDefaults(200);
    state.pendingAmendment = () => scopeAmendment({ delta: 200, expiresAt: new Date(Date.now() - 1000) });
    const res = makeRes();
    await scope.approveScopeChange(ownerReq({ quote_version: 1 }), res);
    expect(res._status).toBe(410);
    expect(res._json.error).toBe('QUOTE_EXPIRED');
  });

  it('a lost compare-and-swap on the booking (applyScopeChange 0 rows) yields 409 and no snapshot/refund', async () => {
    applyDefaults(-200);
    state.applyMiss = true;
    const res = makeRes();
    await scope.approveScopeChange(ownerReq({ quote_version: 1 }), res);
    expect(res._status).toBe(409);
    expect(res._json.error).toBe('BOOKING_CHANGED');
    expect(has(/INSERT INTO booking\.booking_financial_snapshots/)).toBe(false);
    expect(has(/INSERT INTO booking\.booking_amendment_refunds/)).toBe(false);
  });

  it('only the booking owner may approve: a non-owner caller gets 403 NOT_OWNER', async () => {
    applyDefaults(200);
    const res = makeRes();
    await scope.approveScopeChange(providerReq({ quote_version: 1 }), res);
    expect(res._status).toBe(403);
    expect(res._json.error).toBe('NOT_OWNER');
  });
});

describe('quoteScopeChange — server pricing + fail-closed', () => {
  it('prices the revised scope server-side and moves requested -> quoted', async () => {
    applyDefaults(0);
    quoteSubtotal = 800;
    const res = makeRes();
    await scope.quoteScopeChange(providerReq(), res);
    expect(res._status).toBe(200);
    expect(has(/UPDATE booking\.booking_amendments/)).toBe(true);
  });

  it('FAIL-CLOSED: no commission rule + no membership + no fee config => 503, never a fabricated quote', async () => {
    applyDefaults(0);
    delete process.env.AMENDMENT_PLATFORM_FEE_INCL;
    state.snapshot = () => ({ base_price: 600, customer_payable: 600, provider_net_amount: 509, commission_pct: null, snapshot_version: 1, tax_regime: 'SECTION_9_5_ECO' });
    const res = makeRes();
    await scope.quoteScopeChange(providerReq(), res);
    expect(res._status).toBe(503);
    expect(has(/UPDATE booking\.booking_amendments/)).toBe(false);
  });

  it('FAIL-CLOSED: no catalog regime and no snapshot regime => 503, never a guessed ECO default', async () => {
    applyDefaults(0);
    const internal = require('../src/utils/internalApi');
    // Catalog resolves a PRICE but declares no regime — the regime fail-close
    // must still fire (snapshot carries none either).
    (internal.getCatalogBatch as jest.Mock).mockImplementationOnce(async () => ({ subservices: [{ _id: 'sub-1', base_price: 600, tax_regime: null }] }));
    state.snapshot = () => ({ base_price: 600, customer_payable: 600, provider_net_amount: 509, commission_pct: 15, snapshot_version: 1, tax_regime: null });
    const res = makeRes();
    await scope.quoteScopeChange(providerReq(), res);
    expect(res._status).toBe(503);
    expect(res._json.error).toBe('TAX_REGIME_NOT_CONFIGURED');
    expect(has(/UPDATE booking\.booking_amendments/)).toBe(false);
  });

  it('FAIL-CLOSED: catalog without a base price => 503 REVISED_GROSS_UNRESOLVED, never a quote from price 0', async () => {
    applyDefaults(0);
    const internal = require('../src/utils/internalApi');
    (internal.getCatalogBatch as jest.Mock).mockImplementationOnce(async () => ({ subservices: [] }));
    const res = makeRes();
    await scope.quoteScopeChange(providerReq(), res);
    expect(res._status).toBe(503);
    expect(res._json.error).toBe('REVISED_GROSS_UNRESOLVED');
    expect(has(/UPDATE booking\.booking_amendments/)).toBe(false);
  });
});

describe('off-ramps + request', () => {
  it('decline changes no booking money', async () => {
    applyDefaults(200);
    const res = makeRes();
    await scope.declineScopeChange(ownerReq(), res);
    expect(res._status).toBe(200);
    expect(has(/UPDATE booking\.booking_amendments/)).toBe(true);
    expect(moneyWrite()).toBe(false);
  });

  it('reject moves requested -> provider_rejected', async () => {
    applyDefaults(0);
    const res = makeRes();
    await scope.rejectScopeChange(providerReq(), res);
    expect(res._status).toBe(200);
    expect(has(/UPDATE booking\.booking_amendments/)).toBe(true);
  });

  it('request a scope change creates an amendment (no money write)', async () => {
    applyDefaults(0);
    state.pendingFound = () => false; // no scope_change already open
    const res = makeRes();
    await scope.requestScopeChange(ownerReq({ items: [{ subservice_id: 'sub-1', quantity: 2 }], reason: 'add work' }), res);
    expect(res._status).toBe(201);
    expect(has(/INSERT INTO booking\.booking_amendments/)).toBe(true);
    expect(moneyWrite()).toBe(false);
  });

  it('request with empty items is rejected 400', async () => {
    applyDefaults(0);
    const res = makeRes();
    await scope.requestScopeChange(ownerReq({ items: [] }), res);
    expect(res._status).toBe(400);
    expect(res._json.error).toBe('INVALID_SCOPE');
  });
});

