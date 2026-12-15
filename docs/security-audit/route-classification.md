# Route Classification Inventory

Every HTTP route registration in the BharatClap backend, classified by its **effective**
authentication / authorization chain.

- Generator: [`scripts/audit-route-classification.mjs`](../../scripts/audit-route-classification.mjs)
- Machine-readable inventory: [`route-classification.json`](./route-classification.json) (751 rows)
- Human report: [`route-classification.txt`](./route-classification.txt)
- Regenerate: `node scripts/audit-route-classification.mjs` (add `--json` for the JSON dump, or a
  service name such as `provider-service` to narrow the run)

This document satisfies the P0 requirement *"classify every registration as public,
user-authenticated, admin-permissioned or internal-only, prioritizing admin writes and sensitive
reads"*, and acceptance criterion 1 (*"every route has an explicitly documented authn/authz
classification"*).

---

## 1. Classification vocabulary

| Class | Meaning | Identifying guards |
| --- | --- | --- |
| `public` | No authentication of any kind | none |
| `optional-auth` | Authentication is attempted but not required; behaviour changes when a token is present | `optionalProtect`, `optionalProtectStrict` |
| `user-authenticated` | A real user token is required | `protect`, `providerOnly`, `customerOnly`, `requireRole`, `requireAuth`, `verifyToken` |
| `admin-role` | An authenticated admin, but **no** matrix permission check | `admin`, `authMiddleware` |
| `admin-permissioned` | An authenticated admin **and** a permission-matrix check | `checkPermission`, `checkAnyPermission`, `requirePermission` |
| `internal-only` | Service-to-service only; `x-internal-service-key` required | `internalAuth` |

Two admin permission vocabularies coexist and are recorded verbatim in the `perm` column:

- **Dotted `resource:action`** — the canonical matrix in
  [`shared/src/auth/adminPermissions.ts`](../../shared/src/auth/adminPermissions.ts), enforced by
  `checkPermission` / `checkAnyPermission` in the domain services (e.g. `providers:view`,
  `catalog:update`, `payments:view`).
- **PascalCase BFF enum** — `requirePermission(AdminPermission.X)` in admin-service
  (e.g. `admin-service:CHART_VIEW`, `admin-service:NOC_VIEW`). Recorded with the
  `admin-service:` prefix so the two are never confused.

## 2. How the effective chain is resolved

A registration line is **not** the whole story. The classifier resolves, in order:

1. **App-wide middleware** declared in `src/app.ts` *before* the mount (`app.use(authMiddleware)`
   in admin-service protects every route of every router mounted after line 55).
2. **Mount-site guards** (`app.use('/api/internal', internalRoutes, internalAuth)`).
3. **Router-level `router.use(...)`**, honouring Express ordering — a `router.use(protect)` at line
   40 does **not** protect a route registered at line 12.
4. **Nested router mounts** inside a router file, recursively.
5. **Inline guards** on the registration line itself.
6. **Composite (OR) guards** — see below.
7. **Array paths** — `app.get(['/health', '/health/live'], …)` is one registration that produces
   one row per path.
8. **App-level registrations** — liveness / readiness / metrics handlers registered directly on
   `app` are real endpoints and are classified like any other.

### Composition rule

- Guards written **together** form an **AND** → the **strongest** guard decides
  (`protect + admin + checkPermission(...)` → `admin-permissioned`).
- Branches of a **composite guard** form an **OR** → the **weakest** protective branch decides.
  A guard that accepts *either* an internal service key *or* an admin JWT is therefore
  `admin-role`, not `internal-only`.
- A composite that only **refines** an already-protected route (one branch unprotected) is not an
  alternative; the route keeps the classification of its other guards. This is how
  `adminListGuard` in `provider-service/src/routes/kitOrderRoutes.ts` is treated — it applies
  `checkPermission('providers','view')` only for admin principals on a route that is already
  `protect`-ed.

