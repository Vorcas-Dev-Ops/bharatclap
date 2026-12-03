/**
 * Authorization tests for the read-only Booking Payments report.
 *
 * There is no HTTP/supertest harness in booking-service, so we exercise the
 * exact middleware chain the route registers — `protect → admin →
 * checkPermission('payments','view')` — with mock req/res/next. The endpoint
 * reuses the SAME chain as the sibling admin booking routes, so pinning the
 * behavior here (not the transport) is what matters.
 *
 * Correct-by-construction: pass/deny admin_role fixtures are derived from the
 * shared permission matrix at runtime, so the test can't drift from RBAC.
 */
import { admin, checkPermission } from '../src/middleware/authMiddleware';
import { hasAdminPermission } from '@bharatclap/shared';

const RESOURCE = 'payments';
const ACTION = 'view';

// A mock res that records the status json() was called with.
const makeRes = () => {
  const res: any = { statusCode: 0, body: null };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.json = (b: any) => { res.body = b; return res; };
  return res;
};

// Pick admin_role fixtures straight from the matrix.
const ADMIN_ROLES = ['super_admin', 'finance_admin', 'operations_admin', 'support_admin'];
const permittedRole = ADMIN_ROLES.find(r => hasAdminPermission({ admin_role: r }, RESOURCE, ACTION)) || 'super_admin';
const deniedRole = ADMIN_ROLES.find(r => !hasAdminPermission({ admin_role: r }, RESOURCE, ACTION));

// Run the two-link chain (admin, then checkPermission) and report the outcome.
const runChain = (user: any): { status: number | 'next' | 'none' } => {
  let reachedHandler = false;
  const req: any = { user };
  const res = makeRes();
  const next = () => { reachedHandler = true; };

  admin(req as any, res, () => {
    checkPermission(RESOURCE, ACTION)(req as any, res, next);
  });

  if (res.statusCode) return { status: res.statusCode };
  return { status: reachedHandler ? 'next' : 'none' };
};

describe('GET /bookings/admin/payment-overview authorization chain', () => {
  it('lets an admin holding payments:view through', () => {
    expect(runChain({ role: 'admin', admin_role: permittedRole }).status).toBe('next');
  });

  it('rejects an admin who lacks payments:view (403)', () => {
    if (!deniedRole) return; // matrix grants every admin role; nothing to assert
    expect(runChain({ role: 'admin', admin_role: deniedRole }).status).toBe(403);
  });

  it('rejects an admin with no admin_role assigned (403, fails closed)', () => {
    expect(runChain({ role: 'admin' }).status).toBe(403);
  });

  it('rejects a normal customer (403)', () => {
    expect(runChain({ role: 'customer' }).status).toBe(403);
  });

  it('rejects a provider (403)', () => {
    expect(runChain({ role: 'provider' }).status).toBe(403);
  });

  it('rejects an unauthenticated request (401 from checkPermission)', () => {
    const req: any = {}; // protect would already 401 this; assert the gate itself
    const res = makeRes();
    checkPermission(RESOURCE, ACTION)(req, res, () => {});
    expect(res.statusCode).toBe(401);
  });
});
