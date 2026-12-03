# Migration 054 & Migration-Ledger Audit (read-only)

**Status:** audit complete, **no changes applied**, awaiting approval.
**Date:** 2026-11-11
**Audited database:** `bharatclap_migration_test` on `127.0.0.1:5432` — the only BharatClap
database that exists on the reachable server (the six other databases present are unrelated
projects: `fresh_guru_db`, `mubarak`, `sochamila`, `vorcas_db`, `vorcasmanger`, `postgres`).
**Companion document:** `docs/admin-authorization-audit.md` (deliverables 4–6).
**Proposed script:** `docs/migration-ledger-reconciliation.proposed.sql` (deliverable 3 — not executed).

Nothing in this audit modified data, configuration, migration files or checksums.

---

## 1. Migration 054 — readiness report

### 1.1 What it creates

`migrations/054_system_logs_and_uuid_helpers.sql` (85 lines) is create-only:

| Lines | Object | Idempotency |
|---|---|---|
| 13 | `CREATE SCHEMA IF NOT EXISTS logs` | re-runnable |
| 15–28 | `logs.system_logs` (13 columns, PK, 3 CHECKs) | `IF NOT EXISTS` |
| 31–40 | 5 indexes (`ix_system_logs_*`), one partial | `IF NOT EXISTS` |
| 44–59 | `logs.prune_system_logs(INTEGER DEFAULT 30)` | `CREATE OR REPLACE` |
| 70–81 | `public.try_uuid(TEXT) RETURNS UUID` | `CREATE OR REPLACE` |
| 83–84 | `COMMENT ON FUNCTION` | idempotent |

Verdict: **safe to re-run**. The only non-idempotent-in-effect case is
`CREATE TABLE IF NOT EXISTS` against a pre-existing `logs.system_logs` with a different shape —
it would silently keep the old shape. No such table exists anywhere, so this is theoretical.

### 1.2 Function contract (verified in `pg_proc`, not from the source text)

```
public.try_uuid(candidate text)  volatile=i  strict=false  parallel=u  secdef=false
                                 owner=postgres  acl=NULL
```

| Property | Value | Assessment |
|---|---|---|
| `provolatile = i` | IMMUTABLE | **Required.** Lets the planner fold a bound parameter into a constant, which is what keeps the predicate indexable. |
| `prosecdef = false` | SECURITY INVOKER | Correct — no privilege elevation. |
| `proisstrict = false` | not STRICT | Correct — the NULL/empty guard is explicit in the body (lines 73–75). |
| `proparallel = u` | PARALLEL UNSAFE (default for plpgsql) | **Minor finding.** Any statement calling `try_uuid` is excluded from parallel plans. Irrelevant for PK point lookups; worth `PARALLEL SAFE` at the next touch. |
| `proacl = NULL` | default: `EXECUTE` to `PUBLIC` | Acceptable for a pure cast helper; no data access. |
| body references | only `candidate::uuid` | No object is resolved by unqualified name, so no `search_path` hardening is required. A defensive `SET search_path = pg_catalog` is still recommended. |

Behaviour, verified by execution:

```
try_uuid('000000000000000000000000') -> NULL   (legacy ObjectId: no exception)
try_uuid('')                         -> NULL
try_uuid(NULL)                       -> NULL
try_uuid('3F2504E0-…-0305E82C3301')  -> 3f2504e0-… (upper-case accepted)
try_uuid('not-a-uuid')               -> NULL
```

The `EXCEPTION WHEN invalid_text_representation` block (lines 77–80) is what makes the cast safe.
It catches exactly one SQLSTATE; any other error still propagates.

### 1.3 Audit of the 437 call sites

Scanned every `*.ts`/`*.tsx` under `api-gateway`, `auth-service`, `catalog-service`,
`provider-service`, `booking-service`, `payment-service`, `notification-service`,
`refund-service`, `admin-service`, `shared` (excluding `node_modules`, `dist`, `.next`, `build`).

| Metric | Count |
|---|---|
| Literal `try_uuid(` occurrences | **437** in **94** files |
| — of which are SQL predicates `col = public.try_uuid($n)` | **432** |
| — of which are the shared helper `shared/src/utils/uuid.ts` (1 template + 4 doc/identifier mentions) | **5** |
| Effective distinct predicates (432 literal + 1 emitted by the helper template) | **433** |
| Call sites whose argument is **not** a bind parameter | **0** (the 2 raw hits `try_uuid()` are the doc-comment text in `uuid.ts:14,36`) |