Guard identifiers are matched against source with string literals and comments stripped, so a path
or label containing `admin` (e.g. `createLivenessHandler('admin-service')`) is never mistaken for
the `admin` guard.

### Composite guards found

10 registrations use a composite guard; both definitions were resolved from source
(`booking-service/src/routes/dashboardRoutes.ts` / `chartRoutes.ts`, and
`notification-service/src/middleware/authMiddleware.ts`):

| Composite | Branches | Rows |
| --- | --- | --- |
| `adminOrInternal` | `internal-only` \| `admin-role` | 8 |
| `internalOrAdmin` | `internal-only` \| `admin-role` | 2 |

**Unresolved guard identifiers: 0.** Every guard-shaped identifier on a registration line was
resolved to a definition, so no route is classified by omission.

## 3. Totals

**751 registrations** (one row per method + path; an Express array-path registration contributes
one row per path).

| Classification | Writes | Reads | Total |
| --- | ---: | ---: | ---: |
| `admin-permissioned` | 152 | 178 | **330** |
| `user-authenticated` | 124 | 72 | **196** |
| `public` | 38 | 81 | **119** |
| `internal-only` | 56 | 19 | **75** |
| `admin-role` | 9 | 19 | **28** |
| `optional-auth` | 2 | 1 | **3** |
| **Total** | **381** | **370** | **751** |

**Unmounted routers: 0.** Every router file under a service `src/` that declares registrations is
reachable from that service's entry point.

## 4. Per-service breakdown

| Service | public | optional-auth | user-auth | admin-role | admin-permissioned | internal-only | Total |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| admin-service | 10 | 0 | 0 | 4 | 66 | 0 | 80 |
| api-gateway | 9 | 0 | 0 | 0 | 0 | 0 | 9 |
| auth-service | 27 | 3 | 17 | 9 | 10 | 10 | 76 |
| booking-service | 15 | 0 | 88 | 12 | 47 | 20 | 182 |
| catalog-service | 27 | 0 | 2 | 0 | 74 | 2 | 105 |
| notification-service | 5 | 0 | 6 | 2 | 19 | 0 | 32 |
| payment-service | 7 | 0 | 17 | 0 | 15 | 15 | 54 |
| provider-service | 13 | 0 | 65 | 1 | 91 | 27 | 197 |
| refund-service | 6 | 0 | 1 | 0 | 8 | 1 | 16 |
| **Total** | **119** | **3** | **196** | **28** | **330** | **75** | **751** |

## 5. Public surface (119) — reviewed, all intentional

### 5.1 Liveness / readiness / metrics probes (47)

Registered directly on `app`, unauthenticated by design, and consumed by Docker healthchecks and
the load balancer:

- `GET /health`, `/health/live`, `/ready`, `/health/ready`, `/metrics` on every service
  (auth 5001, catalog 5002, provider 5003, booking 5004, payment 5005, notification 5006,
  refund 5007, api-gateway 5000).
- admin-service additionally exposes `/api/v1/admin/health` and `/api/v1/admin/ready`
  (declared **before** `app.use(authMiddleware)` at `admin-service/src/app.ts:55`).
  `GET /metrics` and `GET /api/v1/admin/metrics` are declared **after** it and are therefore
  `admin-role`, not public.

### 5.2 Public writes (38)

