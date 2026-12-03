# Admin Authorization Vulnerability Report (read-only)

**Status:** audit complete, **no code changed**, awaiting approval.
**Date:** 2026-11-11
**Scope:** every admin authorization middleware and every admin route in `auth-service`,
`provider-service`, `booking-service`, `payment-service`, `refund-service`,
`notification-service`, `catalog-service`, `admin-service`.
**Companions:** `docs/migration-and-admin-authz-audit.md`, `docs/legacy-id-deprecation-audit.md`.

Nothing in this audit modified source, data or configuration.

---

## 0. Executive summary

There are **six independent admin authorization implementations**. Two are hardened
(`admin-service`, `payment-service`), four are not, and they disagree with each other.

The single defect that matters most:

> `booking-service/src/middleware/authMiddleware.ts:55-62` returns `next()` for **any** token with
> `role === 'admin'`. `auth-service` forces exactly that value into every admin access token
> (`services/sessionService.ts:43`). The permission matrix below that line is therefore **dead
> code for every real admin** — the `admin_role` scope is never evaluated.

Consequences, all reachable today with a plain support-admin login:

| Capability | Route | Should require | Actually requires |
|---|---|---|---|
| Approve / reject a refund | `refund-service` `POST /:id/action` | `refunds:approve` | any admin |
| Create a refund | `payment-service` `POST /api/payments/refunds` | `refunds:create` | any admin |
| Force a settlement / retry a payout | `booking-service` `POST /:id/admin-force-settlement`, `/admin-retry-payout` | `payouts:update` | any admin |
| Credit or debit a provider wallet | `provider-service` `POST /admin/providers/:id/adjust` | `wallet:credit_wallet` | any admin |
| Reconcile COD remittances | `payment-service` `POST /admin/cash-remittance/reconcile` | `payments:update` | any admin |
| Rotate an admin's role | `auth-service` `PATCH /admin/manage-admins/:id` | `admin_management:edit` | any admin whose permissions include `*:*` |

In the audited database **both** seeded admins hold the wildcard permission `*:*`
(`auth.admin_permissions`), so even the two hardened services grant them everything.

---

## 1. The six implementations

| # | Service | File | `checkPermission` behaviour | Live DB lookup | revocation |
|---|---|---|---|---|---|
| 1 | booking | `src/middleware/authMiddleware.ts:46-79` | **P0 bypass** — `role==='admin'`/`super_admin`/`!adminRole` → allow | yes (`/api/users/me`, Redis 300 s) | **none** |
| 2 | provider | `src/middleware/authMiddleware.ts:77-106` | checks `permissions[]` → matrix → `isSuperAdmin` | yes (`getUserById`) | `token_version`, `status==='blocked'` |
| 3 | payment | `src/middleware/authMiddleware.ts:35-71` | **hardened** — fails closed on missing sub-role | yes | none |
| 4 | auth | `src/middleware/authMiddleware.ts:83-96` | matrix + `permissions[]`, fails closed | yes | `token_version`, `blocked` only |
| 5 | refund | **no `checkPermission` at all** | n/a — `admin` = `role === 'admin'` | **none** | **none** |
| 6 | notification | **no `checkPermission` at all** | n/a | yes | none |
| 7 | admin-service | `src/middlewares/authMiddleware.ts:29-146` + `permissionMiddleware.ts:5-43` | **hardened** — `RolePermissionsMap`, super_admin explicit | yes (15 s cache) | `status`, `token_version` |

### 1.1 Confirmed bypass sites (exact lines)

```
booking-service/src/middleware/authMiddleware.ts
   55    if (
   56      userRole === 'admin' ||            <-- every admin token
   57      userRole === 'super_admin' ||
   58      adminRole === 'super_admin' ||
   59      !adminRole                          <-- unassigned = full access
   60    ) {
   61      return next();
   62    }

booking-service/src/middleware/authMiddleware.ts:163
   admin_role: user.admin_role || 'super_admin',     <-- default escalation

booking-service/src/middleware/authMiddleware.ts:102   (hasAdminPermission)
   if (!adminRole || adminRole === 'super_admin') return true;

provider-service/src/middleware/authMiddleware.ts:155
   admin_role: user.admin_role || decoded.admin_role || 'super_admin',

refund-service/src/middleware/authMiddleware.ts:67
   admin_role: (decoded.admin_role as any) || 'super_admin',   <-- claim trusted + default

refund-service/src/middleware/authMiddleware.ts:66
   role: decoded.role || 'customer',                            <-- claim trusted, no DB read

auth-service/src/controllers/user/authController.ts:314
   const effectiveAdminRole = admin.admin_role || 'super_admin';
auth-service/src/controllers/user/authController.ts:670
   const effectiveAdminRoleG = user.admin_role || (user.role === 'admin' ? 'super_admin' : undefined);
auth-service/src/controllers/admin/twoFactorController.ts:561
   const effectiveAdminRole = user.admin_role || 'super_admin';
```

