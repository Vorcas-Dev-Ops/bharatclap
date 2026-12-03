# BharatClap Test Suite Audit

**Date:** 2026-11-30 · **Type:** READ-ONLY audit · **Action taken:** none (no files deleted or modified)
**Status:** Awaiting approval before any cleanup.

## 1. Scope & method

Inventory of every automated test artifact in `E:\vorcas\sumanth\bharatclap`, mapped against how
it is discovered, run, and gated. Findings are grouped by the six requested dimensions. The
user's protected categories — **security, payment, authentication, OTP, RBAC, booking integrity,
concurrency, migration, regression** — are preserved; nothing in those buckets is proposed for
deletion.

### Authoritative inventory (55 suites auto-runnable via an `npm test`, + orphans)

| Location | Files | Runner | Discovered by |
|---|---|---|---|
| `booking-service/tests/` | 29 | `jest --forceExit` | jest `testMatch **/tests/**/*.test.ts` |
| `booking-service/src/tests/` | 3 `*.test.ts` + `verifySectionCSettlement.ts` | same jest | only the 3 `.test.ts`; the other is not a test |
| `payment-service/tests/` | 10 | `jest --forceExit` | jest `testMatch **/tests/**/*.test.ts` |
| `admin-service/tests/` | 5 | `jest --runInBand` | jest `roots <rootDir>/tests` |
| `provider-service/tests/` | 4 | `node --test ... tests/**/*.test.ts` | node test runner |
| `refund-service/tests/` | 1 (`customerRefunds.test.js`) | `node --test tests/*.test.js` | node test runner |
| `frontend/` (root, `lib/`, `scripts/`) | 3 (`*.test.mjs`) | `node --experimental-strip-types --test …` | explicit file list |
| `auth-service/tests/` + `auth-service/src/tests/` | 6 + 2 | **none** | **not discovered** (no `test` script; `_test.ts` / non-`.test` names) |
| `tests/ci_security_regression.test.js` (root) | 1 | **none** | **not discovered** (root has no `test` script) |
| `frontend/e2e/user-flow.spec.ts` | 1 | **none** | **not discovered** (no Playwright config, not in `npm test`) |
| `migrations/test/` | 29 (`.sql`/`.ts`/`.ps1` gates) | manual `test_migrations.ps1` / per-gate | not wired to any `npm test` |
| `catalog-service/tests/` | 0 | — | **empty directory** |
| `notification-service`, `api-gateway` | 0 | — | no `test` script, no tests |

## 2. Headline finding — the tests are not gated at all

The **only** CI workflow is `.github/workflows/frontend-gates.yml`, and it runs **zero tests** —
it executes `lint:urls`, `typecheck`, an informational `eslint`, and the production build only.
There is no backend CI workflow, no `test:ci` script anywhere, no root `test` script, and no
jest `package.json` key. Consequently:

- Every Jest/node suite runs **only when a developer types `npm test --prefix <service>`**.
- `auth-service` (8 files), the root `ci_security_regression.test.js`, `frontend/e2e/user-flow.spec.ts`,
  and all `migrations/test/` gates are **never executed automatically** — several aren't even
  picked up by a runner because of their filename/location.

This drives the recommendation posture below: most "orphaned" files should be **wired into a gate,
not deleted**, because the majority are in the protected categories.

## 3. Dimension-by-dimension findings

### 3.1 Duplicate / redundant

- **`booking-service/src/tests/` is a legacy second test location.** The canonical dir is
  `booking-service/tests/` (29 files). Only 3 `.test.ts` survivors remain under `src/tests/`
  (16 Mongo-backed suites there were already deleted per `docs/legacy-id-deprecation-audit.md`).
  Splitting suites across two folders is a redundancy/consistency problem, not value.
  → **Relocate** the 3 survivors into `booking-service/tests/`; no logic change.
- **Pricing coverage is split three ways**: `booking-service/src/tests/pricingEngine.test.ts` (time-slot rules via
  a **cross-service import** of `catalog-service/src/services/ruleEvaluationService`) overlaps
  `booking-service/tests/pricingModel064.test.ts` and `booking-service/tests/price_approval_and_locks.test.ts`.
  → **Consolidate after review** (do not blind-delete — pricing is money/booking-integrity adjacent).
