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
 *
 * ─── Why this file owns the ceiling ────────────────────────────────────────
 * There are two admin permission VOCABULARIES and they must not become two
 * ceilings:
 *
 *   - the canonical dotted one (`resource:action`), stored in
 *     `auth.admin_permissions` and resolved by booking / provider / payment /
 *     refund / auth through `hasAdminPermission()`;
 *   - the BFF (admin-service) PascalCase one (`AdminPermission` enum values
 *     such as `FINANCE_REVENUE_VIEW`), resolved by `requirePermission()`.
 *
 * The PascalCase vocabulary needs a ceiling of its own because several of its
 * keys (`DASHBOARD_VIEW`, `CHAT_VIEW`, `NOC_VIEW`, `AUDIT_VIEW`) have no
 * dotted equivalent at all. That ceiling used to live in
 * `admin-service/src/config/permissions.config.ts` as a SECOND copy of the
 * same fact, guarded only by a parity test — the classic way for two copies to
 * drift. It lives here now, and the admin-service copy is gone.
 *
 * Where the two vocabularies overlap (the granular Finance & Revenue read
 * keys), the PascalCase side is DERIVED from the dotted matrix instead of being
 * typed out again, so the overlap cannot drift either.
 */

export const ADMIN_ROLES = [
  'super_admin',
  'operations_admin',
  'finance_admin',
  'support_admin',
] as const;

export type AdminRole = (typeof ADMIN_ROLES)[number];

/**
 * Every role that identifies an ADMIN session, as it appears in a token's
 * `role` claim.
 *
 * The four roles above are the `admin_role` — what the account is allowed to
 * DO. `admin` is the generic admin role that predates them and still
 * identifies an admin session. auth-service (two files), the admin-service
 * middleware and the api-gateway each used to spell this list out themselves,
 * and the copies drifted.
 */
export const ADMIN_SESSION_ROLES = ['admin', ...ADMIN_ROLES] as const;

/**
 * True when `role` — a token's `role` claim — identifies an admin session.
 *
 * The comparison is exact, not case-folded: the caller decides how the claim
 * is normalised, so this helper cannot widen an allowlist on its own.
 */
export const isAdminSessionRole = (role?: string | null): boolean =>
  !!role && (ADMIN_SESSION_ROLES as readonly string[]).includes(role);

/**
 * The role spellings that identify an admin PRINCIPAL, as opposed to an admin
 * session.
 *
 * `super_admin` predates the sub-roles and still turns up in a token's `role`
 * claim, so a principal check has to accept it. This list is deliberately
 * narrower than ADMIN_SESSION_ROLES: a check that only asks "is this an admin
 * principal?" must not start accepting a sub-role as one, because a sub-role
 * is a scope and the principal check is the gate in front of it.
 */
export const GENERIC_ADMIN_ROLES = ['admin', 'super_admin'] as const;

/**
 * True when `role` identifies an admin principal.
 *
 * The comparison is exact, not case-folded: the caller decides how the claim
 * is normalised, so this helper cannot widen an allowlist on its own.
 */