Two of those three `auth-service` defaults are unreachable in practice because
`auth.admins.admin_role` is `NOT NULL DEFAULT 'super_admin'` (migration 035) — which is itself
finding **A14** below: the schema default *is* the escalation.

---

## 2. Root causes

### A1 — `role === 'admin'` is an unconditional pass (booking-service) · **Critical**
`auth-service` sets `role = 'admin'` for every admin token (`sessionService.ts:42-43`), so the
`userRole === 'admin'` branch at line 56 is true for 100 % of admin requests. The
`PERMISSION_MATRIX` lookup at lines 64-77 is unreachable for real admins. Confirmed by the
existing test at `booking-service/tests/securityAndWallet.test.ts:49-65`, which expects 403 for an
`{role:'admin'}` token without `admin_role` and receives `next()` instead (§6).

### A2 — missing sub-role defaults to `super_admin` (four places) · **Critical**
`!adminRole` → allow (booking), `|| 'super_admin'` (booking, provider, refund, auth login).
An admin whose `admin_role` is empty, misspelled, or absent from a trimmed token payload inherits
every privilege. The correct default is *deny*, as `payment-service:52-55` already implements.

### A3 — refund-service trusts token claims and never reads the database · **Critical**
`protect` HMACs the token and reads `decoded.role` / `decoded.admin_role` directly
(lines 64-68). Since `auth-service` deliberately does **not** put `admin_role` in the token
(`generateToken.ts:60-67` — only `id`, `token_version`, `role`, `subject_type`), the value is
*always* undefined → `'super_admin'`. Every refund action is therefore performed with
super-admin scope, and neither a block, a logout, a role downgrade nor a `token_version` bump
has any effect for up to **7 days** (the admin access-token TTL, `generateToken.ts:39-41`).

### A4 — no sub-role gate on financial routes · **Critical**
`refund-service/src/routes/refundRoutes.ts:24-29` — all five admin routes are
`protect, admin`. `notification-service` likewise. `payment-service` protects 3 of 15 admin
routes. `provider-service/src/routes/walletRoutes.ts:16-23` exposes wallet
credit/debit with no `checkPermission`.

### A5 — `*:*` grants everything everywhere · **High**
`auth.admin_permissions` contains the literal permission `*:*` for both admins. The
`hasPermission` implementations in `auth-service:68-73` and `provider-service:62-67` split on
`:` and match `('*','*')`, so **any** `resource:action` passes. Role separation is defeated even
where the matrix would have denied it: the `operations_admin` account can approve payouts today.
`admin-service` is unaffected — it compares against `AdminPermission` enum values, which `*:*`
does not match.

### A6 — no revocation in three services · **High**
`booking-service.protect` (115-189) verifies the JWT, fetches the profile, and **never compares
`token_version`, never inspects `status` or `isDeleted`** — it only checks `if (!user)`. Its Redis
profile cache (`line 151`, TTL 300 s) additionally keeps a *blocked* admin working for five
minutes even after the next request. `payment-service` and `notification-service` have the same
missing `token_version`/`status` check.

### A7 — inactive admins are not rejected by auth-service · **High**
`auth-service/src/middleware/authMiddleware.ts:123` rejects only
`isDeleted || status === 'blocked'`. An admin with `status = 'inactive'` still reaches
`/admin/manage-admins` (line 114-116). `admin-service` *does* enforce `status !== 'active'`
(`authMiddleware.ts:104`) — the two planes disagree, so a deactivated admin loses the dashboard
but keeps the API that manages admins.

### A8 — admin-service permission fallback to token claims · **Medium**
`admin-service/src/middlewares/authMiddleware.ts:130-132`:
`profile.permissions` if non-empty, **else `decoded.permissions`**. An admin who is downgraded
in the database to a role with no explicit permissions keeps whatever `permissions` array their
still-valid token carries. Likewise line 122 promotes `tokenRole === 'super_admin'` to full scope
when the live record has no usable `admin_role`. Both are bounded (tokens are signed by
`auth-service`, which does not emit those claims today) but they are latent privilege paths.