- **Quote/payment-verification intent appears at three layers**:
  `booking-service/src/tests/quoteHardeningAndPaymentVerification.test.ts`,
  `payment-service/tests/capturedPaymentVerification.test.ts` + `paymentControllerCapture.test.ts`,
  `provider-service/tests/providerPaymentVerification.test.ts`. These are per-service unit tests of
  the same concept and are **intentionally layered, not duplicates** → keep all, note the overlap.

### 3.2 Obsolete functionality

- **`booking-service/tests/_s2_rehearsal.test.ts`** — header states verbatim:
  *"TEMPORARY Sprint 2 rehearsal … always rolled back. **Deleted at the end of the sprint.**"*
  It exercises the migration-081 chat/ticket SQL, which is now covered by the proper
  `booking-service/tests/chatAccess.test.ts` and `booking-service/tests/supportTickets.test.ts`.
  Self-declared throwaway + superseded. → **Propose removal** (see §4).
- **`booking-service/src/tests/verifySectionCSettlement.ts`** — **not a test**: top-level `assert` +
  `console.log` with no `describe`/`it`/`test`, so jest's `*.test.ts` matcher never runs it. It is a
  one-off worked-check of a tax spec ("Section C"); its `calculateSettlement` math is asserted by
  `booking-service/tests/bookingPaymentsSettlement.test.ts` and the pricing suites. → **Propose removal**
  (or fold the two unique worked examples into `bookingPaymentsSettlement.test.ts`).

### 3.3 Flaky (environment/timing dependent)

- **Live-DB / cross-service mock suites** hang or drift with DB state; per project memory they must run
  `--forceExit --runInBand`. Highest risk: `booking-service/tests/_s2_rehearsal.test.ts`
  (single live-Postgres transaction, mocks payment- + refund-service DB modules, `jest.setTimeout(60000)`).
- **Live-HTTP suites** require services up on fixed ports, so they fail in isolation:
  `auth-service/tests/live_http_auth_test.ts`, `tests/ci_security_regression.test.js` (calls 127.0.0.1:5001).
  → Protected (auth/security) — **keep**, but move behind an explicit integration gate so they don't
  masquerade as unit tests.
- **Concurrency/timing suites** carry inherent timing races (protected, keep):
  `booking-service/tests/amendment_concurrency.test.ts`, `otp_concurrency_phase21.test.ts`,
  `recurring_recovery.test.ts`, `auth-service/tests/session_eviction_and_device_grace_test.ts`.
- No `.skip` / `xit` / `test.todo` markers exist anywhere (verified) — nothing is silently disabled.

### 3.4 Not included in any verification or CI gate

Full list of test artifacts that no `npm test`, runner, or CI job executes:

- `auth-service/tests/account_state_test.ts`, `admin_2fa_handover_test.ts`,
  `admin_refresh_and_session_test.ts`, `live_http_auth_test.ts`, `otp_delivery_test.ts`,
  `session_eviction_and_device_grace_test.ts` and `auth-service/src/tests/adminPermissions.ts`,
  `loginSchemaTest.ts` — **auth-service has no `test` script and the `_test.ts` names are not
  Jest-discoverable**. Protected (auth/OTP/2FA/RBAC) → **keep + add a runner + gate**, do not delete.
- `tests/ci_security_regression.test.js` — root has no `test` script. Protected (security regression)
  → **keep + add a root `test` script + gate**.
- `frontend/e2e/user-flow.spec.ts` — Playwright spec with **no `playwright.config.*`**, not in the
  frontend `test` script (which runs the 3 `.mjs` files), excluded by `frontend/tsconfig.json`, ignored
  by `frontend/eslint.config.mjs`. Never runs anywhere. → **Propose removal OR wire up** (see §4).
- `migrations/test/*` — only run by hand via `migrations/test/test_migrations.ps1` / individual gate
  scripts. Protected (migration/concurrency/regression) → **keep + document a gate**.
- `catalog-service/tests/` — **empty directory**. → propose removing the empty dir (cleanup, not a test).

### 3.5 Unnecessarily slow

- `booking-service/tests/_s2_rehearsal.test.ts` — 60 s timeout + live-DB round-trips.
- Largest live-DB integration suites (protected, keep — but tag as integration):
  `start_verification.test.ts` (592), `amendment.test.ts` (562), `recurring_recovery.test.ts` (515),
  `masking.test.ts` (501), `scopeChangeAmendment.test.ts` (458), `otp_concurrency_phase21.test.ts` (440),
  `auth-service/tests/session_eviction_and_device_grace_test.ts` (649).