export const isGenericAdminRole = (role?: string | null): boolean =>
  !!role && (GENERIC_ADMIN_ROLES as readonly string[]).includes(role);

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
    // The catalog surfaces (services, accessories, timeslot rules, offers,
    // banners) and the fee/commission engine. They used to be reachable by
    // every admin with an assigned sub-role, so the sidebar had to invent its
    // own key for them; spelling the cells out here lets the UI and the API
    // agree on one name.
    catalog: ['view', 'update'],
    fee_rules: ['view', 'update'],
    notifications: ['view', 'update'],
    subscription: ['view'],
    // Live Support & Chat. The admin BFF gates this surface with the
    // PascalCase CHAT_VIEW / CHAT_INTERVENE keys; the underlying
    // booking-service routes are gated with these dotted cells, so the API
    // and the control plane cannot disagree about who may intervene.
    //   CHAT_VIEW     -> operations_admin, support_admin
    //   CHAT_INTERVENE-> operations_admin only
    //   CHAT_MODERATE -> no sub-role holds it (super_admin only, by wildcard)
    chat: ['view', 'intervene'],
    // Support tickets. The admin panel resolves them under the same
    // Live Support surface as the chat, so the two roles that may open that
    // panel (operations_admin, support_admin) are the two that may read and
    // resolve a ticket. finance_admin holds neither.
    complaints: ['view', 'update'],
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
    // The fee/commission engine is money, so finance holds it. The catalog
    // proper (services, accessories, offers, banners) it does not.
    fee_rules: ['view', 'update'],
    notifications: ['view'],
    // Reports export customer and revenue data. The admin BFF gates the
    // Reports page with REPORT_EXPORT, which only finance_admin and
    // super_admin hold; the dotted cell mirrors that ceiling.
    reports: ['view'],
  },
  support_admin: {
    users: ['view'],
    bookings: ['view'],
    providers: ['view'],
    refunds: ['view'],
    catalog: ['view', 'update'],
    fee_rules: ['view'],
    notifications: ['view'],
    subscription: ['view'],
    // CHAT_VIEW parity with the admin BFF. support_admin may READ the
    // conversation list but may not intervene or moderate — the same split the
    // PascalCase ceiling draws (support_admin holds CHAT_VIEW, not
    // CHAT_INTERVENE / CHAT_MODERATE).
    chat: ['view'],
    complaints: ['view', 'update'],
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

// ─── Grant vocabulary ───────────────────────────────────────────────────────

/**
 * The grant spellings that mean "everything the role ceiling allows".
 *
 * They are NOT an escalation: the ceiling is always evaluated first, so a
 * wildcard grant can only ever reproduce the ceiling. They are not narrowing
 * either — a wildcard in the list therefore disables narrowing completely,
 * instead of being read as "the admin holds a permission literally named
 * `*:*`", which is how a super_admin holding the seeded `*:*` row used to be
 * locked out of every BFF route.
 */
export const WILDCARD_GRANTS = ['*', '*:*'] as const;

export const isWildcardGrant = (grant: unknown): boolean =>
  typeof grant === 'string' &&
  (WILDCARD_GRANTS as readonly string[]).includes(grant.trim());

/**
 * Narrowing check for the BFF (PascalCase) vocabulary.
 *
 * - no grant list → the ceiling alone applies;
 * - a wildcard grant → the ceiling alone applies (the wildcard grants
 *   everything the ceiling allows and narrows nothing);
 * - otherwise the grant list is an allow-list: the permission must be named,
 *   either by its PascalCase value or by its canonical dotted equivalent.
 */
export const grantAllows = (
  grants: string[] | undefined | null,
  permission: AdminPermission | string,
  dottedEquivalent?: string
): boolean => {
  const list = Array.isArray(grants)
    ? grants.filter((g): g is string => typeof g === 'string')
    : [];
  if (list.length === 0) return true; // no grant list → the ceiling alone
  if (list.some(isWildcardGrant)) return true; // wildcard → no narrowing
  return list.some(
    (g) => g === permission || (!!dottedEquivalent && g === dottedEquivalent)
  );
};

/**
 * True when a stored grant sits INSIDE the role's ceiling.
 *
 * A wildcard grant is inside by construction: it cannot exceed the ceiling
 * because the ceiling is always applied first.
 */
export const grantWithinRoleCeiling = (
  adminRole: string | undefined | null,
  grant: string
): boolean => {
  if (isWildcardGrant(grant)) return true;
  const role = (adminRole || '').toLowerCase();
  if (!role) return false;

  // PascalCase (BFF) vocabulary.
  const ceiling = ROLE_PERMISSION_CEILING[role] || [];
  if (ceiling.includes(grant as AdminPermission)) return true;

  // Dotted (canonical) vocabulary.
  if (grant.includes(':')) {
    const [resource, action] = grant.split(':');
    const allowed = (PERMISSION_MATRIX[role] || {})[resource];
    if (allowed && (allowed.includes(action) || allowed.includes('*'))) return true;
  }

  return false;
};

/**
 * The grants in `grants` that sit outside the role's ceiling.
 *
 * Used when an administrator record is written (auth-service admin
 * management) so an out-of-ceiling grant is refused at the door instead of
 * being stored and silently ignored at request time.
 */
export const grantsOutsideRoleCeiling = (
  adminRole: string | undefined | null,
  grants: string[] | undefined | null
): string[] =>
  (Array.isArray(grants) ? grants : []).filter(
    (g) => typeof g === 'string' && !grantWithinRoleCeiling(adminRole, g)
  );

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

  const raw = Array.isArray(identity.permissions) ? identity.permissions : [];
  // A wildcard grant means "everything the ceiling allows": it neither
  // narrows nor widens, and the ceiling above already fixed the limit.
  if (raw.some(isWildcardGrant)) return true;

  const grants = raw.filter((p) => typeof p === 'string' && p.includes(':'));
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

// ─── AdminPermission enum (moved from admin-service for cross-service use) ───

export enum AdminPermission {
  DASHBOARD_VIEW = 'DASHBOARD_VIEW',
  CHART_VIEW = 'CHART_VIEW',
  SEARCH_VIEW = 'SEARCH_VIEW',
  CUSTOMER_VIEW = 'CUSTOMER_VIEW',
  CUSTOMER_EDIT = 'CUSTOMER_EDIT',
  CUSTOMER_DELETE = 'CUSTOMER_DELETE',
  PROVIDER_VIEW = 'PROVIDER_VIEW',
  PROVIDER_KYC_APPROVE = 'PROVIDER_KYC_APPROVE',
  FINANCE_VIEW = 'FINANCE_VIEW',
  FINANCE_SETTLEMENT = 'FINANCE_SETTLEMENT',
  FINANCE_REFUND = 'FINANCE_REFUND',
  FINANCE_OVERVIEW_VIEW = 'FINANCE_OVERVIEW_VIEW',
  FINANCE_REVENUE_VIEW = 'FINANCE_REVENUE_VIEW',
  FINANCE_PROVIDER_EARNINGS_VIEW = 'FINANCE_PROVIDER_EARNINGS_VIEW',
  FINANCE_TAX_VIEW = 'FINANCE_TAX_VIEW',
  FINANCE_TRANSACTIONS_VIEW = 'FINANCE_TRANSACTIONS_VIEW',
  FINANCE_INVOICES_VIEW = 'FINANCE_INVOICES_VIEW',
  FINANCE_INVOICE_GENERATE = 'FINANCE_INVOICE_GENERATE',
  FINANCE_RECONCILIATION_VIEW = 'FINANCE_RECONCILIATION_VIEW',
  CHAT_VIEW = 'CHAT_VIEW',
  CHAT_INTERVENE = 'CHAT_INTERVENE',
  CHAT_MODERATE = 'CHAT_MODERATE',
  CHAT_EXPORT = 'CHAT_EXPORT',
  NOC_VIEW = 'NOC_VIEW',
  NOC_MAINTENANCE = 'NOC_MAINTENANCE',
  REPORT_EXPORT = 'REPORT_EXPORT',
  SETTINGS_EDIT = 'SETTINGS_EDIT',
  FEATURE_FLAG_EDIT = 'FEATURE_FLAG_EDIT',
  AUDIT_VIEW = 'AUDIT_VIEW',
}

/**
 * Canonical dotted-grant equivalents for the granular Finance & Revenue READ
 * keys (Correction C / gap G2).
 *
 * A stored per-admin grant may be spelled either as the PascalCase enum value
 * or as its canonical `resource:action` form, because `auth.admin_permissions`
 * rows are written in the dotted vocabulary that booking / provider / payment /
 * refund resolve through `hasAdminPermission`. Accepting both spellings stops a
 * dotted override from producing a false 403 on a legitimately granted admin.
 */
export const ADMIN_PERMISSION_CANONICAL_GRANT: Partial<Record<AdminPermission, string>> = {
  [AdminPermission.FINANCE_OVERVIEW_VIEW]: 'finance:overview_view',
  [AdminPermission.FINANCE_REVENUE_VIEW]: 'finance:revenue_view',
  [AdminPermission.FINANCE_PROVIDER_EARNINGS_VIEW]: 'finance:provider_earnings_view',
  [AdminPermission.FINANCE_TAX_VIEW]: 'finance:tax_view',
  [AdminPermission.FINANCE_TRANSACTIONS_VIEW]: 'finance:transactions_view',
  [AdminPermission.FINANCE_INVOICES_VIEW]: 'finance:invoices_view',
  [AdminPermission.FINANCE_RECONCILIATION_VIEW]: 'finance:reconciliation_view',
};

/**
 * The PascalCase keys of the granular Finance & Revenue READ surface, DERIVED
 * from the canonical dotted matrix.
 *
 * A key qualifies when its canonical dotted form is a `finance:<action>` cell
 * of `PERMISSION_MATRIX.finance_admin.finance`. Adding a cell to the matrix
 * therefore adds the matching BFF key automatically, and removing a cell
 * removes it — the two vocabularies cannot drift.
 */
const deriveFinanceReadCeiling = (): AdminPermission[] => {
  const financeActions = PERMISSION_MATRIX.finance_admin?.finance ?? [];
  return (Object.keys(ADMIN_PERMISSION_CANONICAL_GRANT) as AdminPermission[]).filter((key) => {
    const dotted = ADMIN_PERMISSION_CANONICAL_GRANT[key];
    if (!dotted || !dotted.startsWith('finance:')) return false;
    return financeActions.includes(dotted.slice('finance:'.length));
  });
};

/**
 * Role ceiling in the BFF (PascalCase) vocabulary.
 *
 * This is THE ceiling for the admin control plane — the single source of
 * truth. It was duplicated in `admin-service/src/config/permissions.config.ts`
 * and the two copies were kept in sync by hand (and by a parity test), which
 * is exactly the arrangement that lets an authorization drift unnoticed.
 *
 * A per-admin grant may NARROW this ceiling but can never widen it, and the
 * role set is asserted against `PERMISSION_MATRIX` at boot (see
 * `matrixDrift`).
 */
export const ROLE_PERMISSION_CEILING: Record<string, AdminPermission[]> = {
  super_admin: Object.values(AdminPermission),
  operations_admin: [
    AdminPermission.DASHBOARD_VIEW,
    AdminPermission.CHART_VIEW,
    AdminPermission.SEARCH_VIEW,
    AdminPermission.CUSTOMER_VIEW,
    AdminPermission.PROVIDER_VIEW,
    AdminPermission.PROVIDER_KYC_APPROVE,
    AdminPermission.NOC_VIEW,
    AdminPermission.CHAT_VIEW,
    AdminPermission.CHAT_INTERVENE,
    AdminPermission.AUDIT_VIEW,
  ],
  finance_admin: [
    AdminPermission.DASHBOARD_VIEW,
    AdminPermission.CHART_VIEW,
    AdminPermission.SEARCH_VIEW,
    AdminPermission.FINANCE_VIEW,
    AdminPermission.FINANCE_SETTLEMENT,
    AdminPermission.FINANCE_REFUND,
    AdminPermission.REPORT_EXPORT,
    AdminPermission.AUDIT_VIEW,
    // Finance & Revenue READ keys, derived from the canonical `finance`
    // resource (minus invoice_generate, a write). super_admin gets all via
    // Object.values.
    ...deriveFinanceReadCeiling(),
  ],
  support_admin: [
    AdminPermission.DASHBOARD_VIEW,
    AdminPermission.SEARCH_VIEW,
    AdminPermission.CUSTOMER_VIEW,
    AdminPermission.PROVIDER_VIEW,
    AdminPermission.NOC_VIEW,
    AdminPermission.CHAT_VIEW,
    AdminPermission.AUDIT_VIEW,
  ],
};

/**
 * The single admin guard for the BFF (admin-service).
 *
 * It gates a route on a specific AdminPermission:
 *
 *  1. no session → 401;
 *  2. no assigned sub-role → 403 (a principal type is not a scope);
 *  3. the role ceiling does not hold the permission → 403 (a stored grant can
 *     never manufacture access);
 *  4. the grant list narrows the ceiling and does not name the permission →
 *     403.
 *
 * There is no `super_admin` shortcut: `super_admin`'s ceiling is every
 * permission, so the same four steps produce the same outcome without a
 * bypass that would also skip the grant narrowing.
 */
export const requirePermission = (permission: AdminPermission) => {
  return (req: any, res: any, next: () => void): void => {
    const user = req?.user;

    const deny = (status: number, message: string, errorCode: string): void => {
      res.status(status).json({
        success: false,
        message,
        errorCode,
        correlationId: req?.correlationId || `corr_${Date.now()}`,
        timestamp: new Date().toISOString(),
      });
    };

    if (!user || !user.role) {
      deny(401, 'Authentication required: no active admin session', 'UNAUTHENTICATED');
      return;
    }

    // Keyed on the ASSIGNED sub-role, which authMiddleware resolves from the
    // live admin record only (F9). `role` is the principal type ('admin'), not
    // a scope, so it must never be read here (F1).
    const adminRole = (user.admin_role || '').toLowerCase();
    if (!adminRole) {
      deny(403, 'Forbidden: no admin role assigned to this account', 'FORBIDDEN_NO_ADMIN_ROLE');
      return;
    }

    // ── Ceiling: hard gate ────────────────────────────────────────────────
    // An unknown role resolves to an empty ceiling and is therefore denied.
    const ceiling = ROLE_PERMISSION_CEILING[adminRole] || [];
    if (!ceiling.includes(permission)) {
      deny(
        403,
        `Forbidden: role '${adminRole}' may not hold '${permission}'`,
        'FORBIDDEN_PERMISSION'
      );
      return;
    }

    // ── Grant: may narrow, never widen ─────────────────────────────────────
    const grants = Array.isArray(user.permissions) ? user.permissions : [];
    const dottedGrant = ADMIN_PERMISSION_CANONICAL_GRANT[permission];
    if (!grantAllows(grants, permission, dottedGrant)) {
      deny(
        403,
        `Forbidden: Missing required permission [${permission}] for role [${adminRole}]`,
        'FORBIDDEN_PERMISSION'
      );
      return;
    }

    next();
  };
};

// ─── The one resolution used by every admin surface ────────────────────────
//
// Two vocabularies exist (dotted `resource:action` and the BFF PascalCase
// enum) and two consumers existed for each of them: the API guards, which
// resolve a single permission at request time, and the admin sidebar, which
// used to carry a THIRD, hand-written copy of the role rules. That third copy
// is what drifted: the sidebar offered pages whose API answered 403, and it
// hid pages whose API would have allowed them.
//
// The helpers below are the single resolution both consumers use. They live
// here, next to the matrix they read, so a role change cannot leave a second
// opinion lying around in the UI.

/**
 * Permissions that only the wildcard ceiling holds.
 *
 * `admin_management:*` is reachable by every super_admin through the wildcard
 * row but is spelled out in no role row, so it would be invisible to any
 * consumer that expands the matrix into a concrete list. Listing it here
 * keeps the expansion exhaustive without weakening the grant rules (an
 * explicit `admin_management:*` grant is still refused for every role, which
 * is what `grantWithinRoleCeiling` decides).
 *
 * `wallet:freeze_wallet` / `wallet:unfreeze_wallet` are in the same position:
 * provider-service exposes the two endpoints, no sub-role row grants them,
 * and only the wildcard ceiling (super_admin) may call them. They are spelled
 * out here so the UI can ASK for them — the admin partners table used to offer
 * a "Freeze / Unfreeze Wallet (Super Admin Only)" button to every admin who
 * could see the table, and the request then answered 403 for everyone but a
 * super_admin.
 */
export const SUPER_ADMIN_ONLY_PERMISSIONS = [
  'admin_management:view',
  'admin_management:create',
  'admin_management:edit',
  'admin_management:deactivate',
  'wallet:freeze_wallet',
  'wallet:unfreeze_wallet',
  // Deleting a customer account. The admin BFF keeps the equivalent
  // PascalCase key (CUSTOMER_DELETE) out of every sub-role ceiling as well,
  // so both vocabularies say the same thing: only super_admin may delete.
  'users:delete',
  // Moderating a chat conversation. CHAT_MODERATE is in the BFF enum but in
  // no sub-role ceiling, so the dotted cell mirrors that: super_admin only.
  'chat:moderate',
] as const;

/**
 * Every `resource:action` cell the matrix knows about.
 *
 * This is the catalogue a consumer resolves against. A permission that is not
 * in it belongs to no role, so no admin — not even a super_admin, whose
 * wildcard is expanded into this catalogue — holds it. That is deliberate: it
 * turns a typo in a permission name into an invisible entry instead of a
 * silently over-permissive one.
 */
export const KNOWN_DOTTED_PERMISSIONS: readonly string[] = (() => {
  const cells = new Set<string>();
  for (const matrix of Object.values(PERMISSION_MATRIX)) {
    for (const [resource, actions] of Object.entries(matrix)) {
      if (resource === '*') continue;
      for (const action of actions) cells.add(`${resource}:${action}`);
    }
  }
  for (const permission of SUPER_ADMIN_ONLY_PERMISSIONS) cells.add(permission);
  return [...cells].sort();
})();

/**
 * True when the role's CEILING holds `permission`.
 *
 * Accepts either vocabulary. An unknown or unassigned role is DENIED — never
 * escalated to a "least privileged" role — and a permission no role holds is
 * denied for everyone except a wildcard ceiling, which is the whole point of
 * the wildcard.
 */
export const adminRoleAllows = (
  adminRole: string | undefined | null,
  permission: string
): boolean => {
  const role = (adminRole || '').toLowerCase();
  if (!role) return false; // unassigned admin → deny
  const matrix = PERMISSION_MATRIX[role];
  if (!matrix) return false; // unknown role → deny

  // BFF (PascalCase) vocabulary.
  const ceiling = ROLE_PERMISSION_CEILING[role] || [];
  if (ceiling.includes(permission as AdminPermission)) return true;

  // Dotted (canonical) vocabulary.
  if (permission.includes(':')) {
    if (matrix['*'] && matrix['*'].includes('*')) return true;
    const [resource, action] = permission.split(':');
    const allowed = matrix[resource];
    return !!allowed && (allowed.includes(action) || allowed.includes('*'));
  }

  return false;
};

/**
 * The permissions an admin actually holds: the role ceiling narrowed by the
 * per-admin grant list.
 *
 * This is what a consumer that cannot call the API per menu item needs — the
 * admin sidebar, for one. It is the same computation the request-time guards
 * perform, resolved once, so the UI and the API cannot disagree about what a
 * given admin may see.
 *
 * A wildcard ceiling is expanded into the concrete catalogue rather than
 * reported as `*`, so membership is an exact test: a permission that no role
 * spells out is held by nobody.
 */
export const effectiveAdminPermissions = (
  identity: AdminIdentity | null | undefined
): string[] => {
  if (!identity) return [];
  const role = (identity.admin_role || '').toLowerCase();
  const matrix = PERMISSION_MATRIX[role];
  if (!matrix) return []; // unknown role → holds nothing

  const raw = Array.isArray(identity.permissions) ? identity.permissions : [];
  const grants = raw.filter((g): g is string => typeof g === 'string');
  const narrowing = grants.length > 0 && !grants.some(isWildcardGrant);

  const grantAllowsDotted = (permission: string): boolean => {
    if (!narrowing) return true; // no grant list, or a wildcard → ceiling alone
    const [resource, action] = permission.split(':');
    return grants.some((g) => {
      const [grantResource, grantAction] = g.split(':');
      return (
        (grantResource === '*' || grantResource === resource) &&
        (grantAction === '*' || grantAction === action)
      );
    });
  };

  const out = new Set<string>();

  // Dotted (canonical) vocabulary.
  const ceilingCells: string[] = [];
  if (matrix['*'] && matrix['*'].includes('*')) {
    ceilingCells.push(...KNOWN_DOTTED_PERMISSIONS);
  } else {
    for (const [resource, actions] of Object.entries(matrix)) {
      if (resource === '*') continue;
      for (const action of actions) ceilingCells.push(`${resource}:${action}`);
    }
  }
  for (const cell of ceilingCells) {
    if (grantAllowsDotted(cell)) out.add(cell);
  }

  // BFF (PascalCase) vocabulary.
  for (const key of ROLE_PERMISSION_CEILING[role] || []) {
    const dotted = ADMIN_PERMISSION_CANONICAL_GRANT[key];
    if (grantAllows(grants, key, dotted)) out.add(key);
  }

  return [...out].sort();
};
