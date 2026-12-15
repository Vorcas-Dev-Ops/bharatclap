/**
 * The Starter Kit write actions in the ADMIN UI must be gated by the SAME
 * permission cell the API enforces.
 *
 * Two failures are possible, and both are real:
 *
 *   1. The UI offers a write to a role the API refuses. The admin clicks
 *      "Save", the API answers 403, and the screen looks broken. Hiding the
 *      control removes that — but ONLY as a convenience: the server must
 *      refuse the request whatever the browser rendered.
 *   2. The UI hides a write the API WOULD accept. The admin cannot do their
 *      job. So the cells are not "some plausible permission" — they are read
 *      from the server's own route tables.
 *
 * The server is the reference. Every write route this screen calls is
 * asserted to carry `checkPermission(<resource>, <action>)`, and the UI is
 * asserted to gate on that same cell. Neither side may drift on its own.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { STARTER_KIT_PERMISSIONS } from './permissionCells.ts';

/**
 * The permissions the SERVER resolves for each admin role.
 *
 * The same file the shared suite asserts the canonical matrix against. The
 * frontend CI job does not build `shared/`, so the fixture is read from disk
 * instead of imported: one file, two consumers.
 */
const EFFECTIVE_PERMISSIONS = JSON.parse(
  readFileSync(
    new URL('../../../../shared/tests/fixtures/admin-effective-permissions.json', import.meta.url),
    'utf8'
  )
);

/** Read a file relative to this test. */
const read = (relative) => readFileSync(new URL(relative, import.meta.url), 'utf8');

/**
 * Every write the Starter Kit admin screen performs, and the server route it
 * lands on.
 *
 * `serverPattern` is the route registration AS WRITTEN in the service. If the
 * service changes the guard, this table fails until the UI is re-checked —
 * which is the point: the two must be changed together.
 *
 * `controlGuard` says HOW the screen withholds the control. Hiding a button
 * is a convenience; the handler guard and the server guard are what actually
 * refuse the write.
 */