### A9 — `extraClaims` can overwrite `id`/`token_version` · **Low (latent)**
`auth-service/src/utils/generateToken.ts:60-64` spreads `extraClaims` **after** `id` and
`token_version`, so a caller that ever forwards request data into `extraClaims` could mint a
token for another subject. All current callers pass `{ subject_type: 'admin' }` only. The spread
order should be reversed (`...extraClaims` first, then the trusted fields).
`role` is safe — it is assigned after the spread (line 65-67).

### A10 — schema default is `super_admin` · **Medium**
`auth.admins.admin_role` is `NOT NULL DEFAULT 'super_admin'` (migration 035). Every insert that
does not name the column — including future seeds — silently creates a super admin.
`adminManagementController.ts:55` already defaults new admins to `'support_admin'`, so the
schema default contradicts the application policy and should become `'support_admin'` (or the
column should lose its default and become required at the call site).

### A11 — authorization matrix drift between services · **Medium**
`PERMISSION_MATRIX` is duplicated in booking, provider, payment and auth with different grants
(e.g. operations_admin gets `bookings:cancel` in booking but not in provider; auth adds
`users:view/update`). Divergence means a permission granted in one service is silently denied in
another for the same role. Only `admin-service` reads from a single `RolePermissionsMap`.

---

## 3. Route-by-route review

Legend: **G** = gated by a correct `resource:action` check · **N** = no sub-role gate (any admin)
· **B** = blocked only by the A1/A2 bypass (i.e. effectively N).

### Finance & settlements
| Route | Guard | Assessment |
|---|---|---|
| `provider-service` `GET /admin/settlements` | `checkPermission('payouts','view')` | G (but see A5) |
| `provider-service` `POST /admin/settlements/:id/action` | `checkPermission('payouts','update')` | G |
| `provider-service` `GET|POST /admin/settlement-batches*` | `checkPermission('payouts','view')` | G |
| `provider-service` `POST /admin/adjustments` | `checkPermission('wallet','credit_wallet')` + `adminFinanceLimiter` | G |
| `provider-service` `POST /admin/reconcile-settlements` (`providerRoutes.ts:275`) | `protect, admin` | **N** |
| `provider-service` `POST /admin/providers/:id/adjust` (`walletRoutes.ts:23`) | `protect, admin` | **N** — wallet mutation |
| `provider-service` `GET|POST /admin/reconciliation/*` (`walletRoutes.ts:16-17`) | `protect, admin` | N |
| `payoutRoutes.ts` `GET /`, `GET /:id`, `PUT /:id/status` | `checkPermission('payouts', view/update)` | G |
| `booking-service` `POST /:id/admin-force-settlement`, `admin-retry-settlement`, `admin-retry-payout`, `admin-payment-override`, `admin-mark-offline`, `admin-resend-link`, `admin-cancel-link` (`bookingRoutes.ts:129-135`) | `protect, admin` | **B** |
| `booking-service` `GET /:id/payment-collection-audit` (`:137`) | `protect, admin` | B |
| `payment-service` `GET /admin/revenue-metrics` (`:38`), `/admin/payments/razorpay-qr/reconciliation` (`:47`), `/admin/provider-collections` (`:68`), `/admin/dashboard-metrics` (`:69`), `/admin/cash-remittance/reconcile` (`:70`), `/admin/disputes/:id/resolve` (`:71`), `/reconciliation/daily` (`:81`), `/reconciliation/monthly-closing` (`:82`), `/cod/overview` (`:83`), `/exceptions` (`:84`), `POST /provider-collection/verify` (`:53`), `POST /:id/retry-link` (`:87`) | `protect, admin` | **N** |
| `payment-service` `GET /admin/stats` | `checkPermission('payments','view')` | G |

### Refunds
| Route | Guard | Assessment |
|---|---|---|
| `payment-service` `GET /refunds` | `checkPermission('refunds','view')` | G |
| `payment-service` `POST /refunds` (create) | `protect, admin` | **N** |
| `payment-service` `PUT /refunds/:id` (status) | `checkPermission('refunds','approve')` | G |
| **`refund-service` `POST /:id/action`, `PUT /policies`, `GET /audit`, `/pending`, `/stats`, `/policies`** | `protect, admin` | **N** — and A3 makes it super-admin |