Top concentrations: `notificationRepository.ts` 18, `providerServiceController.ts` 17,
`campaignRepository.ts` 17, `lifecycleController.ts` 15, `collectionRepository.ts` 15,
`addressRepository.ts` 14.

**Why the rewrite is semantics-preserving.** Each site replaced *only the right-hand
expression* of an existing comparison — `col::text = $n` → `col = public.try_uuid($n)`. No
boolean operator, parenthesis or predicate order was introduced, so OR/AND precedence chains
that were correct before are structurally identical after. NULL-in still yields NULL
(`col = NULL` is UNKNOWN), so `WHERE` filtering is unchanged for missing parameters.

**Why no site can raise `operator does not exist: text = uuid`.** The left-hand columns were
cross-checked against `information_schema.columns` (522 id-like columns). All 432 sites compare
against columns that are `uuid` in every schema that defines them:
`id, user_id, provider_id, category_id, campaign_id, coupon_id, recipient_id, membership_id,
admin_id, order_id, referral_id, referred_id, referrer_id, provider_service_id, service_id,
subservice_id, notification_id, address_id, admin_id, actor_id, session_id, payment_id,
settlement_id, wallet_id, …` and their aliased forms (`b.id`, `p.user_id`, `pss.subservice_id`, …).

**Deliberately not converted (53 comparisons remain)** — because the column is `text` in at
least one table, so casting the parameter would be wrong there:

| Column | Sites | Reason |
|---|---|---|
| `booking_id` | 22 | `text` in `booking.bookings` (human display id), `uuid` elsewhere |
| `id` (bare) | 12 | `bigint` in `catalog.fee_rule_audit` |
| `p.id`, `ss.id`, `s.id`, `b.id`, `u.id`, `c.id` | 10 | aliased ids in joins whose type differs per statement |
| `jr.booking_id`, `p.booking_id` | 3 | inherits the `booking_id` split |
| `user_id`, `provider_id`, `subservice_id`, `requested_by`, `jr.provider_id` | 6 | `requested_by` is `uuid` in `provider.payouts` but the call site compares it as text |

### 1.4 Index behaviour — proof, not assumption

Measured with `EXPLAIN (COSTS OFF)` and `SET enable_seqscan = off` (the table holds 3 rows, so
the planner otherwise — correctly — chooses a Seq Scan; disabling it forces the plan shape):

```
-- new form:  WHERE id = public.try_uuid($1) OR legacy_mongo_id = $1
Bitmap Heap Scan on users
  Recheck Cond: ((id = '3f2504e0-…'::uuid) OR (legacy_mongo_id = '3f2504e0-…'::text))
  ->  BitmapOr
        ->  Bitmap Index Scan on users_pkey
              Index Cond: (id = '3f2504e0-…'::uuid)          <-- point lookup on the PK
        ->  Bitmap Index Scan on ux_users_legacy
              Index Cond: (legacy_mongo_id = '3f2504e0-…'::text)

-- old form:  WHERE id::text = $1
Bitmap Heap Scan on users
  Filter: ((id)::text = '3f2504e0-…'::text)                   <-- FILTER, not an Index Cond
  ->  Bitmap Index Scan on users_pkey
```

This is the decisive difference. With the helper both indexes contribute **index conditions**;
with `id::text` the cast can only be applied as a *filter*, so the scan walks the entire primary
key index and re-checks every row. The rewrite does not merely tidy the SQL — it restores the
point lookup.

### 1.5 Environment coverage — **the gap**

| Environment | `try_uuid` present | Evidence |
|---|---|---|
| Local container `bharatclap_migration_test` | **yes** (immutable=1, `logs.system_logs`=1, ledger row present) | `pg_proc`, `information_schema`, `migration.schema_migrations` |
| Staging | **unknown / not verifiable from this workstation** | no staging DSN exists in the repo; `docker-compose.yml:10` defines a single `POSTGRES_DB: bharatclap_migration_test` for every container |
| Production | **unknown / not verifiable** | no production DSN in the repo; per instruction, production was not touched |
| The 6 unrelated databases on this server | no | probed individually |

The repository has **no distinct staging or production database configuration** — every service
in `docker-compose.yml` points at the same `bharatclap_migration_test`. Staging/production must
therefore be verified out-of-band with the query in §1.7 before any deploy.

### 1.6 Deployment ordering — no guard exists

There is nothing in the application that checks for 054 at boot. If the code ships first, every
rewritten lookup fails at runtime with:

