# Migration checksum mismatches: 045 and 050 (dev) — report only

Status: **READ-ONLY. No `migration.schema_migrations` row was created, updated or
deleted for this report.** Every number below was measured on 2026-11-26 against
the live local instance (`127.0.0.1:5432`, PostgreSQL 18). Approvals required
before any of the "safe plan" steps are executed are called out per step.

## 1. What the runner does today

```
npx tsx migrations/runner.ts --dry-run        (dev: bharatclap_migration_test)
Found 90 migration files, 19 already applied.
CHECKSUM MISMATCH: 045_number_masking.sql
   Applied:  295749c97315db9d5e20a090ea85e555b410e7f36fbce69e929d08901d7fde2d
   Current:  1f3e4e0cb11380985f82719d703429a832e7ce97d7876345823e5389988e3c69
   Applied at: Tue Nov 03 2026 13:44:58 GMT+0530
CHECKSUM MISMATCH: 050_admin_assignment_history.sql
   Applied:  manually-applied-for-race-test
   Current:  59e2c8d2f4f1a518c0c38923d2c82ccec04cded299b171c6f2d1ce7dcfbb64c6
   Applied at: Fri Nov 06 2026 18:20:01 GMT+0530
Migration aborted: checksum mismatch detected.   (exit code 1)
```

Only these two files mismatch; all 17 other recorded files match. Checksum
verification (`migrations/runner.ts` Phase 1, L112-144) runs **before** pending
migrations are computed (L147) and `process.exit(1)`s, so:

> **Consequence today:** on this dev database the runner cannot apply *anything*,
> including the new `082_bank_validation_attempts.sql`. 082 was applied to dev by
> hand (`psql -1 -v ON_ERROR_STOP=1`) and therefore has **no ledger row** — it
> shows as pending. This is the one intentional, still-open ledger gap.

`--force 45` / `--force 50` is not an escape hatch: `--force` only relaxes the
message (L132-133), is disabled when `NODE_ENV=production`, and does not create a
ledger row for an already-recorded file — the file is still filtered out of
`pending` because its filename is in the ledger (L147).

## 2. Measured state

| File | On-disk bytes | On-disk sha256 (runner + raw bytes agree) | dev ledger | rehearsal ledger | g4a_fresh ledger |
|---|---|---|---|---|---|
| `045_number_masking.sql` | 5367, LF | `1f3e4e0c…e3c69` | `295749c9…7fde2d` ❌ | `1f3e4e0c…e3c69` ✅ | `1f3e4e0c…e3c69` ✅ |
| `050_admin_assignment_history.sql` | 4766, CRLF | `59e2c8d2…bb64c6` | `manually-applied-for-race-test` ❌ | `59e2c8d2…bb64c6` ✅ | `59e2c8d2…bb64c6` ✅ |

Git: **both files are untracked** (`?? migrations/045_number_masking.sql`,
`?? migrations/050_admin_assignment_history.sql`; `git log` on each returns
nothing). There is no committed copy of either, so the "old 045" that produced
`295749c9…` is not recoverable from history.

Hashing is not a confounder: the runner hashes `fs.readFileSync(path,'utf-8')`
(L39-42) and I verified `runner == rawbytes` for all three files, no BOM;
050's CRLF endings are included in its current hash and are identical to the
hash the two clean databases recorded.

## 3. Interpretation (measured fact vs inference)

**Measured fact — dev is schema-behind, not just bookkeeping-wrong.**

```
call_sessions_booking_id_fkey  (FK masking.call_sessions.booking_id -> booking.bookings, ON DELETE CASCADE)
  bharatclap_rehearsal        : present, confdeltype = c
  bharatclap_g4a_fresh        : present, confdeltype = c
  bharatclap_migration_test   : MISSING (0 rows)
```

`masking` column-by-column, dev vs rehearsal: **no differences**. All five 045
objects exist in dev (`virtual_numbers`, `call_sessions`, `call_logs`, both
sessions, `vendor_call_id` unique). Booking↔session data is clean: 1 session,
0 orphans, 8 call logs. 050's objects exist in dev
(`booking.assignment_history`, `booking.release_requests`).

