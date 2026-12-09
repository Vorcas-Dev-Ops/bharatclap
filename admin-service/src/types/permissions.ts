/**
 * Admin permission vocabulary — re-exported from `@bharatclap/shared`.
 *
 * The `AdminPermission` enum and the canonical dotted-grant map used to be
 * declared here, which left two copies of an authorization vocabulary that
 * could drift silently. `shared` owns both now; this module only keeps the
 * existing import path stable for the BFF's routes, middleware and tests.
 */
export { AdminPermission, ADMIN_PERMISSION_CANONICAL_GRANT } from '@bharatclap/shared';
