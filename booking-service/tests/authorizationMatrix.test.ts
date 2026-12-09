/**
 * AUTHORIZATION MATRIX — cross-service conformance suite.
 *
 * Why this lives in booking-service: it is the only service with a jest
 * harness that can resolve every sibling service's TypeScript sources (all
 * services share one `@bharatclap/shared` junction, so the matrix under test is
 * the same physical module everywhere).
 *
 * What it proves, for auth / booking / payment / refund / notification / admin:
 *   1. Every service agrees with the canonical matrix in
 *      shared/src/auth/adminPermissions.ts, cell by cell, for all four roles.
 *   2. An unassigned, empty or unknown admin_role is denied everywhere (F2).
 *   3. The legacy top-level `role` claim ("admin"/"super_admin") is a principal
 *      kind, never a scope (F1).
 *   4. A stored `*:*` grant cannot exceed a role ceiling (F1/F10).
 *   5. Refund, settlement, payout, wallet and admin-management surfaces are
 *      closed to the roles that must not reach them.
 */
import {
  ADMIN_ROLES,
  PERMISSION_MATRIX,
  hasAdminPermission,
  AdminPermission,
  requirePermission,
  ROLE_PERMISSION_CEILING,
  ADMIN_PERMISSION_CANONICAL_GRANT,
} from '@bharatclap/shared';

import { checkPermission as bookingCheck } from '../src/middleware/authMiddleware';
import { checkPermission as paymentCheck } from '../../payment-service/src/middleware/authMiddleware';
import { checkPermission as refundCheck } from '../../refund-service/src/middleware/authMiddleware';
import { hasAdminPermission as refundHasPermission } from '../../refund-service/src/middleware/authMiddleware';
import { admin as notificationAdmin } from '../../notification-service/src/middleware/authMiddleware';
import {
  AdminPermission as AdminSvcPermission,
  ADMIN_PERMISSION_CANONICAL_GRANT as AdminSvcCanonicalGrant,
} from '../../admin-service/src/types/permissions';

type Middleware = (req: any, res: any, next: () => void) => any;
type Checker = (resource: string, action: string) => Middleware;

interface Outcome {
  status: number;
  next: boolean;
}

const run = (check: Checker, resource: string, action: string, user: any): Outcome => {
  const req: any = { user, headers: {} };
  let status = 0;
  let nextCalled = false;
  const res: any = {
    status(code: number) {
      status = code;
      return this;
    },
    json() {
      return this;
    },
  };
  check(resource, action)(req, res, () => {
    nextCalled = true;
  });
  return { status, next: nextCalled };
};

const adminUser = (adminRole: string | undefined, permissions: string[] = []) => ({
  _id: 'adm_1',
  id: 'adm_1',
  role: 'admin',
  admin_role: adminRole,
  permissions,
});

/** Every (resource, action) cell declared anywhere in the matrix, plus the
 *  cross-cutting cells the individual services gate by hand. */
const CELLS: Array<[string, string]> = (() => {
  const seen = new Map<string, [string, string]>();
  for (const role of ADMIN_ROLES) {
    for (const [resource, actions] of Object.entries(PERMISSION_MATRIX[role] || {})) {
      for (const action of actions) seen.set(`${resource}:${action}`, [resource, action]);
    }
  }
  const extras: Array<[string, string]> = [
    ['bookings', 'assign_override'],
    ['admin_management', 'create'],
    ['admin_management', 'update'],
    ['settings', 'edit'],
    ['notifications', 'send'],
  ];
  for (const [r, a] of extras) seen.set(`${r}:${a}`, [r, a]);
  return [...seen.values()];
})();

/** The single expected outcome for a given identity + cell. */
const canonical = (user: any, resource: string, action: string): boolean =>
  hasAdminPermission({ admin_role: user?.admin_role, permissions: user?.permissions }, resource, action);

const SERVICES: Array<{ name: string; check: Checker }> = [
  { name: 'booking-service', check: bookingCheck },
  { name: 'payment-service', check: paymentCheck },
  { name: 'refund-service', check: refundCheck },
];

describe('canonical matrix sanity', () => {
  it('declares exactly the four admin roles', () => {
    expect([...ADMIN_ROLES].sort()).toEqual(['finance_admin', 'operations_admin', 'super_admin', 'support_admin']);
  });

  it('only super_admin holds the wildcard row', () => {
    const wildcard = Object.keys(PERMISSION_MATRIX).filter((role) => PERMISSION_MATRIX[role]?.['*']?.includes('*'));
    expect(wildcard).toEqual(['super_admin']);
  });
});

