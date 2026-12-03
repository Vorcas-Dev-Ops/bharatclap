# BharatClap — Gate 4A Closure Audit Report

Date: 2026-11-23 · Scope: closure of the four review conditions (A–D) on the accepted-with-conditions Gate 4A (scope-change amendment repricing). No Gate 4B/4C work performed. Amendment repricing NOT enabled in production. No destructive migration actions executed.

## Status summary

| # | Condition | Status |
|---|-----------|--------|
| A | Migration-history reconciliation | **PASS** (investigation + fresh-build proof) — reconciliation *application* to the rehearsal ledger intentionally **not executed** (plan delivered, execution requires an approved window) |
| B | Snapshot concurrency under competing amendments | **PASS** (real-PG proof S0–S5 + code-level fail-closed hardening + unit tests) |
| C | Tax configuration validation before activation | **PASS** engineering-side (fail-closed hardened, no blanket 18% fallback) — **BLOCKED** on finance/tax sign-off (list below) |
| D | Live HTTP workflow against a running service | **PASS** after fixing one genuine defect the mocked suite structurally could not catch (26/26 checks) |
| 5 | Regression & quote/HMAC compatibility | **PASS** — 351/351, tsc clean ×2, compatibility suites green, originals provably untouched |
| 6 | Final deliverable | This document |

Overall: **engineering closure achieved; production activation remains BLOCKED on condition C's finance/tax sign-off and on executing the condition-A reconciliation plan in an approved window.**

---

## 1. Migration-history reconciliation (condition A)