| Group | Count | Routes |
| --- | ---: | --- |
| Auth entry points | 21 | `POST /api/users/{register,login,google-login,refresh,logout,verify-otp,forgot-password,verify-reset-otp,reset-password}`, `POST /api/users/deletion/{request-otp,verify-otp}`, `POST /api/users/admin/login`, `POST /api/users/admin/password-reset/{request,confirm}`, `POST /api/users/admin/2fa/{setup,verify-setup,verify,recover}`, `POST /api/users/admin/handover/{accept,confirm}`, `POST /api/users/referrals/verify` |
| Contact intake | 1 | `POST /api/contact` |
| Payment / telephony webhooks | 9 | `POST /api/payments/webhook`, `POST /api/payments/razorpay-qr/webhook`, `POST /api/providers/webhooks/razorpay`, `…/razorpay-payouts`, `…/razorpay-fund-account-validation`, `POST /api/providers/onboarding/webhook`, `POST /api/refunds/webhook`, `POST /api/masking/webhooks/telephony/{incoming,call-status}` |
| Public computation / intake | 7 | `POST /api/client-errors`, `POST /api/bookings/check-availability`, `POST /api/pricing/quote`, `POST /api/v1/pricing/quote`, `POST /api/coupons/validate`, `POST /api/serviceability/waitlist`, `POST /api/providers/validate-multi-schedule` |

Webhook receivers carry no user guard because the caller is the payment / telephony provider, not a
session. Each one was verified to authenticate inside the handler and to **fail closed**:

| Receiver | Mechanism |
| --- | --- |
| `POST /api/payments/webhook`, `POST /api/payments/razorpay-qr/webhook` | `x-razorpay-signature` HMAC via the shared `resolveWebhookSecret`; a missing secret *or* a committed `<...>` placeholder rejects the request |
| `POST /api/refunds/webhook` | same header, `crypto.timingSafeEqual` comparison (`refund-service/src/controllers/webhookController.ts`) |
| `POST /api/providers/webhooks/razorpay`, `/razorpay-payouts`, `/razorpay-fund-account-validation`, `POST /api/providers/onboarding/webhook` | same header; payout and fund-account handlers resolve their own dedicated secret first |
| `POST /api/masking/webhooks/telephony/{incoming,call-status}` | `x-webhook-secret` header (`booking-service/src/modules/masking/webhookSecret.ts`); an unset `TELEPHONY_WEBHOOK_SECRET` returns 503 in production and only unsigned in non-production |

They must stay behind the gateway so the signature check is the only accepted path.

### 5.3 Public reads (33)

| Group | Count | Routes |
| --- | ---: | --- |
| Platform settings / legal | 4 | `GET /api/v1/public/settings`, `/api/v1/public/legal/:slug`, `/api/v1/platform/settings`, `/api/v1/platform/legal/:slug` |
| Customer BFF | 2 | `GET /api/customer/home`, `/api/customer/service/:id` |
| Catalogue | 19 | `GET /api/cities`, `/api/categories`, `/api/categories/home-bundle`, `/api/categories/:id`, `/api/services`, `/api/services/:id`, `/api/services/booking-overview/:id`, `/api/services/:serviceId/related`, `/api/services/:serviceId/content`, `/api/sub-services`, `/api/sub-services/:id`, `/api/coupons`, `/api/memberships`, `/api/settings`, `/api/timeslot-rules/available`, `/api/accessories`, `/api/accessories/:id`, `/api/serviceability`, `/api/serviceability/cities` |
| Provider discovery | 3 | `GET /api/providers/check-availability`, `/api/provider-services/:providerId`, `/api/starter-kits` |
| Policy reads | 4 | `GET /api/bookings/cancellation-policy`, `/api/admin/refund-policy`, `/api/admin/reschedule-policy`, `/api/admin/grace-policy` |
| Public reviews | 1 | `GET /api/reviews/provider/:providerId` |

`GET /api/starter-kits` is the catalogue listing only — it exposes no provider-owned order data.
The corresponding write path (`POST /api/kit-orders`) is an authenticated, provider-owned endpoint
scoped by the token identity.

### 5.4 One catalogue metrics endpoint

`GET /api/services/metrics/prometheus` (`catalog-service/src/routes/serviceRoutes.ts:37`) is public.
It is the only non-probe metrics route in the public set — see finding **F-02**.

## 6. Internal-only surface (75)

Service-to-service endpoints requiring `x-internal-service-key`.

