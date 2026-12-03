-- 057_admin_role_default_and_wildcard_grants.sql
-- BharatClap Migration — admin authorization hardening (audit F7 + F8).
--
-- F8 · remove the implicit `super_admin` default
-- ----------------------------------------------
-- `auth.admins.admin_role` defaulted to 'super_admin'. Any INSERT that omitted
-- the column — an invite flow, a fixture, a psql session — silently created a
-- fully privileged account. Every writer in the codebase (AdminRepository.create,
-- scripts/seedAdmin.js, the invite flow) already passes an explicit role, so the
-- default is dropped rather than repointed: a missing role must be a NOT NULL
-- violation, not a guess.
--
-- F7 · remove the blanket `*:*` grants
-- ------------------------------------
-- Both seeded admin accounts held a literal `*:*` row in
-- `auth.admin_permissions`. Under the old "permissions first, matrix second"
-- semantics that single row granted everything and made every sub-role check
-- unreachable. The replacement is the canonical permission matrix in
-- `shared/src/auth/adminPermissions.ts`:
--
--   * `hasAdminPermission()` is ceiling AND grant, so a grant can only ever
--     narrow a role — `*:*` included;
--   * an empty grant list means "the role matrix alone", which is exactly the
--     former super_admin/operations_admin capability set;
--   * therefore deleting the rows removes no capability from super_admin
--     (matrix row `*: ['*']`) and gives operations_admin exactly its 12
--     matrix permissions (users, bookings, providers, payments, refunds,
--     wallet).
--
-- Deleting rather than re-seeding the expanded list is deliberate: a stored
-- copy of the matrix would silently deny a permission the matrix later gains for
-- that role. `auth.admin_permissions` remains available for narrowing one
-- specific admin (for example, revoking `refunds:approve` from a single
-- finance_admin).

BEGIN;

-- ── F8: no implicit role ─────────────────────────────────────────────────────
ALTER TABLE auth.admins ALTER COLUMN admin_role DROP DEFAULT;

-- ── F7: no blanket grant ─────────────────────────────────────────────────────
DELETE FROM auth.admin_permissions WHERE permission = '*:*';

-- Any surviving grant must sit inside its role's ceiling, otherwise it is an
-- inert row that misleads whoever reads the table.
DO $$
DECLARE
  offending text;
BEGIN
  SELECT string_agg(format('%s -> %s', a.admin_role, p.permission), ', ' ORDER BY a.admin_role, p.permission)
    INTO offending
    FROM auth.admin_permissions p
    JOIN auth.admins a ON a.id = p.admin_id
   WHERE a.admin_role <> 'super_admin'
     AND NOT EXISTS (
       SELECT 1
         FROM (VALUES
           ('operations_admin', 'users',     'view'), ('operations_admin', 'users',     'update'),
           ('operations_admin', 'bookings',  'view'), ('operations_admin', 'bookings',  'update'),
           ('operations_admin', 'bookings',  'cancel'), ('operations_admin', 'bookings', 'assign'),
           ('operations_admin', 'providers', 'view'), ('operations_admin', 'providers', 'update'),
           ('operations_admin', 'providers', 'release'),
           ('operations_admin', 'payments',  'view'), ('operations_admin', 'refunds',   'view'),
           ('operations_admin', 'wallet',    'view'),
           ('finance_admin', 'users',     'view'),
           ('finance_admin', 'payments',  'view'), ('finance_admin', 'payments',  'update'),
           ('finance_admin', 'refunds',   'view'), ('finance_admin', 'refunds',   'approve'),
           ('finance_admin', 'refunds',   'reject'), ('finance_admin', 'refunds', 'create'),
           ('finance_admin', 'refunds',   'update'),
           ('finance_admin', 'payouts',   'view'), ('finance_admin', 'payouts',   'update'),
           ('finance_admin', 'wallet',    'view'), ('finance_admin', 'wallet',    'audit'),
           ('finance_admin', 'wallet',    'credit_wallet'), ('finance_admin', 'wallet', 'approve_high_value'),
           ('finance_admin', 'subscription', 'view'), ('finance_admin', 'subscription', 'update'),
           ('finance_admin', 'settings',  'view'),
           ('support_admin', 'users',     'view'),
           ('support_admin', 'bookings',  'view'),
           ('support_admin', 'providers', 'view'),
           ('support_admin', 'refunds',   'view')
         ) AS m(role, resource, action)
        WHERE m.role = a.admin_role
          AND p.permission IN (m.resource || ':' || m.action, m.resource || ':*', '*:' || m.action)
     );

  IF offending IS NOT NULL THEN
    RAISE WARNING 'auth.admin_permissions contains grants outside the canonical matrix (inert): %', offending;
  END IF;
END $$;

COMMIT;
