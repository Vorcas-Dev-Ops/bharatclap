import { providerLifecycleBlock } from '../middleware/providerLifecycle';
import { hasAdminPermission } from '../middleware/authMiddleware';
import { hardAssignmentGate } from '../services/assignmentService';

/**
 * Part 1 — provider-lifecycle enforcement helper.
 * Part 2 — admin assignment permission helper.
 *
 * These are the two pure, DB-free primitives the assignment/enforcement paths
 * depend on, so they are unit-tested directly (the surrounding controllers are
 * exercised by the integration suite against a live DB).
 */

describe('providerLifecycleBlock (Part 1: suspended/blocked gate)', () => {
  test('null / undefined provider is allowed', () => {
    expect(providerLifecycleBlock(null)).toBeNull();
    expect(providerLifecycleBlock(undefined)).toBeNull();
  });

  test('provider without a status is allowed', () => {
    expect(providerLifecycleBlock({ status: null })).toBeNull();
    expect(providerLifecycleBlock({})).toBeNull();
  });

  test('healthy statuses are allowed', () => {
    expect(providerLifecycleBlock({ status: 'approved' })).toBeNull();
    expect(providerLifecycleBlock({ status: 'active' })).toBeNull();
    expect(providerLifecycleBlock({ status: 'pending' })).toBeNull();
  });

  test('suspended returns 403 with stable code', () => {
    const block = providerLifecycleBlock({ status: 'suspended' });
    expect(block).not.toBeNull();
    expect(block!.status).toBe(403);
    expect(block!.code).toBe('PROVIDER_SUSPENDED');
  });

  test('blocked returns 403 with stable code', () => {
    const block = providerLifecycleBlock({ status: 'blocked' });
    expect(block).not.toBeNull();
    expect(block!.status).toBe(403);
    expect(block!.code).toBe('PROVIDER_BLOCKED');
  });

  test('suspended takes precedence over blocked (matches buildAccountState)', () => {
    // A row can only carry one status string; the gate must map each distinctly
    // and never downgrade a suspended provider to the blocked message.
    const suspended = providerLifecycleBlock({ status: 'suspended' });
    const blocked = providerLifecycleBlock({ status: 'blocked' });
    expect(suspended!.code).toBe('PROVIDER_SUSPENDED');
    expect(blocked!.code).toBe('PROVIDER_BLOCKED');
    expect(suspended!.message).not.toBe(blocked!.message);
  });
});

type User = NonNullable<Parameters<typeof hasAdminPermission>[0]>;

describe('hasAdminPermission (Part 2: assign / assign_override matrix)', () => {
  test('undefined user is denied', () => {
    expect(hasAdminPermission(undefined, 'bookings', 'assign')).toBe(false);
  });

  test('plain admin token without an assigned sub-role is denied (F1)', () => {
    // Authorization is scoped by the assigned admin_role, never by the legacy
    // top-level `role`. A token carrying role:'admin' but no admin_role must not
    // reach the matrix at all — that role-only fallback was the F1 bypass.
    expect(hasAdminPermission({ role: 'admin' } as User, 'bookings', 'assign')).toBe(false);
    expect(hasAdminPermission({ role: 'admin' } as User, 'bookings', 'assign_override')).toBe(false);
    expect(hasAdminPermission({ role: 'admin' } as User, 'bookings', 'view')).toBe(false);
  });

  test('unknown / empty admin_role is denied', () => {
    expect(hasAdminPermission({ role: 'admin', admin_role: '' } as User, 'bookings', 'view')).toBe(false);
    expect(hasAdminPermission({ role: 'admin', admin_role: 'ROOT' } as User, 'bookings', 'view')).toBe(false);
  });

  test('super_admin wildcard grants everything', () => {
    expect(hasAdminPermission({ role: 'provider', admin_role: 'super_admin' } as User, 'bookings', 'assign_override')).toBe(true);
  });

  test('operations_admin can assign but NOT override', () => {
    const ops = { role: 'admin', admin_role: 'operations_admin' } as User;
    expect(hasAdminPermission(ops, 'bookings', 'assign')).toBe(true);
    expect(hasAdminPermission(ops, 'bookings', 'view')).toBe(true);
    expect(hasAdminPermission(ops, 'bookings', 'assign_override')).toBe(false);
  });

  test('support_admin can view but NOT assign', () => {
    const support = { role: 'admin', admin_role: 'support_admin' } as User;
    expect(hasAdminPermission(support, 'bookings', 'view')).toBe(true);
    expect(hasAdminPermission(support, 'bookings', 'assign')).toBe(false);
    expect(hasAdminPermission(support, 'bookings', 'assign_override')).toBe(false);
  });

  test('finance_admin has no bookings permission at all', () => {
    const finance = { role: 'admin', admin_role: 'finance_admin' } as User;
    expect(hasAdminPermission(finance, 'bookings', 'view')).toBe(false);
    expect(hasAdminPermission(finance, 'bookings', 'assign')).toBe(false);
  });
});

// Fake executor: returns a single provider row so we can exercise the DB-backed
// hard gate without a live database. The gate reads exactly one row.
const gate = (row: any) => ({ query: async () => ({ rows: row ? [row] : [] }) });

describe('hardAssignmentGate (checks an override can NEVER bypass)', () => {
  const approved = { status: 'active', kyc_status: 'verified', onboarding_status: 'APPROVED', deleted_at: null };

  test('approved, active partner passes', async () => {
    expect(await hardAssignmentGate(gate(approved) as any, 'p1')).toBeNull();
  });

  test('missing provider is rejected', async () => {
    const res = await hardAssignmentGate(gate(null) as any, 'p1');
    expect(res!.code).toBe('PROVIDER_NOT_FOUND');
  });

  test('deleted provider is rejected', async () => {
    const res = await hardAssignmentGate(gate({ ...approved, deleted_at: '2026-01-01' }) as any, 'p1');
    expect(res!.code).toBe('PROVIDER_DELETED');
  });

  test('suspended provider is rejected even though override is set', async () => {
    const res = await hardAssignmentGate(gate({ ...approved, status: 'suspended' }) as any, 'p1');
    expect(res!.code).toBe('PROVIDER_SUSPENDED');
  });

  test('blocked provider is rejected', async () => {
    const res = await hardAssignmentGate(gate({ ...approved, status: 'blocked' }) as any, 'p1');
    expect(res!.code).toBe('PROVIDER_BLOCKED');
  });

  test('rejected application is rejected', async () => {
    const res = await hardAssignmentGate(gate({ ...approved, onboarding_status: 'REJECTED' }) as any, 'p1');
    expect(res!.code).toBe('PROVIDER_REJECTED');
  });

  test('not-yet-approved provider is rejected', async () => {
    const res = await hardAssignmentGate(gate({ ...approved, kyc_status: 'pending', onboarding_status: 'UNDER_REVIEW' }) as any, 'p1');
    expect(res!.code).toBe('PROVIDER_NOT_APPROVED');
  });
});