```
error: function public.try_uuid(text) does not exist   (SQLSTATE 42883)
```

That is nearly every list/detail endpoint in eight services — including login (`auth`), booking
creation and payment capture — so the failure is total, not partial.

**Required order:** apply 054 → verify (§1.7) → deploy code. Rollback is trivial because 054 is
create-only (see §5).

### 1.7 Verification query for every target (run per environment, read-only)

```sql
SELECT n.nspname, p.proname, p.provolatile, p.proisstrict, p.proparallel, p.prosecdef
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
 WHERE p.proname = 'try_uuid';                      -- expect exactly 1 row, public, volatile=i

SELECT count(*) FROM information_schema.tables
 WHERE table_schema='logs' AND table_name='system_logs';   -- expect 1
SELECT filename, applied_at FROM migration.schema_migrations
 WHERE filename LIKE '054%';                        -- expect 1
```

---

## 2. Migration reconciliation matrix (61 files)

Method: for each file, the expected objects (`CREATE SCHEMA/TABLE/INDEX/FUNCTION/TYPE/TRIGGER/
VIEW/EXTENSION`, `ALTER TABLE … ADD COLUMN`) were parsed and checked against `pg_namespace`,
`information_schema.tables|columns|views`, `pg_indexes`, `pg_proc`, `pg_type`, `pg_trigger`,
`pg_extension`; data-only migrations were checked by row counts and named constraints.
Where the parser could not see an object, the file was read and the object checked by hand —
those cases are marked **parser FP** (false positive) and explained.

Verdict legend: **P** present · **P\*** present after manual disambiguation · **D** divergent
(schema does not match the file) · **U** unverified · **X** pending.

