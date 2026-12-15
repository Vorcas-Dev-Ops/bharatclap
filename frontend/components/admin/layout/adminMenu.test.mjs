import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  ADMIN_MENU,
  allMenuLeaves,
  isMenuGroup,
  visibleHrefsFor,
  visibleMenuFor,
} from './adminMenu.ts';

/**
 * The permissions the SERVER resolves for each admin role.
 *
 * This is the very same file the shared suite asserts the canonical matrix
 * against (shared/tests/fixtures/admin-effective-permissions.json). The
 * frontend CI job does not build `shared/`, so the fixture is read from disk
 * instead of imported: one file, two consumers. When the matrix changes, the
 * shared suite fails first and the fixture is regenerated; only then does the
 * expectation below move.
 */
const EFFECTIVE_PERMISSIONS = JSON.parse(
  readFileSync(
    new URL('../../../../shared/tests/fixtures/admin-effective-permissions.json', import.meta.url),
    'utf8'
  )
);

/**
 * What the sidebar used to show, before it stopped keeping its own copy of
 * the role rules.
 *
 * HISTORICAL — this is the drifted copy, kept only so the change is
 * auditable. Do not extend it and do not "fix" it: it is the BEFORE side of
 * the comparison below, nothing else. The old sidebar resolved visibility
 * from its own `PERMISSIONS` matrix through a `getPermissionKey()` lookup that
 * fell back to `dashboard` for any entry it did not know, so it showed pages
 * the APIs answered 403 for and hid pages the APIs allowed.
 */
const LEGACY_VISIBLE = {
  super_admin: [
    '/admin/dashboard',
    '/admin/bookings',
    '/admin/recurring',
    '/admin/slot-holds',
    '/admin/live-tracking',
    '/admin/chat',
    '/admin/providers',
    '/admin/users',
    '/admin/services',
    '/admin/accessories',
    '/admin/timeslot',
    '/admin/finance',
    '/admin/payments',
    '/admin/booking-payments',
    '/admin/refunds',
    '/admin/payouts',
    '/admin/settlements',
    '/admin/cod-collections',
    '/admin/fee-rules',
    '/admin/wallet-center',
    '/admin/packages',
    '/admin/providers/subscriptions',
    '/admin/settings/policies',
    '/admin/starter-kit',
    '/admin/offers',
    '/admin/banners',
    '/admin/notifications',
    '/admin/referrals/campaigns',
    '/admin/referrals',
    '/admin/reports',
    '/admin/analytics/revenue',
    '/admin/analytics/provider',
    '/admin/settings/dispatch',
    '/admin/settings/categories',
    '/admin/admins',
    '/admin/otp-log',
    '/admin/logs/system',
    '/admin/logs/user-errors',
    '/admin/logs/provider-errors',
  ],
  operations_admin: [
    '/admin/dashboard',
    '/admin/bookings',
    '/admin/recurring',
    '/admin/slot-holds',
    '/admin/live-tracking',
    '/admin/chat',
    '/admin/providers',
    '/admin/services',
    '/admin/accessories',
    '/admin/timeslot',
    '/admin/finance',
    '/admin/payments',
    '/admin/booking-payments',
    '/admin/refunds',
    '/admin/payouts',
    '/admin/settlements',
    '/admin/cod-collections',
    '/admin/fee-rules',
    '/admin/wallet-center',
    '/admin/packages',
    '/admin/providers/subscriptions',
    '/admin/starter-kit',
    '/admin/offers',
    '/admin/banners',
    '/admin/notifications',
    '/admin/referrals/campaigns',
    '/admin/referrals',
    '/admin/reports',
    '/admin/analytics/revenue',
    '/admin/analytics/provider',
    '/admin/settings/dispatch',
    '/admin/settings/categories',
  ],
  finance_admin: [
    '/admin/dashboard',
    '/admin/bookings',
    '/admin/recurring',
    '/admin/slot-holds',
    '/admin/chat',
    '/admin/finance',
    '/admin/payments',
    '/admin/booking-payments',
    '/admin/refunds',
    '/admin/payouts',
    '/admin/settlements',
    '/admin/cod-collections',
    '/admin/fee-rules',
    '/admin/wallet-center',
    '/admin/starter-kit',
    '/admin/notifications',
    '/admin/reports',
    '/admin/analytics/revenue',
    '/admin/analytics/provider',
  ],
  support_admin: [
    '/admin/dashboard',
    '/admin/bookings',
    '/admin/recurring',
    '/admin/slot-holds',
    '/admin/live-tracking',
    '/admin/chat',
    '/admin/providers',
    '/admin/users',
    '/admin/services',
    '/admin/accessories',
    '/admin/timeslot',
    '/admin/finance',
    '/admin/payments',
    '/admin/booking-payments',
    '/admin/refunds',
    '/admin/payouts',
    '/admin/settlements',
    '/admin/cod-collections',
    '/admin/fee-rules',
    '/admin/wallet-center',
    '/admin/packages',
    '/admin/providers/subscriptions',
    '/admin/starter-kit',
    '/admin/offers',
    '/admin/banners',
    '/admin/notifications',
    '/admin/referrals/campaigns',
    '/admin/referrals',
    '/admin/reports',
    '/admin/analytics/revenue',
    '/admin/analytics/provider',
    '/admin/settings/dispatch',
    '/admin/settings/categories',
    '/admin/otp-log',
  ],
};

