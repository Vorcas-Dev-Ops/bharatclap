/**
 * OTP delivery accounting tests.
 *
 * Covers the decision the old code never made: what to do with the provider's
 * answer. MSG91 replies `type: success` for a request it has merely accepted, and
 * the previous flow dropped that reply in a `void … .catch()`, so a rejected
 * request (418 IP not whitelisted, 203 sender/DLT, 400 archived template) and a
 * delivered SMS were indistinguishable — the user always heard "OTP sent
 * successfully".
 *
 * These cases pin the rules:
 *   * an accepted send is recorded as accepted, with the request_id kept
 *   * a transient failure is retried exactly once, a configuration failure is not
 *   * no provider configured is 'skipped', never a fake success
 *   * the SMTP fallback counts as delivery when MSG91 email cannot do it
 *   * a database that refuses the bookkeeping must not change the verdict
 *   * a provider slower than the observation window returns 'pending' and still
 *     records itself afterwards
 *   * dispatch never rejects, whatever the provider or the repository throws     
 *
 * Usage: npx ts-node tests/otp_delivery_test.ts
 */
import assert from 'assert';

// Set before the module reads them into constants.
process.env.OTP_DELIVERY_RETRY_MS = '10';
process.env.OTP_DELIVERY_OBSERVE_MS = '150';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { OtpRepository } = require('../src/repositories/otpRepository');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { dispatchOtpDelivery }: { dispatchOtpDelivery: (task: any) => Promise<string> } =
  require('../src/services/otpDeliveryService');

type Recorded = {
  id: string;
  channel: string;
  status: string;
  providerRequestId: string | null;
  providerCode: string | null;
  error: string | null;
  attempts: number;
};

let recorded: Recorded[] = [];
let recordMode: 'ok' | 'throw' | 'noRow' = 'ok';

OtpRepository.recordDelivery = async (data: Recorded): Promise<boolean> => {
  recorded.push(data);
  if (recordMode === 'throw') throw new Error('inconsistent types deduced for parameter $3');
  return recordMode === 'noRow' ? false : true;
};

const ok = (requestId?: string) => ({
  success: true,
  retryable: true,
  transport: 'msg91' as const,
  requestId,
});
const reject = (code: string, error: string) => ({
  success: false,
  retryable: false,
  transport: 'msg91' as const,
  providerCode: code,
  error,
});
const transient = (error: string) => ({ success: false, retryable: true, transport: 'msg91' as const, error });
const unconfigured = { success: false, retryable: false, transport: 'mock' as const, error: 'MSG91 not configured' };

const base = { challengeId: 'c-1', identifier: '+919876543210', channel: 'sms' };

interface TestCase {
  name: string;
  task: any;
  expectStatus: string;
  expect: (r: Recorded) => void;
}

const cases: TestCase[] = [
  {
    name: 'provider accepts, request_id is kept',
    task: { ...base, send: async () => ok('366b7976735a6c7372756333') },
    expectStatus: 'accepted',
    expect: (r) => {
      assert.strictEqual(r.providerRequestId, '366b7976735a6c7372756333', 'request_id must survive for their delivery report');
      assert.strictEqual(r.error, null, 'an accepted send must not carry an error');
      assert.strictEqual(r.attempts, 1);
      assert.strictEqual(r.channel, 'sms');
    },
  },
  {
    name: 'transient failure retries once, then accepted',
    task: (() => {
      let n = 0;
      return { ...base, send: async () => (++n === 1 ? transient('socket hang up') : ok('req-2')) };
    })(),
    expectStatus: 'accepted',
    expect: (r) => assert.strictEqual(r.attempts, 2, 'one retry is the whole budget'),
  },
  {
    name: '418 IP not whitelisted is not retried',
    task: { ...base, send: async () => reject('418', 'IP is not whitelisted') },
    expectStatus: 'failed',
    expect: (r) => {
      assert.strictEqual(r.attempts, 1, 'a configuration rejection cannot be retried away');
      assert.strictEqual(r.providerCode, '418');
      assert.strictEqual(r.error, 'IP is not whitelisted', 'the reason is the finding');
      assert.strictEqual(r.providerRequestId, null);
    },
  },
  {
    name: '400 archived template is not retried',
    task: { ...base, send: async () => reject('400', 'Template not found') },
    expectStatus: 'failed',
    expect: (r) => {
      assert.strictEqual(r.attempts, 1);
      assert.strictEqual(r.providerCode, '400');
    },
  },
  {
    name: 'no provider configured is skipped, not a fake success',
    task: { ...base, send: async () => unconfigured },
    expectStatus: 'skipped',
    expect: (r) => {
      assert.strictEqual(r.status, 'skipped', 'nothing left this process, so it cannot be accepted');
      assert.strictEqual(r.attempts, 1, 'a missing configuration is not retried');
    },
  },
  {
    name: 'email: SMTP fallback counts as delivered',
    task: {
      ...base,
      channel: 'email',
      send: async () => unconfigured,
      fallback: async () => undefined,
    },
    expectStatus: 'accepted',
    expect: (r) => {
      assert.strictEqual(r.channel, 'email');
      assert.strictEqual(r.status, 'accepted', 'a successful fallback is a delivery');
      assert.strictEqual(r.attempts, 2, 'the fallback attempt is counted');
    },
  },
  {
    name: 'email: fallback failing too is a failure',
    task: {
      ...base,
      channel: 'email',
      send: async () => transient('connection reset'),
      fallback: async () => { throw new Error('Gmail rejects the app password'); },
    },
    expectStatus: 'failed',
    expect: (r) => {
      assert.strictEqual(r.error, 'Gmail rejects the app password', 'the last transport explains it');
    },
  },
  {
    name: 'provider throwing is recorded, not swallowed',
    task: { ...base, send: async () => { throw new Error('socket hang up'); } },
    expectStatus: 'failed',
    expect: (r) => {
      assert.strictEqual(r.status, 'failed');
      assert.strictEqual(r.error, 'socket hang up', 'a crash needs a reason in the row, not just in the log');
      assert.strictEqual(r.attempts, 2, 'an unanswered request is treated as transient and retried once');
    },
  },
];

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function runCase(test: TestCase): Promise<void> {
  recorded = [];
  recordMode = 'ok';
  // Quiet the per-case log lines; the assertions are the output.
  const originalLog = console.log;
  const originalError = console.error;
  const originalWarn = console.warn;
  console.log = () => undefined;
  console.error = () => undefined;
  console.warn = () => undefined;
  try {
    const status = await dispatchOtpDelivery(test.task);
    assert.strictEqual(status, test.expectStatus, `dispatch resolved ${status}, expected ${test.expectStatus}`);
    assert.strictEqual(recorded.length, 1, `expected one recorded outcome, got ${recorded.length}`);
    test.expect(recorded[0]);
  } finally {
    console.log = originalLog;
    console.error = originalError;
    console.warn = originalWarn;
  }
}

