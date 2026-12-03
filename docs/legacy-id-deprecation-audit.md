# Legacy Mongo ID Deprecation Audit

**Phase 1 — MongoDB runtime removal. Status: complete, non-destructive.**
No column, index, or legacy lookup path was dropped. No production data was modified
and no destructive migration was executed.

---

## 1. Scope

| Layer | Decision |
| --- | --- |
| MongoDB driver packages (`mongoose`, `mongodb`) | **Removed** from every `package.json` |
| Mongoose models, log writers, log readers, pagination helpers | **Deleted**, replaced by PostgreSQL |
| `MONGO_URI` / `*_DB_URI` environment variables | **Removed** from `.env`, `.env.example`, `ENV_REFERENCE.md`, `envValidator` |
| Mongo one-off scripts, Mongo E2E suites, Mongo migration tooling | **Deleted** (or ported to PostgreSQL where operationally required) |
| `legacy_mongo_id` columns, unique indexes, lookup fallbacks | **Kept** — still needed by shipped clients and historical rows |
| Column-side `::text` casts in lookup predicates | **Converted** to indexed UUID-first form (433 sites) |
| Full purge of `legacy_mongo_id` | **Deferred** to a separately approved phase (§9) |

---

## 2. What was removed at runtime

### Packages
`mongoose` and `mongodb` deleted from the root and `shared` manifests. Every service
resolves `pg` only.

### Deleted source
- `shared/src/models/SystemLog.ts` — the only Mongoose model left in the monorepo.
- `shared/src/pagination/*` (7 files) and the stale compiled duplicate `shared/pagination/` (17 files) — mongoose-typed cursor/offset helpers with no consumers.
- `payment-service/src/app.ts` — dead `import mongoose from 'mongoose'`.
- 16 Mongo-backed E2E/ops suites under `booking-service/src/tests/` (they imported `mongoose` and could no longer compile).
- `booking-service/src/tests/financePhase0Phase1.test.ts`, `runEnterpriseFinanceProdCheck.ts` — imported `../models/Booking` and `provider-service/src/models/DispatchSetting`, both of which no longer exist.
- `auth-service/src/scripts/test_e2e_production_lifecycle.ts`, `test_failure_recovery_proofs.ts`.
- `provider-service/scripts/seedProviders.js`.
- `migrations/data/migrate.ts`, `migrations/test/gate1_local_rehearsal.ts`, `migrations/test/gate2_kill_resume.ts` — the Mongo→PG importer and its rehearsal gates (they `import { MongoClient }`).
- `scripts/`: `migrate-db.js`, `sync-docker-db.js`, `sync_banners_to_pg.js`, `sync_catalog_to_pg.js`, `fix-subservices-db.js`, `testAccountDeletionRuntimeFlow.js`, `testProviderDeletionFinancialAudit.js`, `testRazorpayLiveIntegration.js`, `verifyAccountDeletionFlow.js`.

### Ported instead of deleted
`auth-service/scripts/break-glass-unlock.js` — the documented emergency admin unlock.
It now runs against `auth.admins` / `auth.admin_activity_logs` with `pg`, keeps the
`--reset-2fa` flag, and additionally bumps `token_version` so existing admin sessions die.

### New PostgreSQL replacements
| Concern | File |
| --- | --- |
| Log storage | `migrations/054_system_logs_and_uuid_helpers.sql` → `logs.system_logs` |
| Log writes | `shared/src/db/systemLogStore.ts` (`insertSystemLog`, fire-and-forget) |
| Log reads | `shared/src/routes/logRoutes.ts` → `querySystemLogs` |
| UUID helpers | `shared/src/utils/uuid.ts`, `public.try_uuid(text)` in migration 054 |
| Gateway shutdown | `api-gateway/src/utils/lifecycle.ts` now drains an optional `pgPool` instead of a Mongoose connection |

`globalErrorHandler` was also rewritten to speak PostgreSQL: `23505` → 409 duplicate,
`40001`/`40P01` → 409 retry. The old `err.message.includes('version')` branch (which
turned any error whose text contained "version" into a 409) is gone.

