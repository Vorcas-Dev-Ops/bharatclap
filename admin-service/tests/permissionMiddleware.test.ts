import { requirePermission } from '../src/middlewares/permissionMiddleware.js';
import { AdminPermission, ADMIN_PERMISSION_CANONICAL_GRANT } from '../src/types/permissions.js';
import { PERMISSION_MATRIX, ROLE_PERMISSION_CEILING } from '@bharatclap/shared';

/**
 * requirePermission is keyed on the ASSIGNED sub-role (`admin_role`), which
 * authMiddleware resolves from the live admin record only. The role map is a
 * ceiling; a stored grant list may only narrow it (F1/F9/F10).
 */
const mockReqRes = (user: any) => {
  const req: any = { user, headers: {} };
  const res: any = {
    statusCode: 200,
    body: null as any,
    status(code: number) { this.statusCode = code; return this; },
    json(payload: any) { this.body = payload; return this; },
  };
  return { req, res };
};

// `role` is the principal type ('admin'); `admin_role` is the matrix key.
const adminUser = (adminRole: string | undefined, permissions: string[] = []) => ({
  id: 'a',
  role: 'admin',
  admin_role: adminRole,
  permissions,
});

describe('requirePermission', () => {
  it('401 when no admin session is attached', () => {
    const { req, res } = mockReqRes(undefined);
    const next = jest.fn();
    requirePermission(AdminPermission.FINANCE_VIEW)(req, res, next);
    expect(res.statusCode).toBe(401);
    expect(next).not.toHaveBeenCalled();
  });

  it('403 FORBIDDEN_NO_ADMIN_ROLE when the account has no assigned sub-role', () => {
    const { req, res } = mockReqRes(adminUser(undefined, [AdminPermission.SETTINGS_EDIT]));
    const next = jest.fn();
    requirePermission(AdminPermission.SETTINGS_EDIT)(req, res, next);
    expect(res.statusCode).toBe(403);
    expect(res.body.errorCode).toBe('FORBIDDEN_NO_ADMIN_ROLE');
    expect(next).not.toHaveBeenCalled();
  });

  it('does NOT read the legacy role field as a sub-role', () => {
    // { role: 'finance_admin' } was accepted before F9; it must not be now.
    const { req, res } = mockReqRes({ id: 'a', role: 'finance_admin', permissions: [] });
    const next = jest.fn();
    requirePermission(AdminPermission.FINANCE_VIEW)(req, res, next);
    expect(res.statusCode).toBe(403);
    expect(res.body.errorCode).toBe('FORBIDDEN_NO_ADMIN_ROLE');
    expect(next).not.toHaveBeenCalled();
  });

  it('super_admin bypasses all permission checks', () => {
    const { req, res } = mockReqRes(adminUser('super_admin', []));
    const next = jest.fn();
    requirePermission(AdminPermission.SETTINGS_EDIT)(req, res, next);
    expect(next).toHaveBeenCalled();
  });

  it('finance_admin cannot access customer-edit surfaces', () => {
    const { req, res } = mockReqRes(adminUser('finance_admin', []));
    const next = jest.fn();
    requirePermission(AdminPermission.CUSTOMER_EDIT)(req, res, next);
    expect(res.statusCode).toBe(403);
    expect(res.body.errorCode).toBe('FORBIDDEN_PERMISSION');
    expect(next).not.toHaveBeenCalled();
  });

  it('finance_admin can access finance views', () => {
    const { req, res } = mockReqRes(adminUser('finance_admin', []));
    const next = jest.fn();
    requirePermission(AdminPermission.FINANCE_VIEW)(req, res, next);
    expect(next).toHaveBeenCalled();
  });

  it('an explicit grant CANNOT exceed the role ceiling', () => {
    // support_admin's row has no SETTINGS_EDIT. Listing it as a per-admin grant
    // must not create the capability (the old "permissions first" bug).
    const { req, res } = mockReqRes(adminUser('support_admin', [AdminPermission.SETTINGS_EDIT]));
    const next = jest.fn();
    requirePermission(AdminPermission.SETTINGS_EDIT)(req, res, next);
    expect(res.statusCode).toBe(403);
    expect(res.body.errorCode).toBe('FORBIDDEN_PERMISSION');
    expect(next).not.toHaveBeenCalled();
  });

  it('an explicit grant list narrows the role ceiling', () => {
    // finance_admin's row includes FINANCE_VIEW and FINANCE_REFUND; a grant list
    // naming only FINANCE_REFUND takes FINANCE_VIEW away.
    const { req, res } = mockReqRes(adminUser('finance_admin', [AdminPermission.FINANCE_REFUND]));
    const narrowed = jest.fn();
    requirePermission(AdminPermission.FINANCE_VIEW)(req, res, narrowed);
    expect(res.statusCode).toBe(403);
    expect(narrowed).not.toHaveBeenCalled();

    const { req: req2, res: res2 } = mockReqRes(adminUser('finance_admin', [AdminPermission.FINANCE_REFUND]));
    const kept = jest.fn();
    requirePermission(AdminPermission.FINANCE_REFUND)(req2, res2, kept);
    expect(kept).toHaveBeenCalled();
  });

  it('support_admin cannot view charts (revenue analytics)', () => {
    const { req, res } = mockReqRes(adminUser('support_admin', []));
    const next = jest.fn();
    requirePermission(AdminPermission.CHART_VIEW)(req, res, next);
    expect(res.statusCode).toBe(403);
    expect(next).not.toHaveBeenCalled();
  });

  it('unknown role with no permissions is denied', () => {
    const { req, res } = mockReqRes(adminUser('mystery_admin', []));
    const next = jest.fn();
    requirePermission(AdminPermission.DASHBOARD_VIEW)(req, res, next);
    expect(res.statusCode).toBe(403);
    expect(next).not.toHaveBeenCalled();
  });

  // --- Gap G2: canonical dotted grants + parity with the shared matrix ---

  it('accepts a canonical dotted grant for a granular finance read key', () => {
    // A per-admin override stored in the shared `finance:revenue_view` vocabulary
    // must satisfy the PascalCase enum gate (no false 403).
    const { req, res } = mockReqRes(adminUser('finance_admin', ['finance:revenue_view']));
    const next = jest.fn();
    requirePermission(AdminPermission.FINANCE_REVENUE_VIEW)(req, res, next);
    expect(next).toHaveBeenCalled();
  });

  it('dotted grants narrow the ceiling (only the named finance read survives)', () => {
    const { req, res } = mockReqRes(adminUser('finance_admin', ['finance:revenue_view']));
    const denied = jest.fn();
    requirePermission(AdminPermission.FINANCE_TAX_VIEW)(req, res, denied);
    expect(res.statusCode).toBe(403);
    expect(denied).not.toHaveBeenCalled();
  });

  it('a dotted grant cannot exceed the role ceiling', () => {
    // support_admin has no `finance` row in the ceiling; a dotted grant must not
    // manufacture access (ceiling AND grant, never grant alone).
    const { req, res } = mockReqRes(adminUser('support_admin', ['finance:revenue_view']));
    const next = jest.fn();
    requirePermission(AdminPermission.FINANCE_REVENUE_VIEW)(req, res, next);
    expect(res.statusCode).toBe(403);
    expect(next).not.toHaveBeenCalled();
  });

  it('keeps the admin-service granular finance keys in parity with the shared matrix', () => {
    const sharedFinance = new Set(
      ((PERMISSION_MATRIX as any).finance_admin?.finance ?? []).map((a: string) => `finance:${a}`)
    );
    // Every dotted grant we honor must be a real canonical finance action.
    for (const dotted of Object.values(ADMIN_PERMISSION_CANONICAL_GRANT)) {
      expect(sharedFinance.has(dotted as string)).toBe(true);
    }
    // Every granular finance READ key in the admin ceiling must have a canonical
    // dotted equivalent, so the two vocabularies cannot drift silently.
    for (const p of ROLE_PERMISSION_CEILING.finance_admin) {
      if (p.startsWith('FINANCE_') && p.endsWith('_VIEW') && p !== AdminPermission.FINANCE_VIEW) {
        expect(ADMIN_PERMISSION_CANONICAL_GRANT[p]).toBeDefined();
      }
    }
  });

  // ─── The role ceiling has ONE owner ──────────────────────────────────────
  // admin-service used to keep its own copy of the role ceiling
  // (src/config/permissions.config.ts) and the two copies were kept in sync by
  // hand and by a parity test. The copy is gone: `shared` owns the ceiling, and
  // these assertions check that ONE definition against the canonical matrix.

  it('the role ceiling covers exactly the canonical role set', () => {
    expect(Object.keys(ROLE_PERMISSION_CEILING).sort()).toEqual(
      Object.keys(PERMISSION_MATRIX).sort()
    );
  });

  it('every ceiling entry is a real AdminPermission value', () => {
    const all = new Set(Object.values(AdminPermission));
    for (const ceiling of Object.values(ROLE_PERMISSION_CEILING)) {
      for (const p of ceiling) {
        expect(all.has(p)).toBe(true);
      }
    }
    // super_admin is the explicit escape hatch: it holds every key.
    expect([...ROLE_PERMISSION_CEILING.super_admin].sort()).toEqual(
      [...Object.values(AdminPermission)].sort()
    );
  });

  it('a wildcard grant never widens a sub-role beyond its ceiling', () => {
    // `*:*` means "everything the ceiling allows" - not "everything".
    const { req, res } = mockReqRes(adminUser('support_admin', ['*:*']));
    const next = jest.fn();
    requirePermission(AdminPermission.SETTINGS_EDIT)(req, res, next);
    expect(res.statusCode).toBe(403);
    expect(next).not.toHaveBeenCalled();
  });

  it('a wildcard grant does not lock a super_admin out of the control plane', () => {
    // The seeded super_admin carries a `*:*` row. Under "the grant list narrows
    // the ceiling" a wildcard that was read literally would deny EVERY route.
    const { req, res } = mockReqRes(adminUser('super_admin', ['*:*']));
    const next = jest.fn();
    requirePermission(AdminPermission.SETTINGS_EDIT)(req, res, next);
    expect(res.statusCode).toBe(200);
    expect(next).toHaveBeenCalled();
  });
});