- **51** live under an `/internal` path segment.
- **24** do **not**, and were individually verified to carry `internalAuth` inline. They are:

  | Service | Routes |
  | --- | --- |
  | auth-service | `GET /api/users/stats`, `POST /api/users/batch`, `POST /api/address/batch`, `POST /api/addresses/batch`, `POST /api/locations/batch` |
  | booking-service | `POST /api/bookings/batch`, `GET /api/bookings/provider/:providerId/stats`, `POST /api/bookings/provider-stats-batch` |
  | catalog-service | `POST /api/batch` |
  | payment-service | `GET /api/user-memberships`, `GET /api/user-memberships/stats`, `GET /api/user-memberships/user/:userId/active`, `POST /api/user-memberships/{purchase,renew,check-expirations}`, `GET /api/coupon-usages`, `GET /api/coupon-usages/stats`, `GET /api/coupon-usages/daily`, `DELETE /api/coupon-usages`, `POST /api/payments/create-collection-link` |
  | provider-service | `POST /api/providers/batch`, `POST /api/providers/by-user-ids`, `POST /api/providers/socket-emit`, `GET /api/providers/stats` |

A missing `/internal` path segment is therefore **not** a missing guard anywhere in the inventory.

`provider-service/src/routes/internalRoutes.ts` was hardened as part of this audit: the router now
applies `router.use(internalAuth)` at router level and all eight previously inline key comparisons
were removed, so no registration in that file can be reached without the key.

## 7. Admin-role surface (28) — admin identity, no matrix permission

These routes require an authenticated admin but do not consult the permission matrix. They are
listed in full because they are the residual gap between "is an admin" and "is allowed to do this".

| Method | Path | Source |
| --- | --- | --- |
| GET | `/metrics`, `/api/v1/admin/metrics` | `admin-service/src/app.ts:70` |
| GET | `/api/v1/admin/settings/public`, `/api/admin/settings/public` | `admin-service/src/routes/settings.routes.ts:9` |
| POST | `/api/users/admin/credentials` | `auth-service/src/routes/userRoutes.ts:191` |
| POST | `/api/users/admin/2fa/reset` | `auth-service/src/routes/userRoutes.ts:206` |
| GET | `/api/users/admin/2fa/status` | `auth-service/src/routes/userRoutes.ts:207` |
| POST | `/api/users/admin/2fa/initiate-setup` | `auth-service/src/routes/userRoutes.ts:208` |
| POST | `/api/users/admin/2fa/change` | `auth-service/src/routes/userRoutes.ts:209` |
| POST | `/api/users/admin/handover/initiate` | `auth-service/src/routes/userRoutes.ts:212` |
| GET | `/api/users/admin/handover/status` | `auth-service/src/routes/userRoutes.ts:213` |
| POST | `/api/users/admin/handover/cancel` | `auth-service/src/routes/userRoutes.ts:214` |
| POST | `/api/users/admin/deletion-requests/:requestId/financial-action` | `auth-service/src/routes/userRoutes.ts:132` |
| GET | `/api/admin/dashboard/stats` | `booking-service/src/routes/dashboardRoutes.ts:16` (`adminOrInternal`) |
| GET | `/api/admin/dashboard/live-kpis`, `/api/admin/dashboard/live-queue` | `booking-service/src/routes/dashboardRoutes.ts:17-18` |
| GET | `/api/admin/charts/revenue-chart`, `/booking-chart`, `/order-status`, `/service-distribution`, `/provider-performance`, `/peak-time-heatmap`, `/recent-reviews` | `booking-service/src/routes/chartRoutes.ts:24-30` (`adminOrInternal`) |
| GET | `/api/admin/reschedule-policy/versions` | `booking-service/src/routes/reschedulePolicyRoutes.ts:20` |
| GET | `/api/admin/grace-policy/versions` | `booking-service/src/routes/gracePolicyRoutes.ts:16` |
| POST | `/api/notifications/enqueue`, `/api/notifications/email` | `notification-service/src/routes/notificationRoutes.ts:27,31` (`internalOrAdmin`) |
| GET | `/api/accessory-orders` | `provider-service/src/routes/accessoryOrderRoutes.ts:15` |