async function runExtraCases(): Promise<number> {
  let failures = 0;

  // Keep the harness quiet; each case prints its own single PASS line.
  const log = console.log;
  const error = console.error;
  const warn = console.warn;
  const quiet = () => { console.log = () => undefined; console.error = () => undefined; console.warn = () => undefined; };
  const restore = () => { console.log = log; console.error = error; console.warn = warn; };

  // A write that fails must not rewrite history: the OTP did go out.
  recorded = [];
  recordMode = 'throw';
  quiet();
  try {
    const status = await dispatchOtpDelivery({ ...base, send: async () => ok('req-9') });
    assert.strictEqual(status, 'accepted', 'bookkeeping cannot change a delivery that happened');
    restore();
    log('[PASS] a failed bookkeeping write keeps the provider verdict');
  } catch (err: any) {
    restore();
    failures++;
    error(`[FAIL] bookkeeping cannot change the verdict: ${err.message}`);
  }

  // A missing row is an alarm, not a crash.
  recorded = [];
  recordMode = 'noRow';
  quiet();
  try {
    const status = await dispatchOtpDelivery({ ...base, send: async () => ok('req-10') });
    assert.strictEqual(status, 'accepted');
    restore();
    log('[PASS] an outcome with no matching row is reported, not thrown');
  } catch (err: any) {
    restore();
    failures++;
    error(`[FAIL] missing row handling: ${err.message}`);
  }

  // Slow provider: answer the caller now, record when the provider gets there.
  recorded = [];
  recordMode = 'ok';
  quiet();
  const started = Date.now();
  try {
    const early = await dispatchOtpDelivery({
      ...base,
      send: async () => {
        await sleep(400);
        return ok('req-slow');
      },
    });
    const waited = Date.now() - started;
    assert.strictEqual(early, 'pending', 'a provider slower than the window must not hold the request');
    assert.ok(waited < 300, `the caller waited ${waited}ms for a provider that needed 400ms`);
    await sleep(500);
    assert.strictEqual(recorded.length, 1, 'the background delivery still has to be recorded');
    assert.strictEqual(recorded[0].status, 'accepted');
    restore();
    log(`[PASS] slow provider answered the caller in ${waited}ms and recorded itself after`);
  } catch (err: any) {
    restore();
    failures++;
    error(`[FAIL] slow provider: ${err.message}`);
  }

  return failures;
}

async function run() {
  console.log('================================================================');
  console.log('  BHARATCLAP: OTP DELIVERY ACCOUNTING TESTS');
  console.log('================================================================\n');

  let failures = 0;
  for (const test of cases) {
    try {
      await runCase(test);
      console.log(`[PASS] ${test.name}`);
    } catch (err: any) {
      failures++;
      console.error(`[FAIL] ${test.name}: ${err.message}`);
    }
  }
  failures += await runExtraCases();

  const total = cases.length + 3;
  console.log(`\n${total - failures}/${total} OTP delivery cases passed.`);
  if (failures > 0) process.exit(1);
}

run();