Tooling: `scripts/migration-verify.js` (read-only; parses each migration's declared tables/columns/indexes/constraints/functions/views/types/triggers/roles + data probes and resolves them against `information_schema`/`pg_catalog`; compares file SHA-256 against `migration.schema_migrations`).

Matrices produced (full detail in `docs/migration-reconciliation/g4a-closure-rehearsal.md`, raw JSON in `dump/g4a-closure-rehearsal-matrix.json` / `dump/g4a-closure-fresh-matrix.json`):

**Rehearsal DB `bharatclap_migration_test`** (77 canonical files vs 16 ledger rows):
- 69 files physically present, 5 partially applied, 2 absent.
- Checksum mismatches: **045** (file rewritten after recording) and **050** (row manually inserted with note "manually-applied-for-race-test" — confirmed deliberate from an earlier phase).
- Material drift (effects ≠ history): `052_payment_settlement_remediation` only **4/52 objects** present (mostly ABSENT); PostGIS columns from 001/004/056 missing on 4–5 objects; `057` data probe 0/1 (unsafe wildcard-grant state still present); `046_masking_number_cooling` absent; `045` 2 objects missing.
- The remaining ~60 physically-present-but-unrecorded files verified object-complete — they may be marked applied, but only per-file, never in bulk.

**Fresh-build proof**: database `bharatclap_g4a_fresh` was created empty and built by `migrations/runner.ts` from the canonical sequence: **"All 77 migrations applied successfully"**, 77 ledger rows, verifier re-run = 76 present + 1 data-only, **zero divergence** (log: `dump/g4a-fresh-build.log`). The runner's checksum-abort behavior was preserved throughout.

**Reconciliation plan (documented, NOT executed — no destructive action was taken):**
1. Per-file verdicts (present/partial/absent) from the matrix — never bulk "mark applied".
2. For the 69 verified-present unrecorded files: `scripts/reconcile-migration-ledger.js` dry-run → `--apply` inserts rows with disk-recomputed SHA-256 only for object-complete files.
3. For 045/050 checksum mismatches: preserve recorded rows; re-baseline only via the tool's explicit allowlist with a written rationale (audit trail kept — the tool refuses silent overwrites).
4. For genuinely partial/absent files (052-payment-settlement, 046-masking, PostGIS columns, 057 probe): apply the missing effects through **new forward migrations** (the 060 precedent), not by rewriting checksum-locked files; re-verify with the matrix until 0 partial / 0 absent.
5. Only then run the global runner `--dry-run` against the reconciled rehearsal as the final gate.

## 2. Snapshot concurrency audit (condition B)

Code facts (`bookingAmendmentRepository.ts`): `writeFinancialSnapshot` allocates `MAX+1` in a CTE with `ON CONFLICT (booking_id, snapshot_version) DO NOTHING` — **a unique index alone cannot guarantee allocation**; safety comes from every legitimate writer being serialized behind the booking-row CAS `UPDATE … WHERE version=$n` (row X lock held to COMMIT) inside `withTransaction`. Snapshot FK is `ON DELETE RESTRICT`; obligations carry `UNIQUE (amendment_id)` idempotency keys.

Structural finding: `uq_scope_change_pending_per_booking` (partial UNIQUE on booking_id WHERE kind='scope_change' AND status IN requested/quoted/customer_approved) makes two *pending scope_changes* for one booking **schema-impossible** — so the true race surface is double-approval of one amendment, cross-kind (extend vs scope) money races, and ungated writers.

Real-PG evidence (`booking-service/scripts/g4a_snapshot_concurrency_test.ts`, two `pg.Client` sessions driving the **actual repository functions**; log `dump/g4a-concurrency-evidence.log`, re-check `dump/g4a-concurrency-recheck.log`):
- S0: second pending scope_change → 23505 (invariant documented).
- S1: concurrent approve of the SAME amendment → one APPLIED (v2), other CONFLICT_STATUS; never both.
- S2: replay of the same amendment refused; idempotent.
- S3: scope vs extend CAS race on the same booking → single CAS winner; loser rolled back leaving **no snapshot**, correct events only for the winner.
- S4: obligation created exactly once (positive, pending), replay null; sequential amendments allocate v2 then v3 (no reuse), money 600→300 exactly twice.
- S5: hypothetical **ungated** writers → one landed v2, the other was **silently dropped to null** by `ON CONFLICT DO NOTHING` — proving the review's point that the constraint alone is insufficient.

**Hardening shipped in response to S5** (`scopeChangeController.ts` approve path): `if (!snapshotWrite) return { code: 'VERSION' }` — a version conflict now fails closed to 409 BOOKING_CHANGED and **rolls the whole transaction back**, instead of committing an "applied" amendment whose financial snapshot vanished. Unit tests cover: snapshot conflict → 409, no applied transition, no events. Verified over HTTP too: "no duplicate snapshot versions", "gap-free sequences", "no non-positive obligations" after the full live run.

## 3. Tax & financial correctness audit (condition C)

`amendmentPricingConfig.ts` / `amendmentPricingResolver.ts` / `scopeChangeController.ts` findings and fixes:
- **No blanket 18% fallback**: unknown/missing `tax_regime` now throws `TAX_REGIME_NOT_CONFIGURED` (removed the `|| 'SECTION_9_5_ECO'` default at BOTH config and controller level). Snapshot falls back to its own recorded regime; if neither catalog nor snapshot declares one, quoting fails closed with 503 — never a guessed regime.
- **Override parsing hardened**: `strictNum()` rejects `null`/`''`/booleans (previously `Number(null)=0` could masquerade as an override); `source: 'env_override'` is only reported when a finite override value was actually used (provenance honesty).
- **Snapshot completeness**: every write persists regime, service-GST rate, commission %, commission-rule version+source, platform-fee rule version+source, tax-config version+source, and the full `calc_inputs` (breakdown + inputs + config) — the exact inputs used at quotation time. Apply-time re-uses the stored breakdown (deterministic; a mid-flight config change cannot alter a price the customer approved).
- **Money lanes verified against shared `calculateSettlement`**: customer payable = gross + service GST + platform-fee-incl (TDS/TCS **not** in customer payable); provider net = gross − commission − GST-on-commission − TDS − TCS (each deducted exactly once — no double count). Platform fee and provider commission remain separate rule lanes (`fee_rules` charged_to CUSTOMER vs PROVIDER).
- **Refund treatment**: obligation stores the customer-payable delta; tax/commission unwinding is settlement-time work explicitly reserved to Gate 4C — the obligation is never marked complete in 4A (verified by HTTP + SQL scans).
- **Frozen-engine caveat (not changed, Decision 1)**: the shared engine's internal platform-fee base split hard-codes /1.18. Any rate other than 18% on the platform-fee lane requires finance sign-off or an engine change in a separate approved gate.

**Decisions requiring finance/tax approval before activation (no legal assumptions made):**
1. SAC classification per amendment-eligible subservice and the applicable rate + effective date.
2. CGST/SGST vs IGST determination and place-of-supply rules (customer location vs provider location).
3. Which supplies attract Section 9(5) ECO (the 163 STANDARD_TCS vs 18 ECO live split) — and evidence per subservice.
4. Platform-fee and provider-commission **invoicing** treatment (who invoices whom, GST on fee vs on commission).
5. TDS/TCS applicability, thresholds and accounting treatment (194O etc.).
6. Credit/debit-note issuance for negative-delta amendments and the tax adjustments on refunds.
7. Sign-off of the env-override rate mechanism itself (values, governance, expiry) and the 1.18 fee-base split.

## 4. Live HTTP integration verification (condition D)

Real chain: booking-service (dedicated instance, port 5015, `AMENDMENT_PLATFORM_FEE_INCL=49`) → PostgreSQL `bharatclap_migration_test`, `protect` JWT → auth-service profile resolution, `assertAssignedProvider` → provider-service `/api/providers/me`, catalog pricing via catalog-service, redis. Script `booking-service/scripts/g4a_http_e2e_test.ts`; evidence `dump/g4a-http-evidence.log` + run transcript `dump/g4a-http-run3.log` (each step logs HTTP status/error/message and DB state before/after: booking version/payable/gross, snapshot count/max-version, payment & refund obligations).

**Genuine defect found and fixed (mocked tests structurally could not catch — exactly what condition D was for):** `priceRevisedScope` passed `price: 0` into `pricingEngine.calculateQuote`, and the engine multiplies the **caller-supplied** unit price for `fixed_package` models → every revised gross priced at 0.00, producing bogus hugely-negative deltas that turned a "positive delta" scenario into an instant apply + bogus refund obligation (visible in run 2: `gross=0.00, pay=49.00`). Fix: catalog `base_price` is now resolved per item **before** the engine call (same pattern as the legacy extend-quote path) and the quote **fails closed** (`REVISED_GROSS_UNRESOLVED`, 503) when a subservice price cannot be resolved — never quoted from 0.

**Also clarified (test expectation was wrong, not the product):** declining a quote already flipped to `expired` by the 410 path returns 409 NO_QUOTE because `expired` is terminal and outside `OPEN_STATUSES` — correct behavior; the E2E now proves both branches (expired → 409 refusal; live quote → 200 decline).

Final run — all 26 checks PASS, covering every mandated scenario:
- provider requests; quote by **non-assigned provider → 403 NOT_ASSIGNED_PROVIDER**; assigned provider → 200 server-priced quote (with the Gate-4B "schedule unvalidated" note preserved in the payload).
- approve by **non-owner → 403 NOT_OWNER**; **stale quote_version → 409 STALE_QUOTE**; **expired quote → 410 QUOTE_EXPIRED** with state frozen.
- **positive delta → 202 AWAITING_PAYMENT**, booking money/version/snapshots frozen, exactly ONE online payment obligation, no snapshot, no refund; replay → 409, still one obligation.
- **negative delta → 200 applied, exactly ONE pending refund obligation** (positive amount), payable reduced by exactly the quoted delta; replay → 409, no second obligation/snapshot.
- **zero delta → 200 applied atomically with snapshot v2**, money unchanged; replay → 409, still exactly 2 snapshots.
- provider reject off-ramp → 200 `provider_rejected`, money frozen.
- Integrity scans: no duplicate snapshot versions; no obligation reported completed; **no positive-delta amendment applied before verified capture**.

## 5. Regression & compatibility

- Full booking-service suite: **23 suites / 351 tests PASS** (`dump/g4a-closure-fullsuite.log`) — was 346 at Gate 4A acceptance; +5 from closure hardening (fail-closed snapshot conflict, regime fail-close, price fail-close, provenance honesty).
- TypeScript: booking-service `tsc --noEmit` **0**, shared **0**.
- Quote/HMAC compatibility suites green: `pricingEngine.test.ts`, `quoteHardeningAndPaymentVerification.test.ts`, `bookingQuoteConsumption.test.ts`, `pricingModel064.test.ts`, plus amendment suites `amendment.test.ts`, `amendment_concurrency.test.ts`, `scopeChangeAmendment.test.ts`, `amendmentPricingResolver.test.ts`.
- **Originals unchanged — proof**: the quote path files (`pricingEngine/index.ts`, `types.ts`, `pricingQuoteRepository.ts`, `pricingController.ts`, `TaxRulePlugin`, shared `settlementCalculator.ts`) carry last-write timestamps of **11/15–18 Nov**, before the closure session (23 Nov); the only 23-Nov source edits are amendment-owned files listed below. The closure fix *consumes* `calculateQuote` exactly per its existing contract (caller-supplied prices) — the engine, its quote API contract and HMAC generation/verification were not touched.
- Financial boundaries re-verified live: positive = awaiting capture (4C), negative = pending obligation (never completed), zero = atomic apply (4A).

## 6. Files inspected / changed in this closure

Changed (all amendment-owned):
- `booking-service/src/controllers/booking/scopeChangeController.ts` — catalog price resolution before engine call + `REVISED_GROSS_UNRESOLVED` fail-close; snapshot-write fail-close (`VERSION` on conflict); regime fallback removed (`TAX_REGIME_NOT_CONFIGURED`).
- `booking-service/src/services/amendmentPricing/amendmentPricingConfig.ts` — unknown-regime throw; `strictNum()`; honest `env_override` provenance.
- `booking-service/tests/scopeChangeAmendment.test.ts` — +3 tests (snapshot conflict, price fail-close; regime test re-expressed with priced-but-regime-less catalog). 17 tests.
- `booking-service/tests/amendmentPricingResolver.test.ts` — +2 fail-closed/provenance tests. 17 tests.
- `booking-service/scripts/g4a_snapshot_concurrency_test.ts` — created (real-PG S0–S5).
- `booking-service/scripts/g4a_http_e2e_test.ts` — created (26-check live workflow; incl. corrected decline-after-expiry expectation).
- `docs/migration-reconciliation/g4a-closure-rehearsal.md` — created (verifier matrix).

Key files inspected (not changed): `scripts/migration-verify.js`, `bookingAmendmentRepository.ts`, `amendmentController.ts`, `pricingEngine/index.ts`, shared `settlementCalculator.ts`, `authMiddleware.ts`, `generateToken.ts`, `internalApi.ts`, `migrations/runner.ts`, migration SQL corpus, `fee_rules`/`subservices` live data.

## Remaining blockers for production activation
1. Finance/tax sign-off of the section-3 decision list (condition C) — **BLOCKED** until approved; amendment repricing must stay disabled in prod.
2. Execution of the section-1 reconciliation plan on the target database in an approved window (the plan and fresh-build proof exist; rehearsal ledger deliberately untouched).
3. Deployment note: live HTTP proof used a dedicated instance with an explicit platform-fee env; production config governance of `AMENDMENT_PLATFORM_FEE_INCL` / rate overrides belongs to the finance sign-off.

Deliberately out of scope (unchanged boundaries): team-member availability, calendar/travel/prep validation (Gate 4B); payment capture, webhook verification, refund settlement, ledger posting (Gate 4C). The 351 passing tests are not evidence that those capabilities exist.
