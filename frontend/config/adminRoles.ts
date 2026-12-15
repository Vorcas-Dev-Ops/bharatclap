/**
 * The roles that identify an ADMIN session in a token's `role` claim.
 *
 * The canonical list lives in `@bharatclap/shared` (`ADMIN_SESSION_ROLES`).
 * The frontend cannot import that package — it is a CommonJS library with
 * express/pg dependencies and the Next.js edge middleware must not pull them
 * into the edge bundle — so the list is mirrored here.
 *
 * The mirror is CHECKED, not trusted: `config/adminRoles.test.mjs` reads the
 * same shared fixture the backend suite asserts the matrix against, and fails
 * when the two lists drift.
 */
export const ADMIN_SESSION_ROLES = [
  'admin',
  'super_admin',
  'operations_admin',
  'finance_admin',
  'support_admin',
] as const;

/**
 * True when `role` — a token's `role` claim — identifies an admin session.
 *
 * The comparison is exact: the caller lower-cases the claim first, so this
 * helper cannot widen the allowlist on its own.
 */
export const isAdminSessionRole = (role?: string | null): boolean =>
  !!role && (ADMIN_SESSION_ROLES as readonly string[]).includes(role);