See finding **F-03**.

## 8. Optional-auth (3)

| Method | Path | Guard |
| --- | --- | --- |
| POST | `/api/users/deletion/initiate` | `optionalProtectStrict` |
| GET | `/api/users/deletion/status/:requestId` | `optionalProtectStrict` |
| POST | `/api/users/send-otp` | `optionalProtect` |

These accept an unauthenticated caller by design (account-deletion and OTP flows must work before
a session exists) and narrow their behaviour when a token is present.

## 9. User-authenticated (196) and admin-permissioned (330)

- **196 user-authenticated** routes (124 writes, 72 reads) require a real user token. Provider- and
  customer-owned resources in this set are scoped by the authenticated identity, not by a
  request-supplied ID.
- **330 admin-permissioned** routes (152 writes, 178 reads) carry an explicit matrix check. Every
  row has a non-empty `perm` value — there is no route classified as permissioned without a named
  permission. The most used permissions are `providers:view` (33), `catalog:update` (33),
  `providers:update` (26), `catalog:view` (16), `admin-service:CHART_VIEW` (14),
  `payments:view` / `payments:update` (12 each).

## 10. Findings

### F-01 — Public coupon list exposed marketing budget and burn rate — **FIXED**

`GET /api/coupons` returned `SELECT c.*` from `catalog.coupons` to unauthenticated callers, so
`total_budget`, `current_budget_spent`, `usage_limit`, `current_global_usage` and `per_user_limit`
were publicly readable. The coupon **code** is intentionally public (the Flutter coupon sheet reads
this endpoint and `POST /api/coupons/validate` decides the discount), but the budget and burn-rate
columns are not.

Fix:

- `catalog-service/src/controllers/couponController.ts` — added `PUBLIC_COUPON_FIELDS` and
  `toPublicCoupon()`; `getAllCoupons` now returns a projection and caches under
  `catalog:coupons:public:page:…:limit:…`. A new `getAllCouponsAdmin` returns the full row under
  `catalog:coupons:admin:page:…:limit:…`. Both keys are covered by the existing
  `deleteCache('catalog:coupons:*')` invalidation.
- `catalog-service/src/routes/couponRoutes.ts` — added
  `GET /admin` behind `protect, admin, checkPermission('catalog','view')`.
- `api-gateway/src/app.ts` — a method-aware exact-path proxy rewrites `GET /api/admin/coupons` to
  `/api/coupons/admin`; the existing prefix proxy still maps `POST/PUT/DELETE` and
  `stats`/`analytics` onto `/api/coupons`.
- `frontend/components/user/offers/OffersPage.tsx` — repointed from `/api/admin/coupons` to the
  public `/coupons`; every field the page reads is inside the public projection.
- Regression suite: `catalog-service/tests/couponPublicProjection.test.ts` (10 tests) asserts the
  budget columns never appear publicly, the admin route returns 401/403/200 correctly, and a cached
  admin row is never served to a public caller.

### F-02 — `GET /api/services/metrics/prometheus` is public while its sibling is permissioned — **OPEN, low**

`catalog-service/src/routes/serviceRoutes.ts:36-37`:

```ts
router.get('/cache-metrics',      protect, admin, checkPermission('catalog', 'view'), getCatalogCacheMetrics);
router.get('/metrics/prometheus', getCatalogPrometheusMetrics);
```

The payload is cache counters only (hits, misses, invalidations, latency) — no customer, provider
or financial data — so the exposure is operational, not sensitive. It is nonetheless inconsistent
with the adjacent route and should either take the same `catalog:view` gate or be restricted to
loopback/scrape-only access. Not fixed in this pass because changing it risks breaking an existing
Prometheus scrape job that has no admin credential.