**Inference (high confidence):** dev applied a pre-FK revision of 045 on
2026-11-03; the file was later extended with the orphan-DELETE + `ADD CONSTRAINT`
block (its own comment says it exists "so re-application stays idempotent on any
environments that ran a pre-FK version"), and the ledger row was never refreshed.
The two clean databases applied the current file, which is why their checksum
equals the on-disk hash. 050's dev row is a sentinel written by
`scripts/_apply050_and_check.js` (L19-22, `ON CONFLICT DO NOTHING`), which
recorded a literal string instead of a hash.

**Unverified:** whether the pre-FK 045 revision differed in anything besides the
FK/grants block at the tail, and whether dev's 045 run ever executed those
DELETEs (it could not have — they are not in the recorded version).

## 4. Why this matters beyond dev

* No payout-CASCADE integrity on dev: a hard-deleted booking leaves masking
  sessions/logs behind instead of cascading, so dev does not exercise prod
  behaviour for the masking scheduler or for booking deletion.
* The whole migration pipeline is dead on dev (exit 1) — 082 and every future
  migration can only be hand-applied there, which multiplies exactly the drift
  this report is about.
* **Staging/prod are unaffected if provisioned by full run**: no ledger exists
  there yet, the runner takes the `schema_migrations` DDL path (L60-77) and
  applies all 90 files in filename order. The risk is *cloning this dev database*
  — a `pg_dump`/restore of `bharatclap_migration_test` copies both bad rows and
  the missing FK into the new environment.

## 5. Safe plan (each step needs its own approval)

**Step 0 — no code/config required, do first (read-only).**
Keep the mismatch as a loud, reproducible signal: `runner --dry-run` output is
the acceptance test for the fix.

**Step 1 — close the real schema gap in dev with a forward patch, not a replay.**
Create `083_masking_fk_reconcile.sql` (numbering to be confirmed at writing time)
that:
* pre-checks and reports orphans (`SELECT count(*) … booking_id NOT IN (…)`) and
  **fails rather than deleting** if any exist — never blind-replay 045's
  `DELETE FROM masking.call_sessions` / `DELETE FROM masking.call_logs`, which on
  a half-restored database would destroy rows;
* `ALTER TABLE masking.call_sessions DROP CONSTRAINT IF EXISTS
  call_sessions_booking_id_fkey; ADD CONSTRAINT … REFERENCES booking.bookings(id)
  ON DELETE CASCADE;` — the same statements the current 045 tail holds, so the
  patch converges dev onto the state the clean databases reached by running 045;
* re-runs 045's guarded `DO $$ … GRANT` block (idempotent, role-conditional).
No `schema_migrations` write is implied by the patch itself; the runner records
083 normally. **Approval: writing a new migration file + applying it to dev.**

**Step 2 — ledger correction for 045 and 050 (deferred, needs explicit approval).**
After Step 1 verifies, the recorded values become true: 045 →
`1f3e4e0cb11380985f82719d703429a832e7ce97d7876345823e5389988e3c69`, 050 →
`59e2c8d2f4f1a518c0c38923d2c82ccec04cded299b171c6f2d1ce7dcfbb64c6`. Two options:
* **A (recommended): direct `UPDATE` of the two rows**, in one transaction, after
  a `pg_dump -Fc` backup, with the pre-values logged in the same script. Cheapest,
  keeps history intact (one row per file, `applied_at` untouched).
* **B: `DELETE` the two rows and let the runner re-apply both files.** Rejected —
  045 would re-run its `DELETE FROM masking.call_sessions WHERE booking_id NOT IN
  (SELECT id FROM booking.bookings)` against a live-schema database, and 050 may
  not be fully replayable. Not worth the blast radius for a bookkeeping fix.

Either way the write is two rows, no ledger row for any *other* file, and the
`applied_at`/`execution_time_ms` of 045/050 are left as they are.
**Approval: the ledger write itself, with the exact SQL shown first.**

**Step 3 — file hygiene, no checksum effect.**
`045` and `050` must be committed so their bytes are fixed and diffable (they are
untracked today; a checksum with no source of truth is unfalsifiable). Line
endings should be pinned (`*.sql text eol=lf` in `.gitattributes`) so a checkout
on another machine cannot silently change a hash — 050 is CRLF right now.

**Step 4 — provenance: stop the sentinel class of bug.**
`scripts/_apply050_and_check.js` hard-codes `'manually-applied-for-race-test'`.
Either delete the script or make it insert the real `computeChecksum` value.
Any other environment whose ledger was written by a hand script should be
`runner --dry-run`-checked before deploy; `scripts/reconcile-migration-ledger.js`
(L41-46) already discusses REBASELINE handling and is the reviewed tool for that
conversation — it must not be run without approval.

**Step 5 — dev-specific: record 082.**
082 was hand-applied and has no ledger row. Once Step 2 unblocks the runner, the
next `runner` run records 082 normally (its `IF NOT EXISTS` / guarded constraint
form makes the re-apply a no-op). Alternative: add its row in the same approved
transaction as Step 2. Not a mismatch, just an unfinished application, but it must
be visible so nobody concludes 082 was never applied.

## 6. Explicitly out of scope

* No `INSERT`/`UPDATE`/`DELETE` against `migration.schema_migrations` was run for
  045/050, and none will be run without the Step 2 approval.
* No `--force`, no edits to `045_number_masking.sql` / `050_admin_assignment_history.sql`.
* No replay of any 045/050 statement on any database.