| # | File | Expected | Evidence | Verdict | Ledger |
|---|---|---|---|---|---|
| 1 | 000_extensions | 2 ext | `postgis`, `pgcrypto`/`uuid-ossp` installed | P | missing |
| 2 | 001_auth | 34 | 32 objects match, but `auth.addresses.location` and `auth.locations.location` **do not exist**, so `ix_address_location` / `ix_locations_geo` cannot exist either | **D** | missing |
| 3 | 002_catalog | 24 | all present | P | missing |
| 4 | 003_booking | 39 | all present | P | missing |
| 5 | 004_provider | 63 | 61 match; `provider.providers.live_location` and `provider.provider_locations.location` **do not exist** → the two GIST indexes are absent | **D** | missing |
| 6 | 005_payment | 30 | all present | P | missing |
| 7 | 005b_accounting | 10 | all present | P | missing |
| 8 | 006_notification | 6 | all present | P | missing |
| 9 | 007_migration_infra | 6 | ledger + `mongo_id_map` present | P | missing |
| 10 | 008_cross_schema_fks | FK-only (315 lines) | 95 FKs; named samples `fk_address_user`, `fk_token_user`, `fk_audit_admin`, `fk_referral_referrer` present | P | missing |
| 11 | 008b_legacy_indexes | 72 | all present | P | missing |
| 12 | 009_immutability_triggers | 21 | 20 triggers present; `prevent_modification` exists as **`public.prevent_modification()`** | P\* parser FP | missing |
| 13 | 010_updated_at_triggers | 81 | 80 triggers present; `set_updated_at` exists as **`public.set_updated_at()`** | P\* parser FP | missing |
| 14 | 011_seed_accounts | data | `auth.users` = 3, `auth.admins` = 2 | P | missing |
| 15 | 012_roles_permissions | role DDL (10 KB) | creates `bharatclap_admin` / migrator / service roles; **no `pg_roles` check performed** | **U** | missing |
| 16 | 013_banner_management | 2 | present | P | missing |
| 17 | 013_schema_migrations | 1 | present | P | missing |
| 18 | 014_starter_kit_enrichment | 1 | present | P | missing |
| 19 | 015_link_provider_services | 1 | present | P | missing |
| 20 | 016_provider_lifecycle_flow | 1 | present | P | missing |
| 21 | 017_provider_canonical_lifecycle | 1 | present | P | missing |
| 22 | 018_kit_collection_flow | 4 | 3 present; `idx_providers_kit_collection_id` was **intentionally dropped** by 020 and 033 in favour of `uq_providers_kit_collection_id` (present) | P\* parser FP | missing |
| 23 | 019_add_expires_at_to_job_requests | 2 | present | P | missing |
| 24 | 020_kit_collection_audit_and_hardening | 5 | present | P | missing |
| 25 | 021_payment_idempotency_and_orders | 4 | present | P | missing |
| 26 | 022_webhook_idempotency_and_order_cleanup | 3 | present | P | missing |
| 27 | 023_refresh_token_rotation_idempotency | 2 | present | P | missing |
| 28 | 024_global_mobile_uniqueness | 4 | present | P | missing |
| 29 | 025_dispatch_concurrency_hardening | 2 | present | P | missing |
| 30 | 026_financial_integrity_phase1 | 1 | present | P | missing |
| 31 | 027_financial_integrity_phase5_6 | 1 | present | P | missing |
| 32 | 028_refund_event_outbox | 4 | present | P | missing |
| 33 | 029_banner_colors_and_website | 2 | present | P | missing |
| 34 | 030_banner_template_config | 1 | present | P | missing |
| 35 | 031_notification_management | 3 | present | P | missing |
| 36 | 032_notification_deliveries_and_idempotency | 7 | present | P | missing |
| 37 | 033_performance_indexes | 21 | present | P | missing |
| 38 | 034_payout_and_ledger_hardening | 45 lines, no new objects | `provider.payouts.requested_by` + `approved_by` + 2 CHECKs present; `wallet_transactions.type_check` replaced | P\* parser FP (multi-`ADD COLUMN` mis-attribution) | missing |
| 39 | 035_admin_sessions_and_revocation_reason | 8 | present | P | missing |
| 40 | 036_provider_bank_account_encrypted | 1 | present | P | missing |
| 41 | 037_gps_staleness_and_hold_release | 2 | present | P | missing |
| 42 | 038_harden_pricing_quotes | 1 | present | P | missing |
| 43 | 038b_pricing_quotes_indexes | 2 | present | P | missing |
| 44 | 039_statutory_rates_and_welfare_levies | 6 | `pan_number` lives on **`provider.providers`** (line 63–68), not `catalog.subservices` | P\* parser FP | missing |
| 45 | 040_unified_fee_rules_and_approval_engine | 14 | present | P | missing |
| 46 | 041_serviceability_engine | 12 | `city_status` exists as **`public.city_status`** | P\* | **recorded, matching** |
| 47 | 042_category_slug_soft_delete_index | 1 | present | P | missing |
| 48 | 043_booking_and_settlement_statutory_snapshot | 2 cols | `booking.booking_financial_snapshots` has **no** `service_gst_rate_pct` / `service_gst_amount`; `provider.provider_settlements` has no `service_gst_amount` | **X** | missing |
| 49 | 044_add_provider_last_active_at | 2 | present | P | missing |
| 50 | 045_number_masking | 10 | 9 present; **`ix_logs_started_at` missing** (file line 78) and the **stored checksum does not match the file** | **X** (partial + drift) | **recorded, MISMATCH** |
| 51 | 046_masking_number_cooling | 2 | `masking.virtual_numbers` has no `released_at`; `ix_vn_allocatable` absent | **X** | missing |
| 52 | 046_seed_bengaluru_locations | data | `catalog.cities` = 7 but **`catalog.service_areas` = 0** | **X** | missing |
| 53 | 047_cod_dispatch_enforcement | 3 | present | P | missing |
| 54 | 048_provider_onboarding_persistence | 4 | present | P | missing |
| 55 | 049_kyc_rejection_reason | 1 | present | P | missing |
| 56 | 050_admin_assignment_history | 7 | present | P | **recorded, checksum = `manually-applied-for-race-test`** (sentinel, not a hash) |
| 57 | 051_cod_remit_reconcile_audit | 2 | present | P | **recorded, matching** |
| 58 | 052_booking_order_description | 1 | present | P | missing |
| 59 | 052_payment_settlement_remediation | 22 | 20 absent: `provider.provider_collection_vpas`, `provider.settlement_batches`, `ux_remittance_utr`, `ux_journal_idempotency`, 8 more; only `accounting.journal_entries` (from 005b) and one ALTER landed | **X** | missing |
| 60 | 053_notification_receipts_and_campaign_hardening | 8 | present | P | missing |
| 61 | 054_system_logs_and_uuid_helpers | 9 | present, function immutable | P | **recorded, matching** |

### Totals

