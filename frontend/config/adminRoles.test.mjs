import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { ADMIN_SESSION_ROLES, isAdminSessionRole } from './adminRoles.ts';

/**
 * The roles the canonical matrix (`@bharatclap/shared`) knows about.
 *
 * This is the very same file the shared suite asserts the matrix against
 * (shared/tests/fixtures/admin-effective-permissions.json). The frontend CI
 * job does not build `shared/`, so the fixture is read from disk instead of
 * imported: one file, two consumers. When the matrix changes, the shared
 * suite fails first and the fixture is regenerated; only then does the
 * expectation below move.
 */
const EFFECTIVE_PERMISSIONS = JSON.parse(
  readFileSync(
    new URL('../../shared/tests/fixtures/admin-effective-permissions.json', import.meta.url),
    'utf8'
  )
);

/**
 * The mirror has to be exact: a role that the backend accepts but the
 * middleware does not locks an admin out of the control plane, and a role the
 * middleware accepts but the backend does not is a hole.
 */
test('the mirrored admin role list matches the canonical matrix', () => {
  const canonical = ['admin', ...Object.keys(EFFECTIVE_PERMISSIONS)].sort();
  assert.deepEqual([...ADMIN_SESSION_ROLES].sort(), canonical);
});

test('only an admin session role is recognised as an admin', () => {
  for (const role of ADMIN_SESSION_ROLES) {
    assert.equal(isAdminSessionRole(role), true, `${role} is an admin session role`);
  }
  for (const role of ['customer', 'provider', 'user', '', 'Admin', 'ADMIN']) {
    assert.equal(isAdminSessionRole(role), false, `${role} is not an admin session role`);
  }
});