describe.each(SERVICES)('$name agrees with the canonical matrix', ({ check }) => {
  it.each(ADMIN_ROLES)('%s: every matrix cell matches hasAdminPermission', (role) => {
    const user = adminUser(role, []);
    const mismatches: string[] = [];
    for (const [resource, action] of CELLS) {
      const expected = canonical(user, resource, action);
      const actual = run(check, resource, action, user).next;
      if (actual !== expected) mismatches.push(`${resource}:${action} expected ${expected} got ${actual}`);
    }
    expect(mismatches).toEqual([]);
  });

  it('denies an admin with NO assigned sub-role (F2)', () => {
    for (const [resource, action] of CELLS) {
      const out = run(check, resource, action, { _id: 'a', role: 'admin' });
      expect({ resource, action, next: out.next }).toEqual({ resource, action, next: false });
      expect(out.status).toBe(403);
    }
  });

  it('denies an empty or unknown admin_role even with a *:* grant (F2)', () => {
    for (const adminRole of ['', 'ghost_role', 'ROOT', undefined]) {
      for (const [resource, action] of CELLS) {
        const out = run(check, resource, action, adminUser(adminRole as any, ['*:*']));
        expect({ adminRole, resource, action, next: out.next }).toEqual({ adminRole, resource, action, next: false });
      }
    }
  });

  it('does not treat the legacy role claim as a scope (F1)', () => {
    for (const role of ['admin', 'super_admin']) {
      for (const [resource, action] of CELLS) {
        const out = run(check, resource, action, { _id: 'a', role, permissions: [] });
        expect({ role, resource, action, next: out.next }).toEqual({ role, resource, action, next: false });
      }
    }
  });

  it('a *:* grant cannot lift a non-super role above its ceiling (F1/F10)', () => {
    for (const role of ADMIN_ROLES.filter((r) => r !== 'super_admin')) {
      for (const [resource, action] of CELLS) {
        const expected = hasAdminPermission({ admin_role: role, permissions: [] }, resource, action);
        const withWildcard = run(check, resource, action, adminUser(role, ['*:*']));
        expect({ role, resource, action, next: withWildcard.next }).toEqual({ role, resource, action, next: expected });
      }
    }
  });

  it('super_admin keeps its explicit wildcard capability', () => {
    for (const [resource, action] of CELLS) {
      expect(run(check, resource, action, adminUser('super_admin', [])).next).toBe(true);
    }
  });

  it('a narrowing grant removes a capability the role would otherwise have', () => {
    const narrowed = run(check, 'refunds', 'view', adminUser('finance_admin', ['wallet:view']));
    expect(narrowed.next).toBe(false);
    const kept = run(check, 'wallet', 'view', adminUser('finance_admin', ['wallet:view']));
    expect(kept.next).toBe(true);
  });
});

describe('money-moving surfaces are closed to non-finance roles', () => {
  const moneyCells: Array<[string, string]> = [
    ['refunds', 'approve'],
    ['refunds', 'create'],
    ['refunds', 'update'],
    ['payouts', 'update'],
    ['wallet', 'credit_wallet'],
    ['wallet', 'audit'],
  ];

  it.each(SERVICES)('$name', ({ check }) => {
    for (const [resource, action] of moneyCells) {
      // support_admin / operations_admin must never reach these.
      for (const role of ['support_admin', 'operations_admin']) {
        const out = run(check, resource, action, adminUser(role, []));
        expect({ role, resource, action, next: out.next }).toEqual({ role, resource, action, next: false });
      }
      // finance_admin is the role that owns them.
      expect(run(check, resource, action, adminUser('finance_admin', [])).next).toBe(true);
      // super_admin is the explicit escape hatch.
      expect(run(check, resource, action, adminUser('super_admin', [])).next).toBe(true);
    }
  });
});

describe('refund-service pure permission helper matches the canonical one', () => {
  it.each(ADMIN_ROLES)('%s', (role) => {
    for (const [resource, action] of CELLS) {
      expect(refundHasPermission(adminUser(role, []) as any, resource, action)).toBe(
        hasAdminPermission({ admin_role: role, permissions: [] }, resource, action)
      );
    }
  });
});

describe('notification-service admin gate', () => {
  const gate = (user: any) => {
    const req: any = { user, headers: {} };
    let status = 0;
    let nextCalled = false;
    const res: any = {
      status(code: number) {
        status = code;
        return this;
      },
      json() {
        return this;
      },
    };
    notificationAdmin(req, res, () => {
      nextCalled = true;
    });
    return { status, next: nextCalled };
  };

  it('admits an admin holding an assigned sub-role', () => {
    for (const role of ADMIN_ROLES) expect(gate(adminUser(role, [])).next).toBe(true);
  });

  it('denies an unassigned admin (F2)', () => {
    const out = gate({ _id: 'a', role: 'admin' });
    expect(out.next).toBe(false);
    expect(out.status).toBe(403);
  });

  it('denies a customer or provider principal', () => {
    expect(gate({ _id: 'u', role: 'customer' }).next).toBe(false);
    expect(gate({ _id: 'p', role: 'provider' }).next).toBe(false);
  });
});