---

## 3. PostgreSQL is the only datastore

`createPgPool()` (`shared/src/db/pool.ts`) resolves the connection in this order:
`PG_URI` → `DATABASE_URL` → `PG_URL`, otherwise discrete `PG_HOST` / `PG_PORT` /
`PG_USER` / `PG_PASSWORD` / `PG_DATABASE` with localhost defaults. `MONGO_URI` is no
longer read anywhere and no longer required at startup (`shared/src/config/envValidator.ts`).

`payment-service/.env` and `refund-service/.env` previously carried only Mongo URIs and
now carry `PG_URI` + `DATABASE_URL` like the rest.

---

## 4. UUID-first lookup policy

Every row is keyed by a UUID. A Mongo ObjectId string is a *fallback* value only,
matched against `legacy_mongo_id`.

```sql
-- forbidden: casts the column, cannot use the primary key index
WHERE id::text = $1

-- required: casts the parameter through an immutable helper, both sides stay equality
WHERE id = public.try_uuid($1)
```

`public.try_uuid(text)` (migration 054) is `IMMUTABLE` plpgsql that returns `NULL`
instead of raising `invalid_text_representation` when handed a legacy ObjectId.

### Conversion performed

433 comparison sites in 92 files:

| Form | Rewritten to |
| --- | --- |
| `x.id::text = $1 OR x.legacy_mongo_id = $1` | `x.id = public.try_uuid($1) OR x.legacy_mongo_id = $1` |
| `x.user_id::text = $2` | `x.user_id = public.try_uuid($2)` |
| `x.provider_id::text = $${n}` (template param) | `x.provider_id = public.try_uuid($${n})` |
| `x.id::text != $2` | `x.id != public.try_uuid($2)` |

### How the rewrite was proven type-safe

A column-side cast may only be replaced when the column is `uuid`. Guessing would turn
a working query into `operator does not exist: text = uuid`. The column types were
therefore read from the live catalog (`information_schema.columns`, 522 `id`-like
columns) and the rewrite was restricted to the 42 column names that are `uuid` in
**every** table that declares them.

Deliberately excluded because the same column name is `text` or `varchar` somewhere:

`booking_id` (`booking.bookings.booking_id` is the human display id), `collection_id`,
`refund_id`, `payout_id`, `quote_id`, `reference_id`, `transaction_id`, `event_id`,
`target_id`, `batch_id`, `link_id`, `public_id`, `place_id`.

`id` is converted everywhere: the only non-UUID `id` in the schema is
`catalog.fee_rule_audit.id` (bigint), and that table is written by
`catalog-service/src/repositories/feeRuleRepository.ts`, which contains no `id::text`
predicate.

### Proof the rewrite is actually index-backed

`try_uuid()` is marked `IMMUTABLE`, so the planner folds it to a constant instead of
evaluating it per row. Measured on the local database after applying migration 054:

```
EXPLAIN (COSTS OFF) SELECT id FROM auth.users WHERE id = public.try_uuid($1)
  Index Only Scan using users_pkey on users
  Index Cond: (id = '3f2504e0-4f89-11d3-9a0c-0305e82c3301'::uuid)
```

Behaviour checks on the same database:

| Input | `public.try_uuid(input)` |
| --- | --- |
| A 24-hex ObjectId | `NULL` (no exception) |
| `''` | `NULL` |
| A UUID | the UUID |
| Legacy-id lookup through the rewritten predicate (`id = try_uuid($1) OR legacy_mongo_id = $1`) | 0 rows, no error |

### Remaining casts (53 comparisons across 70 lines) and why they stay

By column:

| Column | Comparisons |
| --- | --- |
| `booking_id` | 26 |
| `id` | 22 |
| `provider_id` | 2 |
| `user_id`, `requested_by`, `subservice_id` | 1 each |

By predicate family, and the reason each one is not convertible yet:

| Family | Why it stays text-domain |
| --- | --- |
| `col::text = ANY($n)` (21 predicates) | The arrays can legitimately mix UUIDs and legacy ObjectIds. `= ANY($n::uuid[])` would raise `invalid input syntax for type uuid` on the first ObjectId, so these must remain in the text domain until no client sends ObjectIds. |
| `booking_id::text` against a parameter, including `booking_id IN (SELECT …)` fallbacks | Needs a per-table split: `booking.bookings.booking_id` is `text` (human display id) while `provider.job_requests.booking_id` is `uuid`. Converting blind would break display-id lookups. |
| `id::text ILIKE $n` (4 predicates) | Intentional prefix search over an id, not an equality probe. |
| `jr.booking_id::text = wt.reference_id` / `jr.provider_id::text = wt.provider_id::text` | Reconciliation join between two text columns; there is no parameter to normalise. |

Net effect: every equality lookup on a UUID column is now index-backed; only the
array, display-id, search, and reconciliation forms remain text-domain.

---

## 5. Legacy ID surface in the database

| Metric | Value |
| --- | --- |
| Tables with a `legacy_mongo_id` column | **111** (all `text`) |
| Partial unique indexes on `legacy_mongo_id` | **72** |
| Tables with the column but no unique index | **39** |
| `migration.mongo_id_map` rows (ObjectId → UUID) | **0** |

The last two rows are the most important facts in this document:

1. 39 of the 111 tables cannot guarantee a one-to-one ObjectId↔UUID mapping, because index coverage for `legacy_mongo_id` was never completed. A purge would silently orphan or collide rows on exactly those tables.
2. `migration.mongo_id_map` is **empty** in this database, even though
   `migrations/007_migration_infra.sql` created it. Without that map there is no
   authoritative record of which ObjectId became which UUID, so a purge has no
   reconciliation source and no rollback target.

---

## 6. Code-side inventory

403 references to `legacy_mongo_id` across 90 files:

| Service | References |
| --- | --- |
| booking-service | 126 |
| provider-service | 99 |
| catalog-service | 71 |
| payment-service | 44 |
| notification-service | 27 |
| auth-service | 25 |
| refund-service | 6 |
| shared | 5 |
| admin-service / api-gateway / frontend | 0 |

Because line numbers move with every refactor, the inventory is regenerated on demand
rather than pasted here:

```powershell
Get-ChildItem -Recurse -File -Include *.ts |
  Where-Object { $_.FullName -notmatch '\\node_modules\\|\\dist\\|\\build\\|\\src\\tests\\' } |
  Select-String -Pattern 'legacy_mongo_id' |
  ForEach-Object { $_.Path + ':' + $_.LineNumber + '  ' + $_.Line.Trim() }
```

---

## 7. API compatibility

Unchanged:
- Every endpoint accepts either a UUID or a legacy ObjectId wherever an id is accepted.
- Response bodies are unchanged: ids are the PostgreSQL UUIDs, exactly as before this phase.
- No route, request field, or status code changed as part of the Mongo removal.

Improved, and worth knowing before a client upgrade:
- A UUID supplied in upper case now resolves. Previously `col::text = $1` failed because PostgreSQL renders UUIDs in lower case; `try_uuid()` normalises before comparing.
- Failed lookups no longer sequential-scan: an index probe on the primary key runs first, with the `legacy_mongo_id` unique index as fallback.

Clients currently depend on exactly one compatibility primitive: a 24-hex ObjectId,
when echoed back, still resolves to the same row through `legacy_mongo_id`. That
primitive is the thing that must be retired in phase 2.

---

## 8. Clients

| App | Version | Legacy-ID exposure |
| --- | --- | --- |
| `customerapp` (Flutter) | `1.0.0+2` | Consumes ids from API responses. No client code constructs or parses ObjectIds; nothing to change until the API stops honouring them. |
| `serviceapp` (Flutter) | `1.0.0+1` | Same. |
| `frontend` (Next.js) | — | Same; no `legacy_mongo_id` references. |

Phase 2 must still verify locally persisted ids (secure storage / shared_preferences)
per installed release, because a device can hold an id that was cached under an older
build. That audit is a phase-2 deliverable; it cannot be answered from the repository.

---

## 9. Historical references kept as evidence