### User management
| Route | Guard | Assessment |
|---|---|---|
| `auth-service` `GET /api/users` | `checkPermission('users','view')` | G for role-scoped admins; **B** today |
| `auth-service` `GET /admin-activity-logs` | `checkPermission('settings','view')` | G for role-scoped admins; B today |
| `auth-service` `GET /admin/deletion-requests`, `POST …/financial-action` (`userRoutes.ts:69-70`) | `protect, admin` | **B** — financial action on a deletion request |

### Provider management
| Route | Guard | Assessment |
|---|---|---|
| `booking-service` `GET /user/:userId`, `GET /debug-redispatch` (`:76`, `:36`) | `protect, admin` | **B** — `debug-redispatch` is an operational endpoint with no gate |
| `provider-service` `GET /admin/wallets`, `GET /admin/settlements` | matrix / `checkPermission` | mixed |

### Admin management
| Route | Guard | Assessment |
|---|---|---|
| `auth-service` `POST /admin/manage-admins` | `checkPermission('admin_management','create')` | G for role-scoped admins; **B** today. Additionally disabled unless `ENABLE_DIRECT_ADMIN_CREATION==='true'` (`adminManagementController.ts:17`) — fails closed, good |
| `auth-service` `GET /admin/manage-admins` | `checkPermission('admin_management','view')` | G / B today |
| `auth-service` `PATCH /admin/manage-admins/:id` | `checkPermission('admin_management','edit')` | G / B today — this is the role-assignment surface |
| `admin-service` all routes | `requirePermission(AdminPermission.X)` | **G — no gaps** (only `public.routes.ts` and `settings.routes.ts:/public` are unauthenticated, by design) |

### Super-admin authorization, verified separately
* `PERMISSION_MATRIX.super_admin = { '*': ['*'] }` (all four services) — consistent.
* `RolePermissionsMap.super_admin = Object.values(AdminPermission)` (admin-service) — consistent.
* `permissionMiddleware.ts:22` short-circuits `super_admin` before any permission string is read.
* Only `super_admin` may `freeze_wallet`/`unfreeze_wallet` (`provider-service:91-98`) — explicit and correct.
* `auth-service` self-demotion guard (`adminManagementController.ts:132`) prevents a super admin from
  demoting themselves — but there is no guard preventing a *different* super admin from demoting
  the last one, and no guard preventing `admin_management:edit` from promoting an account to
  `super_admin` without `confirmEscalation` (the confirmation only checks `ESCALATION_PERMISSIONS`
  in `permissions[]`, not `admin_role`).

---

## 4. Proposed fixes (not implemented — awaiting approval)

Ordered so that each step is independently shippable and testable.

**F1 — booking-service `checkPermission` (P0).** Delete lines 55-62. Keep only the explicit
`super_admin` short-circuit, then resolve `adminRole` against `PERMISSION_MATRIX`, and **deny when
`adminRole` is empty**. Mirror `payment-service:44-55` exactly.

**F2 — remove every `|| 'super_admin'` default (P0).** booking `:163`, provider `:155`,
refund `:67`, auth `authController:314,670`, `twoFactorController:561`. Replace with
`user.admin_role || undefined` and let the guards deny.

**F3 — refund-service: stop trusting claims (P0).** Replace the hand-rolled `verifyJwtHs256` +
claim read with the same `protect` shape used by `payment-service` (`jwt.verify` →
`getUserById` → `token_version`/`status` check). Add `checkPermission('refunds', …)` to the five
admin routes. This single change removes the "always super_admin" path and adds revocation.

**F4 — add the missing financial gates (P1).**
`payment-service:38,47,53,68,69,70,71,81,82,83,84,87` and `refundRoutes.ts:9` →
`checkPermission('payments', …)` / `('refunds', …)`;
`providerRoutes.ts:275` → `('payouts','update')`;
`walletRoutes.ts:16-23` → `('wallet', …)` (`'audit'`/`'credit_wallet'`);
`bookingRoutes.ts:129-137` → `('payouts','update')` / `('payments','update')` as appropriate;
`paymentRoutes.ts:53` `POST /provider-collection/verify` → `('payments','update')`.

**F5 — enforce revocation consistently (P1).** Add the `token_version` + `status !== 'active'`
checks to `booking-service`, `payment-service`, `notification-service` `protect`; drop the
booking profile cache TTL from 300 s to ≤15 s (matching `admin-service`) or bypass the cache for
admin tokens.