const STARTER_KIT_WRITES = [
  {
    surface: 'ConfigurationTab',
    ui: './tabs/ConfigurationTab.tsx',
    endpoint: 'PUT/POST /starter-kits',
    serverFile: '../../../../provider-service/src/routes/starterKitRoutes.ts',
    serverPattern: /router\.(post|put)\('[^']*', protect, admin, checkPermission\('providers', 'update'\)/,
    cell: 'providers:update',
    // The Edit / Save buttons live in the parent (asserted below); the FORM
    // itself must not become editable either.
    controlGuard: [/const editing = canManage && isEditing;/],
  },
  {
    surface: 'ImagesTab',
    ui: './tabs/ImagesTab.tsx',
    endpoint: 'PUT /starter-kits/:id',
    serverFile: '../../../../provider-service/src/routes/starterKitRoutes.ts',
    serverPattern: /router\.put\('\/:id', protect, admin, checkPermission\('providers', 'update'\)/,
    cell: 'providers:update',
    controlGuard: [/\{canManage && \(isEditing \? \(/],
  },
  {
    surface: 'KitCollectionTab',
    ui: './tabs/KitCollectionTab.tsx',
    endpoint: 'PUT /providers/admin/kit-collection/settings',
    serverFile: '../../../../provider-service/src/routes/providerRoutes.ts',
    serverPattern: /router\.put\('\/admin\/kit-collection\/settings', protect, admin, checkPermission\('providers', 'update'\)/,
    cell: 'providers:update',
    controlGuard: [/\{canManage && \(/],
  },
  {
    surface: 'KitCollectionTab',
    ui: './tabs/KitCollectionTab.tsx',
    endpoint: 'POST /providers/admin/kit-collection/confirm',
    serverFile: '../../../../provider-service/src/routes/providerRoutes.ts',
    serverPattern: /router\.post\('\/admin\/kit-collection\/confirm', protect, admin, checkPermission\('providers', 'update'\)/,
    cell: 'providers:update',
    controlGuard: [/\{canManage \? \(/],
  },
  {
    surface: 'KitPickupsTab',
    ui: './tabs/KitPickupsTab.tsx',
    endpoint: 'PUT /providers/kit-pickups/:id/fulfillment',
    serverFile: '../../../../provider-service/src/routes/providerRoutes.ts',
    serverPattern: /router\.put\('\/kit-pickups\/:id\/fulfillment', protect, admin, checkPermission\('providers', 'update'\)/,
    cell: 'providers:update',
    // The action cell shows a read-only note instead of the Approve button.
    controlGuard: [/if \(!canManage\) \{/, /Read-only<\/span>/],
  },
  {
    surface: 'WaiversTab',
    ui: './tabs/WaiversTab.tsx',
    endpoint: 'POST /waivers',
    serverFile: '../../../../provider-service/src/routes/waiverRoutes.ts',
    serverPattern: /router\.post\('\/', protect, admin, checkPermission\('providers', 'update'\)/,
    cell: 'providers:update',
    controlGuard: [/\{canManage && \(/],
  },
  {
    surface: 'OrdersTab',
    ui: './tabs/OrdersTab.tsx',
    endpoint: 'PUT /kit-orders/:id',
    serverFile: '../../../../provider-service/src/routes/kitOrderRoutes.ts',
    serverPattern: /router\.put\('\/:id', protect, admin, checkPermission\('providers', 'update'\)/,
    cell: 'providers:update',
    controlGuard: [/\{canManage && \(/],
  },
  {
    surface: 'SettlementsManagerTab',
    ui: './tabs/SettlementsManagerTab.tsx',
    endpoint: 'POST /providers/admin/settlements/:id/action',
    serverFile: '../../../../provider-service/src/routes/providerRoutes.ts',
    serverPattern: /router\.post\('\/admin\/settlements\/:id\/action', protect, admin, checkPermission\('payouts', 'update'\)/,
    cell: 'payouts:update',
    controlGuard: [/\{canSettle && /],
  },
];

// ─── The server still enforces ─────────────────────────────────────────────

test('every Starter Kit write the admin screen calls is permission-guarded on the server', () => {
  for (const write of STARTER_KIT_WRITES) {
    const source = read(write.serverFile);
    assert.match(
      source,
      write.serverPattern,
      `${write.endpoint} is no longer guarded as the admin screen expects — ${write.surface} must be re-checked`
    );
  }
});

test('the UI names the cell the server enforces, not a plausible one', () => {
  assert.equal(STARTER_KIT_PERMISSIONS.manage, 'providers:update');
  assert.equal(STARTER_KIT_PERMISSIONS.settle, 'payouts:update');
  assert.equal(STARTER_KIT_PERMISSIONS.view, 'providers:view');

  for (const write of STARTER_KIT_WRITES) {
    const server = read(write.serverFile);
    const [resource, action] = write.cell.split(':');
    assert.ok(
      server.includes(`checkPermission('${resource}', '${action}')`),
      `the server does not guard anything with ${write.cell}`
    );
  }
});

// ─── The UI gates the writes ───────────────────────────────────────────────

test('every Starter Kit write surface reads the permission before it writes', () => {
  for (const write of STARTER_KIT_WRITES) {
    const source = read(write.ui);
    assert.match(
      source,
      /useStarterKitPermissions/,
      `${write.surface} writes ${write.endpoint} without consulting the permission list`
    );
    assert.match(
      source,
      /if \(!can(Manage|Settle)\)/,
      `${write.surface} does not refuse the write when the permission is absent`
    );
  }
});

test('every Starter Kit write surface withholds its control, not just its handler', () => {
  for (const write of STARTER_KIT_WRITES) {
    const source = read(write.ui);
    for (const guard of write.controlGuard) {
      assert.match(
        source,
        guard,
        `${write.surface} still offers the control for ${write.endpoint} to a role that may not use it`
      );
    }
  }
});

test('the Configuration screen hides its Edit and Save controls without the permission', () => {
  const manager = read('./StarterKitManager.tsx');
  assert.match(manager, /useStarterKitPermissions/);
  assert.match(manager, /activeTab === 'configuration' && canManage &&/);
  // The form itself must not be editable either, or a parent that hands down
  // `isEditing` could put a read-only admin into an editable form.
  assert.match(read('./tabs/ConfigurationTab.tsx'), /const editing = canManage && isEditing;/);
});

test('a read-only admin is told why the write actions are missing', () => {
  const manager = read('./StarterKitManager.tsx');
  assert.match(manager, /ReadOnlyNotice/);
  assert.ok(read('./ReadOnlyNotice.tsx').includes('Read-only access'));
});

// ─── The roles ─────────────────────────────────────────────────────────────

test('a read-only role reaches the Starter Kit screen but holds none of its writes', () => {
  const support = new Set(EFFECTIVE_PERMISSIONS.support_admin);

  // The screen is reachable: the menu entry is providers:view.
  assert.equal(support.has(STARTER_KIT_PERMISSIONS.view), true);
  // Every Starter Kit write is providers:update — which it does not hold.
  assert.equal(support.has(STARTER_KIT_PERMISSIONS.manage), false);
});

test('an operations admin holds the whole Starter Kit write surface', () => {
  const operations = new Set(EFFECTIVE_PERMISSIONS.operations_admin);

  assert.equal(operations.has(STARTER_KIT_PERMISSIONS.view), true);
  assert.equal(operations.has(STARTER_KIT_PERMISSIONS.manage), true);
});

test('a finance admin may run a settlement action but may not change the kit', () => {
  const finance = new Set(EFFECTIVE_PERMISSIONS.finance_admin);

  assert.equal(finance.has(STARTER_KIT_PERMISSIONS.settle), true);
  assert.equal(finance.has(STARTER_KIT_PERMISSIONS.manage), false);
});

test('the cells the screen uses are cells the server can issue', () => {
  const vocabulary = new Set(
    Object.values(EFFECTIVE_PERMISSIONS).flatMap((permissions) => permissions)
  );
  for (const cell of Object.values(STARTER_KIT_PERMISSIONS)) {
    assert.equal(vocabulary.has(cell), true, `${cell} is issued to nobody`);
  }
});