### F-03 — 28 admin routes carry no permission-matrix check — **OPEN, informational**

Section 7 lists them. The most sensitive are:

- `POST /api/users/admin/deletion-requests/:requestId/financial-action` (auth-service) — a
  financial action on an account-deletion request, gated only on "is an admin".
- `POST /api/users/admin/credentials`, `POST /api/users/admin/2fa/*`, `POST /api/users/admin/handover/*`
  (auth-service) — credential and 2FA administration. Arguably correct to restrict to any admin
  (a `super_admin`-only gate could lock an operator out of their own 2FA), but the decision should
  be explicit rather than incidental.
- `GET /api/accessory-orders` (provider-service) — an admin-wide order listing with no
  `orders:view`-equivalent check. This is the clearest candidate for a matrix permission.

The 8 `adminOrInternal` dashboard/chart routes and the 2 `internalOrAdmin` notification routes are
correctly classified as `admin-role`: they accept **either** an internal service key or an admin
JWT, so an admin of any role can read them.

### F-04 — `/api/admin/*` policy reads are public at the service, admin-gated at the gateway — **informational**

`GET /api/admin/refund-policy`, `/api/admin/reschedule-policy` and `/api/admin/grace-policy` carry
no guard in booking-service (their `PUT` counterparts do require `settings:edit`). They are
reachable only through the gateway, whose `gatewayAdminAuth` pre-filter returns 403
`FORBIDDEN_NOT_ADMIN` for a non-admin on `/api/admin/*`. This is defence in depth rather than a
defect, but it depends on the service ports never being exposed — see section 11.

## 11. Ingress verification

- **Internal key cannot be injected from outside.** `api-gateway/src/app.ts:327-339` deletes
  `x-internal-service-key`, `x-authoritative` and the `authoritative` query parameter from every
  external request before proxying.
- **Internal ports are loopback-bound.** `docker-compose.yml` binds 5001–5008, Postgres and
  PgBouncer to `127.0.0.1`. Only `5000` (api-gateway) and `3000` (frontend) are published, plus
  `8088` for the opt-in `loadbalancer` nginx profile.
- **Admin control plane has a gateway-level role pre-filter.** `gatewayAdminAuth` returns 403
  `FORBIDDEN_NOT_ADMIN` for a non-admin on `/api/admin/*` and `/api/v1/admin/*`, with public
  exemptions for health/ready/metrics and for `/api/v1/public` and `/api/v1/platform`. The
  authoritative revocation check (live status, `isDeleted`, `token_version`, live role and
  permissions, fail-closed) is enforced in admin-service `authMiddleware`.

## 12. Relationship to the earlier audit counts

The audit report cited **103 unguarded registrations** and **141 authenticated-but-unpermissioned
writes**. Those numbers came from a line-level tool
([`scripts/audit-route-guards.mjs`](../../scripts/audit-route-guards.mjs)) that reads only the
middleware written on the registration line plus router-level `use` calls in the same file.

Resolving the **effective** chain — app-wide middleware, mount-site guards, composite guards,
app-level registrations, array paths, and string-literal false positives — yields **38 public
writes** and **124 user-authenticated writes**. The two sets are not comparable: the earlier counts
include routes that are in fact protected by middleware declared outside the registration line, and
the new inventory additionally contains registrations (health probes, array paths) the earlier tool
did not see at all. The 751-row inventory in `route-classification.json` is the authoritative list.

## 13. Known limitations

The classifier is a static source analyser, not a runtime probe. It does **not** verify:

- handler-internal authorization (ownership checks, row-level scoping, signature verification);
- guards applied by a middleware that is not an identifier in the vocabulary and is not
  guard-shaped (no such case remained unresolved in this run);
- WebSocket and background-job authorization paths, which are outside HTTP route registration;
- behaviour under a proxy that rewrites paths before the service sees them.

Passing this inventory demonstrates that every registration has a documented, resolvable
classification — not that every handler enforces the policy its route implies.