**F6 — auth-service inactive status (P1).** `authMiddleware.ts:123` →
`if (isDeleted || (status && status !== 'active'))`.

**F7 — remove the `*:*` grants (P1, data change — needs its own approval).**
Delete the two `auth.admin_permissions` rows with `permission = '*:*'` and let
`super_admin` rely on the matrix. Without this, F1/F4 change nothing for the two seeded accounts.

**F8 — schema default (P2).** Migration to change `auth.admins.admin_role` default from
`'super_admin'` to `'support_admin'`, or drop the default and require it at insert.

**F9 — admin-service claim fallbacks (P2).** Delete `decoded.permissions` fallback
(`authMiddleware.ts:130-132`) and the `tokenRole === 'super_admin'` promotion (line 122); deny
when the live record has no usable `admin_role`.

**F10 — single source of truth (P3).** Move `PERMISSION_MATRIX` into `shared`
(one exported constant) so the four services cannot drift; add a boot-time assertion that the
matrix and `RolePermissionsMap` agree on the role set.

**F11 — `extraClaims` spread order (P3).** `generateToken.ts:60-67` — spread `extraClaims` first,
then assign `id`, `token_version`, `role`.

**F12 — escalation confirmation (P2).** `adminManagementController.updateAdmin` should require
`confirmEscalation` when `admin_role` is being set to `super_admin` (currently only checked for
`permissions[]` contents at lines 7-8).

---

## 5. Required authorization test matrix

Each row is one negative or positive case from the brief. "Current" is what the code does **today**,
derived from reading the guard (and, where a test exists, from running it).

| # | Case | Route under test | Expected | Current | Verdict |
|---|---|---|---|---|---|
| T1 | Admin token **without** `admin_role` | `booking` `GET /api/bookings` (`bookings:view`) | 403 | **200** (A1) | **FAIL** |
| T2 | Admin token without `admin_role` | `booking` `PUT /:id` (`bookings:update`) | 403 | **200**; existing test `securityAndWallet.test.ts:49` fails | **FAIL** |
| T3 | `finance_admin` → super-admin-only op | `provider` `POST /admin/providers/:id/freeze-wallet` | 403 | 403 (provider `:91-98` checks `admin_role === 'super_admin'` exactly) — but only if `admin_role` survives A5 | PASS\* |
| T4 | `finance_admin` → `admin_management:edit` | `auth` `PATCH /admin/manage-admins/:id` | 403 | 403 in `auth-service.hasPermission` **unless** the account holds `*:*` (A5) | **FAIL** for `*:*` accounts |
| T5 | `support_admin` → approve payout | `provider` `POST /admin/settlements/:id/action` | 403 | **200** (A5 `*:*`, plus A1 in booking) | **FAIL** |
| T6 | `support_admin` → wallet adjustment | `provider` `POST /admin/providers/:id/adjust` | 403 | **200** (A4, no gate at all) | **FAIL** |
| T7 | `support_admin` → approve refund | `refund-service` `POST /:id/action` | 403 | **200** (A3 forces super_admin) | **FAIL** |
| T8 | Inactive admin (`status='inactive'`) | `auth` `PATCH /admin/manage-admins/:id` | 401/403 | **200** (A7) | **FAIL** |
| T9 | Blocked admin, valid token | `booking` any admin route | 403 | 200 for up to 300 s (cache) then 401 only if `me` reports blocked — booking never checks (A6) | **FAIL** |
| T10 | Admin after logout (`token_version` bump) | `booking`, `payment`, `notification`, `refund` admin route | 401 | 200 (no version check, A6/A3) | **FAIL** |
| T11 | `super_admin` on `payouts:update` | `provider` `PUT /api/payouts/:id/status` | 200 | 200 | PASS |
| T12 | `super_admin` on `admin_management:edit` | `auth` `PATCH /admin/manage-admins/:id` | 200 | 200 | PASS |
| T13 | `finance_admin` on `refunds:approve` | `payment` `PUT /api/payments/refunds/:id` | 200 | 200 | PASS |
| T14 | `operations_admin` on `bookings:assign` | `booking` `POST /:id/admin-assign` | 200 | 200 | PASS |
| T15 | `operations_admin` on `payouts:update` | `provider` settle action | 403 per matrix | **200** (A5 `*:*`) | **FAIL** |
| T16 | Customer token | any admin route | 403 | 403 (`admin` middleware) | PASS |
| T17 | Provider token | any admin route | 403 | 403 | PASS |
| T18 | No token | any admin route | 401 | 401 | PASS |
| T19 | Forged token (bad signature) | any admin route | 401 | 401 (all six verifiers) | PASS |
| T20 | Token with `admin_role:'super_admin'` claim but DB `support_admin` | `refund-service` admin route | 403 | **200** — claim wins (A3) | **FAIL** |
| T21 | Token with `permissions:['*:*']`, DB permissions empty | `admin-service` route | 403 | 403 — enum comparison, claim does not match (`permissionMiddleware.ts:27`) | PASS |
| T22 | Token with a stale `permissions` array after downgrade | `admin-service` route | 403 | **200** — claim fallback (A8) | **FAIL** |