| Verdict | Count | Files |
|---|---|---|
| Present & correct | **53** | 000, 002, 003, 005, 005b, 006, 007, 008, 008b, 009, 010, 011, 013(×2), 014–018, 019–042 minus 043, 044, 047, 048, 049, 050, 051, 052_booking, 053, 054 |
| Divergent from the migration text | **2** | 001, 004 |
| Unverified (role DDL) | **1** | 012 |
| **Genuinely pending** | **5** | 043, 045 (partial), 046_masking, 046_seed, 052_payment |

### 2.1 The five that actually need work

| File | Missing | Code that already depends on it | Impact if left |
|---|---|---|---|
| **043** | `booking_financial_snapshots.service_gst_rate_pct`, `service_gst_amount`; `provider_settlements.service_gst_amount` | `booking-service/src/repositories/bookingRepository.ts:536` inserts these columns | **every booking insert fails** with `column "service_gst_rate_pct" does not exist` |
| **045** (partial) | `ix_logs_started_at` | masking retention scan | seq scan on `masking.call_logs`; checksum drift blocks the runner |
| **046_masking** | `masking.virtual_numbers.released_at`, `ix_vn_allocatable` | `booking-service/src/modules/masking/masking.repository.ts:291,333,336,353,365` | **number allocation and release fail** |
| **046_seed** | `catalog.service_areas` rows | serviceability lookups | empty serviceability data |
| **052_payment** | 20 objects incl. `provider.provider_collection_vpas`, `provider.settlement_batches` | `collectionVpaRepository.ts` (10 statements), `fundAccountValidationController.ts:60,70`, `batchSettlementProcessor.ts:508,586`, `settlementController.ts:1155,1160,1215` | **partner collection-VPA and settlement-batch endpoints 500** |

### 2.2 The two divergent files

`001_auth.sql:123` declares `location GEOGRAPHY(Point,4326) NOT NULL`;
`004_provider.sql:94,346` index `providers.live_location` and `provider_locations.location`.
None of those three columns exists in the audited database, and **no migration drops them**
(`DROP COLUMN` on those names: 0 matches). PostGIS *is* installed (`spatial_ref_sys`,
`geometry_columns` present), and `apply_postgis_schema.sql` (repo root, 941 bytes) exists
precisely to `ADD COLUMN IF NOT EXISTS location GEOGRAPHY(Point,4326)` — which only makes
sense if the live tables were created without it.

Conclusion: this database was **not** built by running 001 and 004 verbatim. Which build
produced it is not recorded anywhere in the repo. Until the owner identifies it, 001/004 must
not be inserted into the ledger and must not be re-run (both use bare `CREATE TABLE`, which
would fail with `relation already exists`).

### 2.3 Why "4 of 61 recorded" is not merely bookkeeping

The ledger is the runner's only state. It currently records 5 of 61 files
(`041`, `045`, `050`, `051`, `054`). Two of those five are already anomalous:

* `045` — stored `295749c9…`, file is `1f3e4e0c…`. All migrations 045–054 are **untracked** in
  git (`??` in `git status`), so the file was edited after it ran; the added index was never
  applied. This is session-local drift, not tampering — but the runner cannot tell the difference.
* `050` — `checksum = 'manually-applied-for-race-test'`, which is not a hash and can never match.

Running `npm run docker:migrate` today would attempt 56 files, and 001/002/003/004/005 use
non-idempotent `CREATE TABLE`, so it aborts almost immediately — after possibly having executed
something partially. **Do not run it until §3 is approved.**

---

## 3. Proposed ledger repair plan (deliverable 3)

`docs/migration-ledger-reconciliation.proposed.sql` implements this; it refuses to run without
an explicit session opt-in and it rolls back if the row count is not 54.

**Phase 0 — freeze.** Nobody runs `docker:migrate` or `psql -f` against this database.
Archive the current ledger (`\copy migration.schema_migrations to …`).

**Phase 1 — execute the pending five, in dependency order,** each through the real runner so the
runner writes its own checksum/`execution_time_ms`/`applied_at`:

```
043 → 046_masking → 046_seed → 052_payment     (and ix_logs_started_at for 045)
```

None of these five is recorded today, so executing them is safe from the ledger's point of view.
`052_payment` should be rehearsed on a copy first — it is 13 KB with new tables, indexes and
`INSERT … chart_of_accounts`.

**Phase 2 — re-baseline 045.** Create the missing index, then replace its stored checksum with
the current file hash in the same transaction. This is the *only* case where an existing
checksum is legitimately rewritten, and it must be a deliberate, logged action.

**Phase 3 — insert the 49 verified-present rows** (§2, Section 2 of the SQL file), each with the
sha256 of the file as it exists on disk.