Retained deliberately, not by oversight:
- `migrations/007_migration_infra.sql` — creates `migration.mongo_id_map`, `checkpoints`, `failed_records`, `verification` (already applied; migrations are immutable once checksummed).
- `migrations/PHASE7_REHEARSAL_REPORT.md` — the migration rehearsal record.
- `docs/security-audit/run-1`, `run-2` — historical audit snapshots that mention Mongoose.
- The 111 `legacy_mongo_id` columns and 72 unique indexes.
- `migration.mongo_id_map` (empty, see §5).

---

## 10. Phase 2 — prerequisites for the purge (separate approval required)

The purge may not start until all six are satisfied:

1. **Mapping evidence.** Either populate `migration.mongo_id_map` from the original
   dump, or prove per table that `legacy_mongo_id` is unique where an index exists and
   that the 39 unindexed tables hold no ObjectIds at all.
2. **Usage telemetry.** Emit a counter every time a lookup matches on `legacy_mongo_id`
   instead of `id`. Right now nothing measures this, so "no client uses legacy ids"
   is an assumption, not a fact. Ship the counter, observe a full release cycle, and
   require zero hits before dropping.
3. **Client floor.** A published minimum app version for both Flutter apps, plus a
   forced-upgrade gate, so no supported build can send an ObjectId.
4. **Compatibility verification.** A checklist per endpoint that takes an id:
   request → expected row → response, run against staging with the columns still present.
5. **Rollback plan.** Point-in-time recovery target plus a per-table restore procedure
   for `legacy_mongo_id`, and an acceptance test that a restored column immediately
   restores old-client compatibility.
6. **Ordering.** Drop the fallback predicates from the SQL first and observe one cycle
   with columns intact; drop the columns in a later migration. Never both at once.

---

## 11. Deployment notes

`migrations/054_system_logs_and_uuid_helpers.sql` is **required, not optional**: 433
predicates now call `public.try_uuid(...)`, so any environment without the function
will fail those lookups with `function public.try_uuid(text) does not exist`.

Apply it before deploying this code. The migration is create-only and idempotent
(`CREATE SCHEMA/TABLE/INDEX IF NOT EXISTS`, `CREATE OR REPLACE FUNCTION`), so a
re-run is harmless.

Local state after this phase:
- 054 applied to `bharatclap_migration_test` (161 ms), with `logs.system_logs` written
  and read successfully in a smoke test.
- `migration.schema_migrations` holds only **4** of the 61 migration files, while the
  schema itself is fully built. The bookkeeping is therefore out of sync with reality,
  so `npm run docker:migrate` against this database would try to re-apply 57 files it
  believes are missing. Reconcile the ledger before relying on the runner here.

---

## 12. Verification performed this phase

- `tsc --noEmit` clean for `shared`, `api-gateway`, `auth-service`, `catalog-service`,
  `provider-service`, `booking-service`, `payment-service`, `notification-service`,
  `refund-service`, `admin-service`.
- `payment-service`: 3 suites / 21 tests pass.
- `admin-service`: 5 suites / 48 tests pass.
- `booking-service`: 4 suites / 63 tests pass. One pre-existing failure remains,
  `tests/securityAndWallet.test.ts` → *"should assign support_admin as default
  fallback role for unassigned admin users"*: the test expects a 403 for
  `role:'admin'` with no `admin_role`, but `checkPermission` short-circuits with
  `next()` whenever `userRole === 'admin'` **or** `admin_role` is absent. The test and
  the middleware disagree about the default role; it is unrelated to the datastore
  work and is recorded here rather than silently changed. It is also a real
  authorization gap: any token with `role: 'admin'` passes every `checkPermission`
  guard regardless of `admin_role`. Worth a dedicated fix.
- Database smoke test (local, `bharatclap_migration_test`): `try_uuid` returns `NULL`
  for a legacy ObjectId and `''`, the UUID for a UUID; the rewritten predicate returns
  0 rows without raising; `EXPLAIN` confirms `Index Only Scan using users_pkey`;
  `logs.system_logs` insert + delete round-trips.
