/**
 * The admin permission ceiling — the suite that keeps it honest.
 *
 * `shared` owns the only definition of "what may an admin role do". This suite
 * is the guard rail around it:
 *
 *   - the dotted (canonical) ceiling may only be narrowed by a grant;
 *   - the PascalCase (BFF) ceiling covers exactly the canonical role set and
 *     derives its Finance READ keys from the dotted matrix;
 *   - a wildcard grant means "everything the ceiling allows" — it never widens
 *     and it never locks the holder out;
 *   - a stored grant outside the role's ceiling is refused at write time.
 *
 * It runs against the BUILT module on purpose: every service consumes
 * `shared/dist`, so a stale build must not be able to pass here.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  ADMIN_ROLES,
  PERMISSION_MATRIX,
  ROLE_PERMISSION_CEILING,
  ADMIN_PERMISSION_CANONICAL_GRANT,
  AdminPermission,
  roleAllows,
  hasAdminPermission,
  grantAllows,
  grantWithinRoleCeiling,
  grantsOutsideRoleCeiling,
  requirePermission,
  effectiveAdminPermissions,
} = require('../dist/auth/adminPermissions.js');

const EFFECTIVE_PERMISSIONS = require('./fixtures/admin-effective-permissions.json');

const SUB_ROLES = ADMIN_ROLES.filter((r) => r !== 'super_admin');

// ─── The dotted ceiling ─────────────────────────────────────────────────────

test('an unassigned or unknown role is denied by the dotted ceiling', () => {
  assert.equal(roleAllows('', 'users', 'view'), false);
  assert.equal(roleAllows(undefined, 'users', 'view'), false);
  assert.equal(roleAllows('ghost_role', 'users', 'view'), false);
});

test('only super_admin holds the wildcard row', () => {
  const wildcard = ADMIN_ROLES.filter((r) => PERMISSION_MATRIX[r]?.['*']?.includes('*'));
  assert.deepEqual(wildcard, ['super_admin']);
});

test('a grant may narrow the dotted ceiling but never widen it', () => {
  // support_admin has no finance row at all.
  assert.equal(hasAdminPermission({ admin_role: 'support_admin', permissions: [] }, 'finance', 'revenue_view'), false);
  // A stored grant cannot manufacture the capability.
  assert.equal(
    hasAdminPermission({ admin_role: 'support_admin', permissions: ['finance:revenue_view'] }, 'finance', 'revenue_view'),
    false
  );
  // A narrowing grant removes a capability the role would otherwise have.
  assert.equal(
    hasAdminPermission({ admin_role: 'finance_admin', permissions: ['wallet:view'] }, 'refunds', 'view'),
    false
  );
  assert.equal(
    hasAdminPermission({ admin_role: 'finance_admin', permissions: ['wallet:view'] }, 'wallet', 'view'),
    true
  );
});

test('a wildcard grant does not widen a sub-role above its ceiling', () => {
  for (const role of SUB_ROLES) {
    assert.equal(
      hasAdminPermission({ admin_role: role, permissions: ['*:*'] }, 'finance', 'revenue_view'),
      hasAdminPermission({ admin_role: role, permissions: [] }, 'finance', 'revenue_view')
    );
    assert.equal(
      hasAdminPermission({ admin_role: role, permissions: ['*'] }, 'finance', 'revenue_view'),
      hasAdminPermission({ admin_role: role, permissions: [] }, 'finance', 'revenue_view')
    );
  }
});

test('a wildcard grant does not lock the super_admin out', () => {
  assert.equal(
    hasAdminPermission({ admin_role: 'super_admin', permissions: ['*:*'] }, 'finance', 'revenue_view'),
    true
  );
  assert.equal(
    hasAdminPermission({ admin_role: 'super_admin', permissions: ['*:*'] }, 'settings', 'edit'),
    true
  );
});

// ─── The PascalCase (BFF) ceiling ───────────────────────────────────────────

test('the BFF ceiling covers exactly the canonical role set', () => {
  assert.deepEqual(Object.keys(ROLE_PERMISSION_CEILING).sort(), [...ADMIN_ROLES].sort());
});

test('every BFF ceiling entry is a real AdminPermission value', () => {
  const all = new Set(Object.values(AdminPermission));
  for (const ceiling of Object.values(ROLE_PERMISSION_CEILING)) {
    for (const permission of ceiling) {
      assert.equal(all.has(permission), true, `${permission} is not an AdminPermission`);
    }
  }
  assert.deepEqual(
    [...ROLE_PERMISSION_CEILING.super_admin].sort(),
    [...Object.values(AdminPermission)].sort()
  );
});

test('the granular Finance READ ceiling is derived from the dotted matrix', () => {
  const financeCells = new Set((PERMISSION_MATRIX.finance_admin.finance || []).map((a) => `finance:${a}`));
  const ceiling = ROLE_PERMISSION_CEILING.finance_admin;

  for (const permission of ceiling) {
    if (!permission.startsWith('FINANCE_') || !permission.endsWith('_VIEW')) continue;
    if (permission === AdminPermission.FINANCE_VIEW) continue;
    const dotted = ADMIN_PERMISSION_CANONICAL_GRANT[permission];
    assert.ok(dotted, `${permission} has no canonical dotted equivalent`);
    assert.equal(financeCells.has(dotted), true, `${dotted} is not a canonical finance cell`);
  }

  // Every canonical finance cell is represented in the BFF ceiling.
  for (const dotted of financeCells) {
    const key = Object.keys(ADMIN_PERMISSION_CANONICAL_GRANT).find(
      (k) => ADMIN_PERMISSION_CANONICAL_GRANT[k] === dotted
    );
    assert.ok(key, `${dotted} has no AdminPermission key`);
    assert.equal(ceiling.includes(key), true, `${key} is missing from the finance_admin ceiling`);
  }
});

test('every canonical dotted grant is a real finance action', () => {
  const financeCells = new Set((PERMISSION_MATRIX.finance_admin.finance || []).map((a) => `finance:${a}`));
  for (const dotted of Object.values(ADMIN_PERMISSION_CANONICAL_GRANT)) {
    assert.equal(financeCells.has(dotted), true, `${dotted} is not a canonical finance action`);
  }
});

// ─── Grant narrowing (PascalCase vocabulary) ────────────────────────────────

test('grantAllows: no grant list means the ceiling alone', () => {
  assert.equal(grantAllows([], AdminPermission.FINANCE_VIEW), true);
  assert.equal(grantAllows(undefined, AdminPermission.FINANCE_VIEW), true);
});

test('grantAllows: a wildcard grant does not narrow', () => {
  assert.equal(grantAllows(['*:*'], AdminPermission.FINANCE_VIEW), true);
  assert.equal(grantAllows(['*'], AdminPermission.FINANCE_VIEW), true);
});

test('grantAllows: a named grant list is an allow-list', () => {
  assert.equal(grantAllows([AdminPermission.FINANCE_REFUND], AdminPermission.FINANCE_REFUND), true);
  assert.equal(grantAllows([AdminPermission.FINANCE_REFUND], AdminPermission.FINANCE_VIEW), false);
});

test('grantAllows: a canonical dotted grant satisfies the PascalCase gate', () => {
  assert.equal(
    grantAllows(['finance:revenue_view'], AdminPermission.FINANCE_REVENUE_VIEW, 'finance:revenue_view'),
    true
  );
});

// ─── Write-time ceiling check ───────────────────────────────────────────────

test('a grant outside the role ceiling is reported', () => {
  assert.deepEqual(grantsOutsideRoleCeiling('support_admin', ['SETTINGS_EDIT']), ['SETTINGS_EDIT']);
  assert.deepEqual(grantsOutsideRoleCeiling('support_admin', ['finance:revenue_view']), ['finance:revenue_view']);
  assert.deepEqual(grantsOutsideRoleCeiling('finance_admin', ['FINANCE_REVENUE_VIEW']), []);
  assert.deepEqual(grantsOutsideRoleCeiling('finance_admin', ['finance:revenue_view']), []);
  assert.deepEqual(grantsOutsideRoleCeiling('', ['FINANCE_REVENUE_VIEW']), ['FINANCE_REVENUE_VIEW']);
});

test('a wildcard grant is never outside the ceiling', () => {
  assert.equal(grantWithinRoleCeiling('support_admin', '*:*'), true);
  assert.equal(grantWithinRoleCeiling('support_admin', '*'), true);
  assert.deepEqual(grantsOutsideRoleCeiling('support_admin', ['*:*']), []);
});

// ─── The BFF guard ──────────────────────────────────────────────────────────

const runGuard = (user, permission) => {
  const req = { user, headers: {}, correlationId: 'corr_test' };
  let status = 200;
  let nextCalled = false;
  const res = {
    status(code) {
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

const adminUser = (adminRole, permissions = []) => ({
  id: 'a',
  role: 'admin',
  admin_role: adminRole,
  permissions,
});

test('the guard 401s without a session', () => {
  const out = runGuard(undefined, AdminPermission.FINANCE_VIEW);
  assert.equal(out.status, 401);
  assert.equal(out.next, false);
});

test('the guard 403s without an assigned sub-role', () => {
  const out = runGuard(adminUser(undefined), AdminPermission.FINANCE_VIEW);
  assert.equal(out.status, 403);
  assert.equal(out.next, false);
});

test('the guard 403s a permission outside the role ceiling', () => {
  const out = runGuard(adminUser('support_admin', [AdminPermission.SETTINGS_EDIT]), AdminPermission.SETTINGS_EDIT);
  assert.equal(out.status, 403);
  assert.equal(out.next, false);
});

test('the guard admits what the ceiling allows', () => {
  const out = runGuard(adminUser('finance_admin'), AdminPermission.FINANCE_VIEW);
  assert.equal(out.next, true);
});

test('the guard admits the super_admin with the seeded wildcard grant', () => {
  const out = runGuard(adminUser('super_admin', ['*:*']), AdminPermission.SETTINGS_EDIT);
  assert.equal(out.next, true);
});

test('the guard narrows when the grant list says so', () => {
  const denied = runGuard(adminUser('finance_admin', [AdminPermission.FINANCE_REFUND]), AdminPermission.FINANCE_VIEW);
  assert.equal(denied.status, 403);
  assert.equal(denied.next, false);

  const kept = runGuard(adminUser('finance_admin', [AdminPermission.FINANCE_REFUND]), AdminPermission.FINANCE_REFUND);
  assert.equal(kept.next, true);
});

// ─── The resolved permission set (the one the admin UI consumes) ───────────
//
// `effectiveAdminPermissions()` is what `GET /api/users/me` returns as
// `effective_permissions`, and the admin sidebar renders from it. The
// snapshot below is the contract between the matrix and the menu: it is the
// one place that records "this role holds exactly these permissions".
//
// The SAME file is read by the frontend suite
// (frontend/components/admin/layout/adminMenu.test.mjs), because the frontend
// CI job does not build `shared/` and therefore cannot import this package.
// One file, two consumers: when the matrix changes, this test fails first and
// the fixture is regenerated, and only then does the frontend expectation move.

test('the permission snapshot covers exactly the canonical roles', () => {
  assert.deepEqual(Object.keys(EFFECTIVE_PERMISSIONS).sort(), [...ADMIN_ROLES].sort());
});

test('every role resolves to its snapshot permissions', () => {
  for (const role of ADMIN_ROLES) {
    assert.deepEqual(
      effectiveAdminPermissions({ admin_role: role }),
      EFFECTIVE_PERMISSIONS[role],
      `${role} does not resolve to its snapshot`
    );
  }
});

test('an unknown or unassigned role resolves to nothing', () => {
  assert.deepEqual(effectiveAdminPermissions({ admin_role: 'ghost_role' }), []);
  assert.deepEqual(effectiveAdminPermissions({}), []);
  assert.deepEqual(effectiveAdminPermissions(undefined), []);
  assert.deepEqual(effectiveAdminPermissions({ admin_role: '' }), []);
});

test('a narrowing grant list removes permissions from the resolved set', () => {
  const full = effectiveAdminPermissions({ admin_role: 'operations_admin' });
  const narrowed = effectiveAdminPermissions({
    admin_role: 'operations_admin',
    permissions: ['providers:view'],
  });
  assert.ok(full.includes('bookings:view'));
  assert.equal(narrowed.includes('bookings:view'), false);
  assert.equal(narrowed.includes('providers:view'), true);
});

test('a wildcard grant resolves to the role ceiling unchanged', () => {
  assert.deepEqual(
    effectiveAdminPermissions({ admin_role: 'operations_admin', permissions: ['*:*'] }),
    EFFECTIVE_PERMISSIONS.operations_admin
  );
  assert.deepEqual(
    effectiveAdminPermissions({ admin_role: 'support_admin', permissions: ['*'] }),
    EFFECTIVE_PERMISSIONS.support_admin
  );
});
