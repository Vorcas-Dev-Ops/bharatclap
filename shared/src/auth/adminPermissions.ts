/**
 * Canonical admin permission matrix — the single source of truth.
 *
 * Every admin-authorization check in every service resolves through this
 * module. Historically booking / provider / payment / auth each declared their
 * own `PERMISSION_MATRIX` and they had drifted apart, so a grant in one service
 * was silently denied in another for the same role.
 *
 * Two invariants hold here and nowhere else:
 *
 *  1. `roleAllows()` is a CEILING. A sub-role can never exceed its matrix row.
 *     There is no `|| 'super_admin'` fallback and an unassigned / unknown role
 *     is denied — mirroring payment-service's original fail-closed behaviour.
 *
 *  2. `hasAdminPermission()` is ceiling AND grant. The per-admin
 *     `auth.admin_permissions` rows may narrow a role but can never widen it.
 *     That is what makes a stray `*:*` seed row harmless instead of total.
 *
 * `super_admin` is expressed as an explicit wildcard row rather than being
 * special-cased in each guard, so "super admin may do X" is a readable fact
 * instead of an absence of checks.
 */

export const ADMIN_ROLES = [
  'super_admin',
  'operations_admin',
  'finance_admin',
  'support_admin',
] as const;

export type AdminRole = (typeof ADMIN_ROLES)[number];

export const PERMISSION_MATRIX: Record<string, Record<string, string[]>> = {
  super_admin: {
    '*': ['*'],
  },
  operations_admin: {
    users: ['view', 'update'],
    // `face_override` is the ONLY permission that lets an admin skip the
    // start-of-service OTP/face gate (FORCE_START) or override a pending
    // verification (OVERRIDE_OTP). It is deliberately narrow: every use must
    // carry a reason and lands an immutable row in booking.booking_admin_overrides.
    // support_admin / finance_admin do not hold it; super_admin does via the
    // wildcard row. Grants below may narrow this, never widen it.
    bookings: ['view', 'update', 'cancel', 'assign', 'face_override'],
    providers: ['view', 'update', 'release'],
    payments: ['view'],
    refunds: ['view'],
    wallet: ['view'],
  },
  finance_admin: {
    users: ['view'],
    payments: ['view', 'update'],
    refunds: ['view', 'approve', 'reject', 'create', 'update'],
    payouts: ['view', 'update'],
    wallet: ['view', 'audit', 'credit_wallet', 'approve_high_value'],
    subscription: ['view', 'update'],
    settings: ['view'],
    // Finance & Revenue read surfaces. Each granular action gates ONE read
    // endpoint (never a broad finance-view catch-all). They are strictly
    // separate from `payouts:update` (payment execution) and `settings:edit`
    // (config writes): a read-only finance admin can see revenue/earnings/
    // transactions/tax/invoices/reconciliation but cannot move money or write
    // config. `invoice_generate` is deliberately ABSENT — producing statutory
    // documents is a Phase-3 write, granted only via the super_admin ceiling.
    finance: [
      'overview_view',
      'revenue_view',
      'provider_earnings_view',
      'tax_view',
      'transactions_view',
      'invoices_view',
      'reconciliation_view',
    ],
  },
  support_admin: {
    users: ['view'],
    bookings: ['view'],
    providers: ['view'],
    refunds: ['view'],
  },
};

export interface AdminIdentity {
  role?: string;
  admin_role?: string;
  permissions?: string[];
}

export const isAdminRole = (role?: string | null): role is AdminRole =>
  !!role && (ADMIN_ROLES as readonly string[]).includes(role.toLowerCase());

/**
 * The resource:action permissions a role is allowed to hold at most.
 * Used to seed `auth.admin_permissions` and to assert parity in tests.
 */
export const permissionsForRole = (adminRole?: string | null): string[] => {
  const role = (adminRole || '').toLowerCase();
  const matrix = PERMISSION_MATRIX[role];
  if (!matrix) return [];
  const out: string[] = [];
  for (const [resource, actions] of Object.entries(matrix)) {
    for (const action of actions) out.push(`${resource}:${action}`);
  }
  return out.sort();
};

/** True when `resource:action` sits inside the role's ceiling. */
export const roleAllows = (
  adminRole: string | undefined | null,
  resource: string,
  action: string
): boolean => {
  const role = (adminRole || '').toLowerCase();
  if (!role) return false; // unassigned admin → deny, never escalate
  const matrix = PERMISSION_MATRIX[role];
  if (!matrix) return false; // unknown sub-role → deny
  if (matrix['*'] && matrix['*'].includes('*')) return true;
  const allowed = matrix[resource];
  return !!allowed && (allowed.includes(action) || allowed.includes('*'));
};

/**
 * Ceiling AND grant. `permissions` entries that are not `resource:action`
 * shaped (e.g. admin-service's `AdminPermission` enum values) are ignored, so
 * an unrelated vocabulary can never accidentally deny a legitimate admin.
 */
export const hasAdminPermission = (
  identity: AdminIdentity | null | undefined,
  resource: string,
  action: string
): boolean => {
  if (!identity) return false;
  const adminRole = (identity.admin_role || '').toLowerCase();
  if (!roleAllows(adminRole, resource, action)) return false;

  const grants = (identity.permissions || []).filter(
    (p) => typeof p === 'string' && p.includes(':')
  );
  if (grants.length === 0) return true; // role matrix alone

  return grants.some((grant) => {
    const [grantResource, grantAction] = grant.split(':');
    return (
      (grantResource === '*' || grantResource === resource) &&
      (grantAction === '*' || grantAction === action)
    );
  });
};

/**
 * Boot-time parity assertion: fails fast when a service's own role map has
 * drifted from the canonical matrix (F10). Returns the offending roles.
 */
export const matrixDrift = (serviceMatrix: Record<string, unknown>): string[] => {
  const canonical = new Set(Object.keys(PERMISSION_MATRIX));
  const local = new Set(Object.keys(serviceMatrix));
  return [...canonical, ...local].filter((role) => !canonical.has(role) || !local.has(role));
};
