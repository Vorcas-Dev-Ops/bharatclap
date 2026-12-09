/**
 * The admin control plane's permission guard.
 *
 * The implementation lives in `@bharatclap/shared` next to the role ceiling it
 * enforces, so there is exactly ONE definition of "what may an admin role do"
 * and exactly ONE definition of "how a grant narrows it". This module only
 * keeps the historic import path (`../middlewares/permissionMiddleware`)
 * working for the routes and the suites.
 */
export { requirePermission } from '@bharatclap/shared';