- Recommendation (non-destructive): separate a **fast unit tier** (pure logic: `paymentState.test.ts`,
  `paymentRepositoryCapture.test.ts`, `cancellationPolicy.test.ts`, admin `pii`/`settings`, provider
  `onboardingQuote`) from the **slow integration tier** so a future CI gate can run the fast tier on every push.

### 3.6 No longer matches current architecture

- **`booking-service/tests/circuitBreaker.test.ts`** — unit-tests the shared `@bharatclap/shared`
  circuit breaker, but per `docs/test-handover/src/handover.md` §8.2 the breaker "is dead code
  (never wired); no service-to-service call is breaker-protected today." It validates an unwired path
  (cheap + self-contained, so low risk). → **Keep but flag** (or delete only if the team confirms the
  breaker is abandoned). Low-priority.
- The **`src/tests/` vs `tests/` split** in booking-service (§3.1) is itself an architectural inconsistency.
- Filename convention mismatch: auth-service uses `_test.ts` / plain names while every other service
  uses `.test.ts` — this is why 8 protected auth tests are invisible to any runner (§3.4). Aligning the
  naming + adding a Jest config for auth-service is the fix (not deletion).

## 4. Proposed removals (require your approval — nothing done yet)

Only four items are genuinely proposed for deletion; each is outside the protected categories.

| File | Reason(s) | Risk |
|---|---|---|
| `booking-service/tests/_s2_rehearsal.test.ts` | Obsolete (self-declared "deleted at end of sprint"), superseded by `chatAccess` + `supportTickets`, flaky (live-DB txn), slow (60 s), never gated | Low — throwaway |
| `booking-service/src/tests/verifySectionCSettlement.ts` | Not a runnable test (top-level assert), orphaned, math covered by `bookingPaymentsSettlement.test.ts` + pricing suites | Low — non-test script |
| `frontend/e2e/user-flow.spec.ts` | Playwright spec with no config/runner/CI, hardcoded creds, brittle selectors, never executes | Low — decide: remove **or** wire up |
| `catalog-service/tests/` (empty dir) | No files | Trivial |

## 5. Proposed moves / consolidation (no deletion)

- Move `booking-service/src/tests/{adminAssignmentEnforcement,pricingEngine,quoteHardeningAndPaymentVerification}.test.ts`
  → `booking-service/tests/` (one canonical location; jest `testMatch` already covers both).
- Review `pricingEngine.test.ts` against `pricingModel064.test.ts` + `price_approval_and_locks.test.ts` for overlap
  and remove the cross-service import of catalog internals.

## 6. Proposed gate wiring (keep, but make them actually run)

- Add a Jest config + `test` script to `auth-service` (rename `*_test.ts` → `*.test.ts` or set `testMatch`),
  so the 8 auth/OTP/2FA/session/RBAC suites run.
- Add a root `test` script for `tests/ci_security_regression.test.js`.
- Add a backend CI workflow (parallel to `frontend-gates.yml`) with a fast-unit tier (safe on every push) and a
  live-DB integration tier (booking/payment/authz/migrations), using `--runInBand --forceExit` and the
  `bharatclap_migration_test` DB.

## 7. Explicitly preserved (protected categories — no action)

All payment (`payment-service/tests/*` incl. `paymentState`, `createOrderIdempotency`, `razorpayQrSecurity`,
`webhookLifecycle`, `rbacSecurity`), auth/OTP/2FA/session (`auth-service/tests/*`, `src/tests/*`), RBAC/authz
(`booking-service/tests/authorizationMatrix.test.ts`, `adminAccountLifecycle.test.ts`,
`adminBookingPaymentsAuthz.test.ts`, `admin-service/tests/authMiddleware|permissionMiddleware|httpAuth`,
`provider-service/tests/socketAuthorization.test.ts`, `refund-service/tests/customerRefunds.test.js`), booking
integrity + concurrency (`amendment*`, `recurring*`, `start_verification`, `scopeChangeAmendment`,
`rescheduleAmendment`, `otp_concurrency_phase21`, `price_approval_and_locks`, `bookingBill`,
`bookingQuoteConsumption`, `cancellationPolicy`, `face_verifier*`, `masking`, `securityAndWallet`,
`customerReviews`, `ratingOutboxPoller`, `chatAccess`, `supportTickets`), PII
(`admin-service/tests/pii.test.ts`), and all `migrations/test/*` gates.

---
*No files were deleted or modified. Awaiting approval on §4–§6.*