describe('admin-service requirePermission (BFF vocabulary)', () => {
  const gate = (user: any, permission: AdminPermission) => {
    const req: any = { user, headers: {} };
    let status = 0;
    let nextCalled = false;
    const res: any = {
      status(code: number) {
        status = code;
        return this;
      },
      json() {
        return this;
      },
    };
    requirePermission(permission)(req, res, () => {
      nextCalled = true;
    });
    return { status, next: nextCalled };
  };

  it('denies an unassigned admin', () => {
    const out = gate({ id: 'a', role: 'admin', permissions: [] }, AdminPermission.FINANCE_VIEW);
    expect(out.status).toBe(403);
    expect(out.next).toBe(false);
  });

  it('does not read the legacy role field as a sub-role', () => {
    const out = gate({ id: 'a', role: 'finance_admin', permissions: [] }, AdminPermission.FINANCE_VIEW);
    expect(out.status).toBe(403);
    expect(out.next).toBe(false);
  });

  it('keeps super_admin explicit and grants it everything', () => {
    for (const permission of Object.values(AdminPermission)) {
      expect(gate({ id: 'a', role: 'admin', admin_role: 'super_admin', permissions: [] }, permission).next).toBe(true);
    }
  });

  it('refuses a grant that sits outside the role ceiling', () => {
    const out = gate(
      { id: 'a', role: 'admin', admin_role: 'support_admin', permissions: [AdminPermission.FINANCE_SETTLEMENT] },
      AdminPermission.FINANCE_SETTLEMENT
    );
    expect(out.status).toBe(403);
    expect(out.next).toBe(false);
  });

  it('lets a grant narrow the role ceiling', () => {
    const out = gate(
      { id: 'a', role: 'admin', admin_role: 'finance_admin', permissions: [AdminPermission.FINANCE_REFUND] },
      AdminPermission.FINANCE_VIEW
    );
    expect(out.status).toBe(403);
    expect(out.next).toBe(false);
  });
});

describe('BFF ceiling: one source, no second copy', () => {
  // `shared` owns the BFF role ceiling (ROLE_PERMISSION_CEILING) and the
  // dotted-grant map. admin-service used to keep its own copy of the same
  // ceiling and the two were kept in sync by hand - and by a parity test.
  // That arrangement is exactly how an authorization ceiling drifts, so the
  // second copy is gone and these assertions now check the ONE definition
  // against the canonical dotted matrix instead.
  it('declares exactly the canonical role set', () => {
    expect(Object.keys(ROLE_PERMISSION_CEILING).sort()).toEqual([...ADMIN_ROLES].sort());
  });

  it('shares an identical AdminPermission enum', () => {
    expect(Object.values(AdminPermission).sort()).toEqual(Object.values(AdminSvcPermission).sort());
  });

  it('shares an identical dotted-grant map', () => {
    expect({ ...ADMIN_PERMISSION_CANONICAL_GRANT }).toEqual({ ...AdminSvcCanonicalGrant });
  });

  it('every dotted grant is a real canonical finance action', () => {
    const sharedFinance = new Set(
      ((PERMISSION_MATRIX as any).finance_admin?.finance ?? []).map((a: string) => `finance:${a}`)
    );
    for (const dotted of Object.values(ADMIN_PERMISSION_CANONICAL_GRANT)) {
      expect(sharedFinance.has(dotted as string)).toBe(true);
    }
  });

  it('the granular finance READ ceiling is derived from the dotted matrix', () => {
    const sharedFinance = new Set(
      ((PERMISSION_MATRIX as any).finance_admin?.finance ?? []).map((a: string) => `finance:${a}`)
    );
    const ceiling = ROLE_PERMISSION_CEILING.finance_admin;
    for (const p of ceiling) {
      if (!p.startsWith('FINANCE_') || !p.endsWith('_VIEW') || p === AdminPermission.FINANCE_VIEW) {
        continue;
      }
      const dotted = ADMIN_PERMISSION_CANONICAL_GRANT[p];
      expect(dotted).toBeDefined();
      expect(sharedFinance.has(dotted as string)).toBe(true);
    }
    // And nothing that the dotted matrix grants is missing from the ceiling.
    for (const dotted of sharedFinance) {
      const key = Object.keys(ADMIN_PERMISSION_CANONICAL_GRANT).find(
        (k) => ADMIN_PERMISSION_CANONICAL_GRANT[k as AdminPermission] === dotted
      ) as AdminPermission;
      expect(ceiling).toContain(key);
    }
  });
});
