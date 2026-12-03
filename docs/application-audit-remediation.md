# Application Audit — Findings, Remediation and Standing Decisions

**Scope:** the application audit of the BharatClap web + backend stack (drawbacks A1–A12 and the missing-capability list).
**Status:** the P1/P2/P3 remediation is implemented and regression-verified. The decisions in
[§2](#2-standing-decisions) are **binding constraints** on any future work in this repository, not
observations.

---

## 1. What "done" means here

A green ESLint baseline **does not mean the existing lint debt has been fixed**. It means the
baseline is a *ratchet*: the number of findings may only go down, and CI fails if it goes up.

The debt that exists today, as of this record:

| Finding | Count | Note |
|---|---|---|
| Total ESLint errors | 1164 | budget `maxErrors: 1164` in `frontend/scripts/lint-baseline.json` |
| Total ESLint warnings | 863 | budget `maxWarnings: 863` |
| `@typescript-eslint/no-explicit-any` | 1043 | the bulk of the error backlog |
| `@typescript-eslint/no-unused-vars` | 704 | the bulk of the warning backlog |
| `jsx-a11y/alt-text` | 4 warnings | the only remaining accessibility finding |
| `jsx-a11y/label-has-associated-control` | **0** | the label backlog was cleared during the A5 pass |

The ratchet controls **new** debt. Clearing the 1164 is incremental work tracked in §4.

---

## 2. Standing decisions

These six decisions are permanent. They were taken by the maintainer after the audit was delivered,
and they are recorded here so that a later change does not quietly undo them.

### 2.1 Keep the ESLint ratchet active — never weaken it to make CI green

`npm run lint:baseline` (frontend) is a hard CI gate. The budget in
`frontend/scripts/lint-baseline.json` may be **lowered, never raised**, and it must be lowered in
the *same commit* that fixes the findings it covers.

If a change pushes the numbers over the budget, the fix is to fix the findings — never to raise
`maxErrors`/`maxWarnings`, never to delete the gate step, and never to add an inline
`eslint-disable` for a finding the file already had.

> **Consequence for CI wiring.** A gate that is gitignored cannot gate anything: the workflow
> would fail with "module not found" in a fresh checkout, and the tempting fix is to delete the
> failing step. The gate scripts are therefore force-tracked in `.gitignore` via explicit
> negations, and the workflows themselves are committed:
>
> - `frontend/scripts/check-lint-baseline.mjs`
> - `frontend/scripts/lint-baseline.json`
> - `frontend/scripts/check-client-urls.mjs`
> - `frontend/scripts/csv.test.mjs`
> - `frontend/middleware.test.mjs`
> - `frontend/lib/csv.test.mjs`
> - `frontend/types/next-env-globals.d.ts`
> - `.github/workflows/frontend-gates.yml`
> - `.github/workflows/service-gates.yml`
>
> If a gate step ever goes missing in CI, the answer is to re-commit the gate, not to remove it.

A gate also has to be **deterministic**. A gate that fails for a reason unrelated to the change
under test is a gate that gets skipped, and a skipped gate is worse than no gate because it still
looks green in the workflow file. That is why the type program is kept independent of the dev
server's scratch output (§3, A13).

### 2.2 Do not force React Query adoption across the application

There is no server-state library in the application, and no wholesale migration to one is
planned. The A4 finding (two HTTP stacks) was addressed at the transport layer instead: one axios
instance (`frontend/config/api.ts`), one fetch implementation (`frontend/utils/httpClient.ts`), and
one refresh routine (`frontend/utils/tokenRefresh.ts`).

Introducing React Query is not a mechanical change — it changes the caching, invalidation and
rendering semantics of every data-reading component. It stays out of scope until it is taken up as
its own initiative with its own plan.

### 2.3 Do not split large components just to reduce line counts

Six components exceed 1000 lines. They are not split for the sake of the line count. Line count is
not a defect metric on its own, and a split that does not clarify a boundary adds indirection
without adding correctness. Split them when a real boundary appears (a second responsibility, a
reusable piece, a testable seam) — not as a line-count exercise.

### 2.4 Multi-city, i18n and customer live tracking are separate product initiatives

These three are product-surface work, not technical debt. They are **not** part of this audit and
must not be smuggled in as incidental changes to unrelated files. Each needs its own scoping,
its own data model, and its own acceptance criteria.

### 2.5 The GPS heartbeat cancellation stays in the record

**Cancelled — do not implement.** The background GPS heartbeat on the partner routes was scoped
and then cancelled because **the capability already exists**. Re-implementing it would create a
second heartbeat, double the location writes and fight with the dispatch path.

The evidence, so this is not re-litigated:

- The freshness signal is the database column `provider.providers.live_location_updated_at`,
  written by the provider repository on every location update
  (`provider-service/src/repositories/providerRepository.ts`) and read directly by the dispatch
  query — the dispatch path never depended on a socket event.
- The dispatch query drops stale partners with
  `live_location_updated_at IS NULL OR live_location_updated_at > NOW() - (INTERVAL '1 minute' * n)`
  (`provider-service/src/repositories/providerRepository.ts`).
- The reconciliation worker retires providers whose `live_location_updated_at` has gone stale
  (`provider-service/src/services/reconciliationWorker.ts`), and the cleanup cron does the same
  against `last_active_at`/`live_location_updated_at`/`updated_at`
  (`provider-service/src/utils/locationCleanupCron.ts`).
- The frontend socket emit that used to duplicate this was **dead code**: it emitted a
  `location_update` event that no server ever handled. It was removed
  (`frontend/components/provider/dashboard/ProviderDashboard.tsx`,
  `frontend/components/provider/ProviderLayout.tsx`) — the removal is confirmed by the fact that
  the only remaining occurrences of the literal `location_update` in the tree are inside the
  ignored `_codemod_backup_frontend/` snapshot.
- The end-to-end proof is `provider-service/scripts/verify_dispatch_geospatial.ts`, which asserts
  against the live schema that the freshness column exists and that the tier-1/2/3 queries return
  real distances.

**The one duplicate that was removed** was the *dead socket emit*, not the heartbeat. The heartbeat
stays.

### 2.6 Reduce `any` and unused-variable debt as you touch a file

The backlog is 1043 `no-explicit-any` errors and 704 `no-unused-vars` warnings. Clearing it in one
sweep is not the plan. The plan is:

> **While you are editing a file anyway, reduce the `any` and unused-variable findings in that
> file.** A file you touch should come out with a lower count than it went in.

This is the mechanism that actually drains the backlog, because it is scoped to work that is
happening anyway. It does not license a drive-by rewrite of unrelated files, and it does not
license an `eslint-disable` to silence a finding you could have fixed.

The ratchet (§2.1) is what makes this safe: the budget only goes down, so reducing debt is always
credited and never penalised.

---

## 3. What was implemented

| # | Finding | Remediation |
|---|---|---|
| A1 | Two HTTP stacks (axios + fetch) side by side | Unified: 58 axios call sites moved to the shared client; one axios instance, one fetch implementation, one token-refresh routine |
| A2 | `typescript.ignoreBuildErrors: true` hid type errors | Removed. The production build now type-checks, and a type error fails CI |
| A3 | Lint/type debt with nothing to stop it growing | Ratcheting baseline gate (see §2.1, §4) |
| A5 | Missing button types and input labels | 738 buttons typed, 182 inputs labelled, shared `Input` component fixed |
| A6 | Blank pages while data loads | Route-level loading skeletons across 7 segments |
| A7 | Dead `location_update` socket emit + duplicate heartbeat | Dead emit removed; the real heartbeat is untouched (§2.5) |
| A8 | Two design systems + an unused `moment` dependency | `moment` dropped |
| A9 | Six 1000+ line components | **Not split** (§2.3) |
| A10 / A11 | Single-city product; no Content-Security-Policy | CSP added in `frontend/next.config.ts`; multi-city deferred (§2.4) |
| A12 | Four services had no tests; an orphaned Playwright spec | Four new unit suites — 80 tests across api-gateway (24), catalog (20), masking (19), notification (17) — using the repo's existing `node --test` + `ts-node` convention. No new dependencies |
| C1 | No client-side error monitoring | End-to-end client-error reporting: browser → `POST /api/client-errors` → gateway validation → internal sink → `logs.system_logs` |
| C2 | No offline shell | PWA service worker + offline page + web manifest |
| C3 | No a11y/perf CI gate | Lint baseline gate (see §2.1) |
| A13 | The production build failed on a stale dev-generated route-types file | The type program no longer contains dev-server scratch: `.next/dev` and the generated `next-env.d.ts` are excluded in `frontend/tsconfig.json`, and the ambient `next` types live in a tracked file (`frontend/types/next-env-globals.d.ts`) |
| A14 | A soft-deleted partner profile kept owning `ux_provider_user`, so the first-login provisioning insert died with HTTP 500 `duplicate key value violates unique constraint "ux_provider_user"` on every `GET /providers/me` | The partner profile is now resolved in three states — **live / deleted / missing** — instead of one. The provisioning insert is race-safe (`ON CONFLICT (user_id) DO NOTHING`, so the parallel requests the app fires after the OTP login cannot collide), a soft-deleted profile answers **403 `PROVIDER_DELETED`** instead of inserting, the auth middleware looks the profile up *including* soft-deleted rows (the old lookup filtered them out, which made the deleted/blocked guards unreachable), and `accountState` reports a deleted partner as `blocked` instead of `register`. The one stuck account was repaired with `scripts/restore-soft-deleted-provider.js` |

The client-error chain redacts credential-shaped text before storage (`Bearer …` → `Bearer
[REDACTED]`, JWTs → `[REDACTED_TOKEN]`), de-duplicates within a 60-second window, batches at 5,
and never lets the browser retry — the endpoint answers `202` unconditionally for a valid payload.

---

## 4. What was deliberately not done, and where it goes next

| Item | Why not | Where it belongs |
|---|---|---|
| React Query server-state layer | §2.2 | A separate initiative |
| Splitting the six 1000+ line components | §2.3 | Split on a real boundary, when one appears |
| Multi-city | §2.4 | A product initiative |
| i18n | §2.4 | A product initiative |
| Customer-facing live tracking | §2.4 | A product initiative |
| OpenAPI contract | Needs a contract-first design cycle | A separate initiative |
| Clearing the 1164 ESLint errors | §2.6 — incremental, per file, as work happens | Continuous, tracked by the ratchet |

---

## 5. Verification of this pass

All gates were run green at the end of the remediation:

- **Frontend:** `lint:urls` OK · `typecheck` 0 errors · `npm test` 14/14 ·
  `lint:baseline` OK (1164/1164, 863/863) · production build compiled + bundle URL gate OK
- **The production build, on a broken dev-server state:** the build failed with
  `Type error: Unexpected keyword or identifier` in `.next/dev/types/routes.d.ts`. The dev server
  had written a shorter route graph over a longer file without truncating it, leaving the tail of
  the previous file behind — and Next.js 16.2.1's build-time filter for stale dev types compares an
  absolute POSIX-style path against a Windows path, so it never matches and the stale file reaches
  the compiler. The type program now excludes `.next/dev` and the generated `next-env.d.ts`, so the
  build was re-run and passed **both** with a clean `.next` and with the corrupt dev types still on
  disk and `next-env.d.ts` pointing at them.
- **Backend:** 10/10 services typecheck `exit=0`; 10/10 build `exit=0` with `dist/server.js`
- **Suites:** provider 169 · booking 556 · payment 83 · admin 57 · api-gateway 24 · catalog 20 ·
  masking 19 · notification 17 · refund 4 · auth-service (6 integration files)
- **Live-DB E2E:** 6 scripts, 82 checks — dispatch enforcement, dispatch pause, quota + ranking,
  new-partner boost, geospatial (PostGIS), admin-assign daily-limit override
- **Deleted-partner login path (A14):** `GET /providers/me` → **200** on the repaired account,
  directly and through the api gateway, including **two parallel requests**; with the profile
  soft-deleted again it answers **403 `PROVIDER_DELETED`** and `accountState` answers
  `blocked / blocked` (it used to answer `register`); a throwaway account hit with **5 parallel**
  first-login requests got **200 on all five** and **exactly one** `provider.providers` row
  (before the fix: one 200 and four 500s). Blast radius after the repair: **0** active provider
  users with only a soft-deleted profile, **0** users holding both a live and a deleted row,
  **0** orphan provider rows. `provider-service` 203/203 and `auth-service` 6/6 tests pass;
  both services typecheck `exit=0`.
- **Database fingerprint (192 tables):** the migration ledger (`migration.schema_migrations`,
  32 entries) has an **identical checksum digest**; no production data table changed count; the
  live admin row was byte-identical to its pre-run snapshot. Only append-only tables grew
  (`logs.system_logs`, `notification.notifications`,
  `provider.dispatch_settings_audit_logs`, `provider.subscription_audit_logs`).
- **Client-error chain:** proven live against the running stack — `202 {"delivered":true}`, three
  rows in `logs.system_logs` with `service=frontend, error_code=CLIENT_ERROR`, credentials
  redacted, invalid payloads rejected with `400`.
