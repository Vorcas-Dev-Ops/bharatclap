import { checkPermission, PERMISSION_MATRIX } from '../src/middleware/authMiddleware';

/**
 * Regression tests for the RBAC fail-open fix.
 *
 * Previously checkPermission granted super_admin-equivalent access whenever a
 * caller had role 'admin' or no explicit admin_role (fail open), and `protect`
 * defaulted an absent admin_role to 'super_admin'. These tests pin the corrected
 * least-privilege behaviour: super_admin bypasses, recognized sub-roles are gated
 * by the matrix, and an unknown/absent sub-role is DENIED (fail closed).
 */
type MockRes = { statusCode: number; body: any; json: (b: any) => MockRes; status: (c: number) => MockRes };

function makeRes(): MockRes {
  const res: any = { statusCode: 0, body: null };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (b: any) => { res.body = b; return res; };
  return res;
}

function run(resource: string, action: string, user: any): { next: boolean; status: number } {
  const req: any = { user };
  const res: any = makeRes();
  let nextCalled = false;
  checkPermission(resource, action)(req, res, () => { nextCalled = true; });
  return { next: nextCalled, status: res.statusCode };
}

describe('checkPermission RBAC (fail-closed)', () => {
  it('grants super_admin regardless of resource (assigned sub-role only)', () => {
    expect(run('payments', 'view', { role: 'admin', admin_role: 'super_admin' }).next).toBe(true);
    expect(run('refunds', 'approve', { role: 'admin', admin_role: 'super_admin' }).next).toBe(true);
    expect(run('any_resource', 'any_action', { role: 'admin', admin_role: 'super_admin' }).next).toBe(true);
  });

  it('does NOT treat the legacy role claim "super_admin" as a Super Admin (F1)', () => {
    // `role` is a principal kind, not a scope. Only an assigned admin_role may
    // confer the wildcard row, otherwise a stray role string escalates.
    const r = run('payments', 'view', { role: 'super_admin' });
    expect(r.next).toBe(false);
    expect(r.status).toBe(403);
  });

  it('denies a plain admin with no sub-role (previously failed open)', () => {
    const r = run('payments', 'view', { role: 'admin' });
    expect(r.next).toBe(false);
    expect(r.status).toBe(403);
  });

  it('enforces the matrix for finance_admin: refunds approve allowed, but only for matrix actions', () => {
    expect(run('refunds', 'approve', { role: 'admin', admin_role: 'finance_admin' }).next).toBe(true);
    // operations_admin may only VIEW payments, not approve refunds
    expect(run('refunds', 'approve', { role: 'admin', admin_role: 'operations_admin' }).next).toBe(false);
    expect(run('payments', 'view', { role: 'admin', admin_role: 'operations_admin' }).next).toBe(true);
  });

  it('denies support_admin from approving refunds (no such grant)', () => {
    expect(run('refunds', 'approve', { role: 'admin', admin_role: 'support_admin' }).next).toBe(false);
  });

  it('denies an unrecognized sub-role rather than defaulting to super_admin', () => {
    const r = run('payments', 'view', { role: 'admin', admin_role: 'ghost_role' });
    expect(r.next).toBe(false);
    expect(r.status).toBe(403);
  });

  it('requires authentication', () => {
    const r = run('payments', 'view', undefined);
    expect(r.next).toBe(false);
    expect(r.status).toBe(401);
  });

  it('sanity: matrix has no wildcard leak for non-super roles', () => {
    // Only super_admin should hold the '*' wildcard
    const wildcardHolders = Object.keys(PERMISSION_MATRIX).filter(
      (role) => PERMISSION_MATRIX[role]?.['*']?.includes('*')
    );
    expect(wildcardHolders).toEqual(['super_admin']);
  });
});