**Phase 4 — resolve the two disputed rows.** `050`'s sentinel and `001`/`004`'s divergence need
an owner decision, not a script.

**Phase 5 — verify.** Re-run `npm run docker:migrate` in dry mode; expect "0 pending" and no
checksum mismatch.

**Explicitly rejected options**

* Blind `INSERT` of all 56 unrecorded files — would mark 043/046/052 as applied while they are not.
* `INSERT … ON CONFLICT DO UPDATE` on checksums — silently rewrites history.
* Dropping and rebuilding `migration.schema_migrations` from the filesystem — loses `applied_at`,
  and would record `001`/`004` as applied when they are not.
* Running the runner against this database to "let it sort itself out" — aborts on 001.

---

## 4. Migration 054 — findings summary

| # | Finding | Severity | Recommendation |
|---|---|---|---|
| 1 | 437 call sites audited; 432 are predicates, all left-hand columns verified `uuid`; 0 non-parameter arguments | — | no action |
| 2 | Rewrite restores a real index condition where `id::text` degenerated into a filter (§1.4) | — | no action |
| 3 | 53 `::text` comparisons intentionally retained (mixed-type columns) | — | documented in `docs/legacy-id-deprecation-audit.md` §5 |
| 4 | `try_uuid` is `PARALLEL UNSAFE` | Low | `ALTER FUNCTION … PARALLEL SAFE` at next touch |
| 5 | `try_uuid` is executable by `PUBLIC` | Low | acceptable; optionally `REVOKE … FROM PUBLIC` |
| 6 | No `SET search_path` on the function | Low | add `SET search_path = pg_catalog` |
| 7 | No boot-time guard: missing 054 = `42883` on nearly every endpoint | **High** | apply 054 before deploying; optionally add a startup probe |
| 8 | Only one database target exists in the repo; staging/production presence unverified | **High** | run §1.7 per environment and attach the output to the change ticket |

---

## 5. Deployment sequence & rollback

**Sequence**

1. Rehearse 043 / 046_masking / 046_seed / 052_payment on a restored copy; diff the resulting
   schema against the copy.
2. Take a verified base backup / PITR checkpoint of the target.
3. Apply **054** (create-only) and verify with §1.7.
4. Apply the pending four in order; apply `ix_logs_started_at`; re-baseline 045's checksum.
5. Run the reconciliation SQL Section 2 (49 rows) — approved, single transaction.
6. Deploy the application code (which already assumes 043/046/052).
7. Smoke test: login, booking create, payment capture, refund action, number masking, settlement
   batch list, provider collection VPA, admin logs page.

**Rollback**

* **Code** — redeploy the previous images. No migration in this plan removes or renames anything,
  so old code runs against the new schema.
* **054** — leave it. It is additive and inert (a table, a prune function, a pure cast helper).
  Dropping it would break the deployed code, so it is never a rollback step.
* **043 / 046 / 052** — additive columns and new tables. `DROP COLUMN` / `DROP TABLE` only for
  those exact new objects, only if the code rollback also happens. `052` seeds
  `accounting.chart_of_accounts`; those two rows can stay (idempotent by `code`).
* **Ledger** — restore the pre-change snapshot in Phase 1. The 49 inserted rows can be deleted by
  filename; no other row is touched.
* **Data** — 046_seed only inserts `catalog.service_areas` rows; deleting them by city is safe
  because nothing references them by FK (verified: no FK points at `catalog.service_areas`)
  — re-verify before executing.

---

## 6. Verification performed (read-only)

* `pg_proc` / `pg_namespace` / `information_schema` / `pg_indexes` / `pg_constraint` / `pg_type`
  inspection of the target database.
* Full 61-file object-presence sweep; 12 discrepancies read back by hand from the source files
  (`034`, `039`, `009`, `010`, `018`, `041`, `012`, `008`, `011`, `046_seed`, `001`, `004`).
* `pg_database` enumeration + per-database probe for `try_uuid` / `logs.system_logs`.
* sha256 of all 61 files compared against `migration.schema_migrations`.
* 437-site `try_uuid` scan + 53-site `::text` inventory + left-hand-column inventory.
* `EXPLAIN` with `enable_seqscan = off` for the new and old predicate forms.
* Grep for `DROP COLUMN (location|live_location)` → 0 matches.
* `docker-compose.yml` inspected for the DB name and container topology.

**Not done, by instruction:** no DDL, no `INSERT` into any table, no migration execution, no
checksum change, no production access.