\* T3 passes only while `admin_role` reaches the middleware; it is defeated by A2 for
unassigned admins.

**Existing test evidence** — `booking-service/tests/securityAndWallet.test.ts`
(`node node_modules/jest/bin/jest.js --forceExit tests/securityAndWallet.test.ts`):

```
PASS  should reject requests with missing authorization headers (7 ms)
PASS  should allow request with valid JWT signature (4 ms)
PASS  should prevent non-admin from accessing restricted resources (1 ms)
FAIL  should assign support_admin as default fallback role for unassigned admin users (2 ms)
PASS  should allow super_admin full permissions (1 ms)
PASS  should deny a customer from accessing another customer's booking (1 ms)
PASS  should prevent provider from modifying another provider's wallet balance (1 ms)
PASS  should accurately compute available balance subtracting reserved lead fees
PASS  should block booking acceptance if available balance is below lead fee requirement

Tests: 1 failed, 8 passed, 9 total
  at tests/securityAndWallet.test.ts:63
  expect(res.status).toHaveBeenCalledWith(403)   -> Number of calls: 0
  // request: { user: { _id:'admin_2', role:'admin' } }, checkPermission('bookings','update')
  // the guard called next() instead of denying
```

This is T2, failing, pre-existing, and independent of the datastore work.

---

## 6. Proposed test additions (to be written after approval)

* `booking-service/tests/adminAuthorization.test.ts` — T1, T2, T5, T6, T9, T10, T14 (unit-level,
  calling `checkPermission` with synthetic `req.user`, no DB).
* `provider-service/tests/adminAuthorization.test.ts` — T3, T5, T11, T15, plus a
  `hasPermission` table test covering each `PERMISSION_MATRIX` cell.
* `auth-service/tests/adminAuthorization.test.ts` — T4, T8, T12, T13, T22 — extend the existing
  `src/tests/adminPermissions.ts` harness (it already asserts sub-admin denials).
* `refund-service/tests/adminAuthorization.test.ts` — T7, T20 — requires F3 first.
* `admin-service/tests/permissionMiddleware.test.ts` — T21, T22 (pure unit test of
  `requirePermission`).
* A shared fixtures helper that mints admin tokens for each `admin_role` with a known
  `JWT_SECRET`, so all six suites exercise the same identities.

Every test must exist in **both** polarities: the denial AND a matching allow, so a fix that
denies everything does not pass the suite.

---

## 7. Verification performed

* Read in full: all six auth middlewares, `permissionMiddleware.ts`, `permissions.config.ts`,
  `types/permissions.ts`, `generateToken.ts`, `sessionService.ts`, `adminManagementController.ts`,
  `managementController.ts` (`getUserInternalById`), `refundRoutes.ts`, `paymentRoutes.ts`,
  `refundRoutes.ts` (payment), `payoutRoutes.ts`, `walletRoutes.ts`, `bookingRoutes.ts`.
* Grep sweeps for `checkPermission|hasAdminPermission|admin_role|role === 'admin'` across
  `**/src/**/*.ts`; `router.*admin*` across all route files; `requirePermission` across
  `admin-service/src/routes` (only the two intentionally public routes lack it).
* Route inventory of every admin surface in five services (`grep -n`, per file).
* Database evidence: `auth.admins` (2 rows: `super_admin`/active, `operations_admin`/active),
  `auth.admin_permissions` (`*:*` × 2), `auth.admins.admin_role` default,
  `auth.users where role='admin'` = 0 rows.
* Ran `booking-service/tests/securityAndWallet.test.ts` — 8 pass, 1 fail (T2).

**Not done, by instruction:** no source change, no test file added, no permission row deleted,
no production access.