/**
 * What the sidebar shows now: exactly the pages whose API the role may call.
 *
 * This is the snapshot the reviewer asked for — one per role — so that a
 * change in the menu or in the matrix is visible instead of silent.
 */
const EXPECTED_VISIBLE = {
  super_admin: [
    '/admin/dashboard',
    '/admin/bookings',
    '/admin/recurring',
    '/admin/slot-holds',
    '/admin/live-tracking',
    '/admin/chat',
    '/admin/providers',
    '/admin/users',
    '/admin/services',
    '/admin/accessories',
    '/admin/timeslot',
    '/admin/finance',
    '/admin/payments',
    '/admin/booking-payments',
    '/admin/refunds',
    '/admin/payouts',
    '/admin/settlements',
    '/admin/cod-collections',
    '/admin/fee-rules',
    '/admin/wallet-center',
    '/admin/packages',
    '/admin/providers/subscriptions',
    '/admin/settings/policies',
    '/admin/starter-kit',
    '/admin/offers',
    '/admin/banners',
    '/admin/notifications',
    '/admin/referrals/campaigns',
    '/admin/referrals',
    '/admin/reports',
    '/admin/analytics/revenue',
    '/admin/analytics/provider',
    '/admin/settings/dispatch',
    '/admin/settings/categories',
    '/admin/admins',
    '/admin/otp-log',
    '/admin/logs/system',
    '/admin/logs/user-errors',
    '/admin/logs/provider-errors',
  ],
  operations_admin: [
    '/admin/dashboard',
    '/admin/bookings',
    '/admin/recurring',
    '/admin/slot-holds',
    '/admin/live-tracking',
    '/admin/chat',
    '/admin/providers',
    '/admin/users',
    '/admin/services',
    '/admin/accessories',
    '/admin/timeslot',
    '/admin/finance',
    '/admin/payments',
    '/admin/booking-payments',
    '/admin/refunds',
    '/admin/cod-collections',
    '/admin/fee-rules',
    '/admin/wallet-center',
    '/admin/packages',
    '/admin/providers/subscriptions',
    '/admin/settings/policies',
    '/admin/starter-kit',
    '/admin/offers',
    '/admin/banners',
    '/admin/notifications',
    '/admin/referrals/campaigns',
    '/admin/referrals',
    '/admin/analytics/provider',
    '/admin/settings/dispatch',
    '/admin/settings/categories',
    '/admin/otp-log',
    '/admin/logs/system',
    '/admin/logs/user-errors',
    '/admin/logs/provider-errors',
  ],
  finance_admin: [
    '/admin/dashboard',
    '/admin/users',
    '/admin/finance',
    '/admin/payments',
    '/admin/booking-payments',
    '/admin/refunds',
    '/admin/payouts',
    '/admin/settlements',
    '/admin/cod-collections',
    '/admin/fee-rules',
    '/admin/wallet-center',
    '/admin/providers/subscriptions',
    '/admin/settings/policies',
    '/admin/notifications',
    '/admin/reports',
    '/admin/analytics/revenue',
    '/admin/otp-log',
  ],
  support_admin: [
    '/admin/dashboard',
    '/admin/bookings',
    '/admin/recurring',
    '/admin/slot-holds',
    '/admin/live-tracking',
    '/admin/chat',
    '/admin/providers',
    '/admin/users',
    '/admin/services',
    '/admin/accessories',
    '/admin/timeslot',
    '/admin/refunds',
    '/admin/fee-rules',
    '/admin/packages',
    '/admin/providers/subscriptions',
    '/admin/settings/policies',
    '/admin/starter-kit',
    '/admin/offers',
    '/admin/banners',
    '/admin/notifications',
    '/admin/referrals/campaigns',
    '/admin/referrals',
    '/admin/analytics/provider',
    '/admin/settings/dispatch',
    '/admin/settings/categories',
    '/admin/otp-log',
    '/admin/logs/system',
    '/admin/logs/user-errors',
    '/admin/logs/provider-errors',
  ],
};

const ROLES = Object.keys(EFFECTIVE_PERMISSIONS);

/** The permission a page is guarded by — the menu names it per entry. */
const permissionFor = (href) => {
  const leaf = allMenuLeaves().find((entry) => entry.href === href);
  return leaf ? leaf.permission : undefined;
};

