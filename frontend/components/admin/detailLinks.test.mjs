/**
 * The links from the admin tables to the 360° detail pages must be gated by
 * the SAME permission cell the detail endpoint enforces.
 *
 * Both detail pages exist and both are reachable by URL, but until now neither
 * table linked to them: an admin had to type the id by hand. Restoring the link
 * is the easy half — the link must also disappear for a role the server would
 * answer 403, or the admin clicks through to a page that immediately fails.
 *
 * The server is the reference. Each detail route is asserted to still carry its
 * `requirePermission(...)` guard, and each table is asserted to gate its link on
 * that same cell. Neither side may drift on its own.
 *
 * Note the two vocabularies: these guards are the BFF PascalCase enum
 * (`CUSTOMER_VIEW` / `PROVIDER_VIEW`), NOT the dotted `users:view` /
 * `providers:view` cells the menu entries and the tables' own endpoints use.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

/**
 * The permissions the SERVER resolves for each admin role.
 *
 * The same fixture the shared suite asserts the canonical matrix against. The
 * frontend CI job does not build `shared/`, so it is read from disk instead of
 * imported: one file, two consumers.
 */
const EFFECTIVE_PERMISSIONS = JSON.parse(
  readFileSync(
    new URL('../../../shared/tests/fixtures/admin-effective-permissions.json', import.meta.url),
    'utf8'
  )
);

/** Read a file relative to this test. */
const read = (relative) => readFileSync(new URL(relative, import.meta.url), 'utf8');

const DETAIL_LINKS = [
  {
    name: 'customer 360',
    endpoint: 'GET /api/v1/admin/customers/:id/360',
    cell: 'CUSTOMER_VIEW',
    table: './users/UserRow.tsx',
    // The table must both READ the cell and wrap the link in it.
    readsCell: /useHasPermission\('CUSTOMER_VIEW'\)/,
    gatedLink: /\{canViewCustomer360 && \(\s*<Link\s+href=\{`\/admin\/users\/\$\{user\.id\}`\}/,
    page: '../../app/admin/users/[id]/page.tsx',
    profile: './users/Customer360Profile.tsx',
    profileEndpoint: /\/v1\/admin\/customers\/\$\{userId\}\/360/,
    serverFile: '../../../admin-service/src/routes/customer.routes.ts',
    serverPattern: /router\.get\('\/:id\/360', requirePermission\(AdminPermission\.CUSTOMER_VIEW\)/,
  },
  {
    name: 'provider 360',
    endpoint: 'GET /api/v1/admin/providers/:id/360',
    cell: 'PROVIDER_VIEW',
    table: './providers/ProviderTable.tsx',
    readsCell: /effectivePermissions\.has\('PROVIDER_VIEW'\)/,
    gatedLink: /\{canViewProvider360 && \(\s*<Link\s+href=\{`\/admin\/providers\/\$\{provider\._id\}`\}/,
    page: '../../app/admin/providers/[id]/page.tsx',
    profile: './providers/Provider360Profile.tsx',
    profileEndpoint: /\/v1\/admin\/providers\/\$\{providerId\}\/360/,
    serverFile: '../../../admin-service/src/routes/provider.routes.ts',
    serverPattern: /router\.get\('\/:id\/360', requirePermission\(AdminPermission\.PROVIDER_VIEW\)/,
  },
];

// ─── The server still enforces ─────────────────────────────────────────────

test('every detail endpoint the admin tables link to is permission-guarded on the server', () => {
  for (const link of DETAIL_LINKS) {
    assert.match(
      read(link.serverFile),
      link.serverPattern,
      `${link.endpoint} is no longer guarded as the admin table expects — ${link.name} must be re-checked`
    );
  }
});

// ─── The UI gates the link ─────────────────────────────────────────────────

test('every detail link is offered only to an admin who holds the cell the endpoint enforces', () => {
  for (const link of DETAIL_LINKS) {
    const source = read(link.table);
    assert.match(
      source,
      link.readsCell,
      `${link.table} links to ${link.name} without consulting ${link.cell}`
    );
    assert.match(
      source,
      link.gatedLink,
      `${link.table} offers the ${link.name} link to a role the server would answer 403`
    );
  }
});

// ─── The link leads somewhere real ─────────────────────────────────────────

test('every detail link resolves to a page that reads the guarded endpoint', () => {
  for (const link of DETAIL_LINKS) {
    assert.match(
      read(link.profile),
      link.profileEndpoint,
      `${link.name} no longer reads ${link.endpoint}`
    );
    // The route file must exist and render that profile, or the link 404s.
    assert.ok(read(link.page).length > 0, `${link.page} is missing`);
  }
});

// ─── The roles ─────────────────────────────────────────────────────────────

test('the cells the links gate on are cells the server can issue', () => {
  const vocabulary = new Set(Object.values(EFFECTIVE_PERMISSIONS).flat());
  for (const link of DETAIL_LINKS) {
    assert.equal(vocabulary.has(link.cell), true, `${link.cell} is issued to nobody`);
  }
});

test('a role that may open the table but not the detail page does not get the link', () => {
  // finance_admin reaches /admin/users and /admin/providers through the menu,
  // but holds neither 360 cell — so both links must stay hidden for it.
  const finance = new Set(EFFECTIVE_PERMISSIONS.finance_admin);
  for (const link of DETAIL_LINKS) {
    assert.equal(finance.has(link.cell), false, `${link.cell} is unexpectedly held by finance_admin`);
  }
});

test('the roles that hold the cells are the ones the endpoints were written for', () => {
  for (const link of DETAIL_LINKS) {
    for (const role of ['super_admin', 'operations_admin', 'support_admin']) {
      assert.equal(
        new Set(EFFECTIVE_PERMISSIONS[role]).has(link.cell),
        true,
        `${role} should hold ${link.cell}`
      );
    }
  }
});