// ─── The snapshot ──────────────────────────────────────────────────────────

test('each role sees exactly the pages its permissions allow', () => {
  for (const role of ROLES) {
    assert.deepEqual(
      visibleHrefsFor(EFFECTIVE_PERMISSIONS[role]),
      EXPECTED_VISIBLE[role],
      `${role} sees a different menu`
    );
  }
});

test('the snapshot covers exactly the canonical roles', () => {
  assert.deepEqual(Object.keys(EXPECTED_VISIBLE).sort(), [...ROLES].sort());
  assert.deepEqual(Object.keys(LEGACY_VISIBLE).sort(), [...ROLES].sort());
});

// ─── Before → after ───────────────────────────────────────────────────────
//
// The property that matters: a page may only LEAVE the menu if the API denies
// it for that role, and a page may only ENTER the menu if the API allows it.
// Anything else is a page somebody can no longer open, or a page the API will
// answer 403 for.

test('every page the old menu dropped is a page the API denies', () => {
  for (const role of ROLES) {
    const granted = new Set(EFFECTIVE_PERMISSIONS[role]);
    const dropped = LEGACY_VISIBLE[role].filter((href) => !EXPECTED_VISIBLE[role].includes(href));
    for (const href of dropped) {
      const permission = permissionFor(href);
      assert.ok(permission, `${href} is not a menu entry any more`);
      assert.equal(
        granted.has(permission),
        false,
        `${role} lost ${href}, but it still holds ${permission} — the API would allow it`
      );
    }
  }
});

test('every page the old menu gained is a page the API allows', () => {
  for (const role of ROLES) {
    const granted = new Set(EFFECTIVE_PERMISSIONS[role]);
    const gained = EXPECTED_VISIBLE[role].filter((href) => !LEGACY_VISIBLE[role].includes(href));
    for (const href of gained) {
      const permission = permissionFor(href);
      assert.ok(permission, `${href} is not a menu entry`);
      assert.equal(
        granted.has(permission),
        true,
        `${role} gained ${href}, but it does not hold ${permission} — the API would deny it`
      );
    }
  }
});

test('no role silently loses a page the API still allows', () => {
  for (const role of ROLES) {
    const granted = new Set(EFFECTIVE_PERMISSIONS[role]);
    const visible = new Set(EXPECTED_VISIBLE[role]);
    for (const leaf of allMenuLeaves()) {
      if (granted.has(leaf.permission)) {
        assert.equal(
          visible.has(leaf.href),
          true,
          `${role} may call ${leaf.href} (${leaf.permission}) but the menu hides it`
        );
      }
    }
  }
});

// ─── Failing closed ───────────────────────────────────────────────────────

test('a missing or unknown permission list shows no menu at all', () => {
  for (const value of [undefined, null, [], ['not-a-permission']]) {
    assert.deepEqual(visibleMenuFor(value), []);
    assert.deepEqual(visibleHrefsFor(value), []);
  }
});

test('a group without a visible child disappears with it', () => {
  const menu = visibleMenuFor(['DASHBOARD_VIEW']);
  assert.deepEqual(menu.map((item) => item.label), ['Dashboard']);
});

// ─── The menu and the server vocabulary ───────────────────────────────────

test('every menu entry names a permission the server can issue', () => {
  const vocabulary = new Set(ROLES.flatMap((role) => EFFECTIVE_PERMISSIONS[role]));
  for (const leaf of allMenuLeaves()) {
    assert.ok(leaf.permission, `${leaf.href} has no permission`);
    assert.equal(
      vocabulary.has(leaf.permission),
      true,
      `${leaf.href} names ${leaf.permission}, which no role holds — the entry would never be visible`
    );
  }
});

test('every menu entry is reachable by at least one role', () => {
  for (const leaf of allMenuLeaves()) {
    const reachable = ROLES.some((role) => EFFECTIVE_PERMISSIONS[role].includes(leaf.permission));
    assert.equal(reachable, true, `${leaf.href} is visible to nobody`);
  }
});

test('every menu entry is guarded by exactly one permission and one href', () => {
  const hrefs = allMenuLeaves().map((leaf) => leaf.href);
  assert.equal(new Set(hrefs).size, hrefs.length);
  for (const leaf of allMenuLeaves()) {
    assert.equal(typeof leaf.permission, 'string');
    assert.ok(leaf.permission.length > 0);
  }
});

test('the menu structure is groups of leaves, with no permission on a group', () => {
  for (const item of ADMIN_MENU) {
    if (isMenuGroup(item)) {
      assert.equal('permission' in item, false, `group ${item.label} must not carry a permission`);
      assert.ok(item.children.length > 0, `group ${item.label} is empty`);
    } else {
      assert.ok(item.href.startsWith('/admin/'), `${item.label} points outside the admin area`);
    }
  }
});
