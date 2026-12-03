# Deploy checklist — staging & prod (BharatClap backend)

Scope: everything needed to ship the bank-verification retry ladder + payout-hold
report work (migration `082_bank_validation_attempts.sql`, provider-service
changes, frontend settlements panel). Sections are ordered; do not reorder 3 and
4 — code that reads the new columns must not start before the columns exist.

Commands assume PowerShell and the repo root. `psql` path is the local PG 18
install; on the server use the container instead
(`docker compose exec -T postgres psql -U postgres -d <db>`).

---

## 0. Pre-flight (blockers first)

- [ ] **Run the dry-run and read it.** `npx tsx migrations/runner.ts --dry-run`
      must exit 0. On the dev database it exits 1 today because of the 045/050
      checksum mismatches — see
      [docs/migration-checksum-mismatch-045-050.report.md](migration-checksum-mismatch-045-050.report.md).
      That report's Step 1 + Step 2 approvals are the prerequisite for using the
      runner at all on a database that already has those rows.
- [ ] **Never deploy by cloning the dev database.** A `pg_dump`/restore of
      `bharatclap_migration_test` carries both bad ledger rows *and* the missing
      `masking.call_sessions_booking_id_fkey` FK. Provision staging/prod from
      `migrations/*.sql` (fresh runner run) or from a known-good dump
      (`bharatclap_rehearsal` / `bharatclap_g4a_fresh` are clean on 045/050).
- [ ] Record row counts you will want back: settlements held, providers with a
      non-`verified` bank row, `provider_bank_details` rows with
      `razorpay_validation_id IS NULL`.
      ```sql
      SELECT (SELECT count(*) FROM provider.provider_settlements WHERE status = 'ready_for_payout') AS ready,
             (SELECT count(*) FROM provider.provider_bank_details WHERE status <> 'verified')      AS unverified_bank,
             (SELECT count(*) FROM provider.provider_bank_details)                                  AS bank_rows;
      ```
- [ ] Backup immediately before migrating:
      `pg_dump -Fc -f backup_pre_082.dump <db>` (or `docker compose exec -T postgres pg_dump -Fc -U postgres <db> > backup_pre_082.dump`).
- [ ] Confirm `max_connections` vs service pool sizes (`PG_POOL_MAX` × number of
      services) so this deploy does not start a connection storm; dev default is
      20 per service (`shared/src/db/pool.ts`) against `max_connections=100`.

## 1. Env vars

Set in the platform env (not committed). `docker-compose.yml` has hardcoded
fallbacks for several secrets — **compose defaults must never be what prod
uses**; override every one of them in `.env` or the orchestrator.

| Var | Where | Required | Notes |
|---|---|---|---|
| `PG_URI` / `DATABASE_URL` | all services | yes | same DB, per-schema roles in prod |
| `REDIS_URL` | all services | yes | rate-limit stores, socket.io adapter, event bus |
| `JWT_SECRET`, `JWT_REFRESH_SECRET` | auth + every verifier | yes | must match across services |
| `INTERNAL_SERVICE_KEY` | all services | yes | `shared/src/utils/internalAuth.ts` throws if missing; required for `POST /api/notifications` |
| `ENCRYPTION_KEY` | provider-service | yes | **immutable**: encrypts `account_number_encrypted`. Rotating it makes existing bank accounts unreadable |
| `NODE_ENV` | all | yes | `production` turns on fail-closed paths (rate-limit enforcement, webhook placeholder rejection, `--force` disabled) |
| `CORS_ORIGINS` | each service + gateway | yes | comma list of real app origins |
| `RAZORPAY_KEY_ID` / `RAZORPAY_KEY_SECRET` | payment + provider | yes | provider-code fails fast in prod if `RAZORPAY_KEY_ID` is unset (`services/razorpayXService.ts` L12); the `rzp_test_mock_key` fallback is test-only |
| `RAZORPAY_WEBHOOK_SECRET` | payment-service | yes | `handleRazorpayWebhook` returns 500 when unset |
| `RAZORPAY_PAYOUT_WEBHOOK_SECRET` | provider-service | yes | RazorpayX secret; falls back to `RAZORPAY_WEBHOOK_SECRET`. A `…_KEY_SECRET` fallback is wrong here — RazorpayX signs with its own secret |
| `RAZORPAYX_ACCOUNT_NUMBER` | provider-service | yes | `razorpayXService.ts` L335 has a demo default |
| `AUTH_SERVICE_URL`, `CATALOG_SERVICE_URL`, `BOOKING_SERVICE_URL`, `PAYMENT_SERVICE_URL`, `PROVIDER_SERVICE_URL`, `NOTIFICATION_SERVICE_URL` | as used | yes | `provider-service/src/utils/internalApi.ts` defaults to `127.0.0.1:<port>` — silently wrong in containers |
| `WEBHOOK_BASE_URL` | root config | yes | public URL you register below |
| `SETTLEMENT_CRON_INTERVAL_HOURS` | provider-service | optional | default 4 (`utils/settlementCron.ts` L8) |
| `BANK_VALIDATION_STALE_HOURS` | provider-service | optional | default 72; escalation threshold for stuck-under-review rows |
| `BANK_CHANGE_COOLDOWN_HOURS` | provider-service | optional | default 24; anti-takeover window |
| `BANK_VERIFICATION_RECHECK_DISABLED` | provider-service | deploy window only | `true` = kill switch for the recheck job; see §4 |
| `PG_POOL_MAX` | all services | optional | nothing sets it today; pool = 20 |
| `MSG91_*`, `SMTP_*`, `GOOGLE_MAPS_API_KEY` | notification/auth/provider | yes | unchanged from current prod |
| `TELEPHONY_WEBHOOK_SECRET`, `EXOTEL_*` | booking/masking | if masking live | fail-closed in prod when placeholder |

## 2. Migration order

The runner sorts by filename and applies everything not in
`migration.schema_migrations`, one transaction per file, so "order" = "the
numeric prefixes are right and no two files claim the same number".

Relevant tail: `078_service_content.sql` → `079_otp_delivery_tracking.sql` →
`080_bank_verification.sql` → `081_support_tickets.sql` →
**`082_bank_validation_attempts.sql`**.

- Known duplicate-numbered files exist earlier in the tree (`046_masking_number_
  cooling` / `046_seed_bengaluru_locations`, two `052_*`, two `053_*`). They are
  ordered alphabetically by full filename; no action needed, but do not "fix"
  one by renaming it — that changes the ledger key.
- 082 is additive and re-runnable: four new columns on
  `provider.provider_bank_details`, one on `provider.provider_settlements`, all
  `NOT NULL DEFAULT` / nullable, plus a drop-then-add named CHECK. No backfill,
  no data rewrite, no new index (the existing partial `ix_settlement_payout` on
  `status = 'ready_for_payout'` already serves the report query).
- Apply **before** starting the new provider-service build:
  ```powershell
  npx tsx migrations/runner.ts            # records 082 in the ledger
  ```
  Only if the runner is blocked by the 045/050 issue and you have an explicit
  approval for hand application, apply it directly and record that you did:
  ```powershell
  $env:PGPASSWORD='...'
  & psql.exe -h <host> -U <user> -d <db> -v ON_ERROR_STOP=1 -1 -f migrations/082_bank_validation_attempts.sql
  ```
- Post-apply verification:
  ```sql
  SELECT column_name FROM information_schema.columns
   WHERE table_schema='provider' AND table_name IN ('provider_bank_details','provider_settlements')
     AND column_name IN ('validation_attempt_count','last_validation_attempt_at',
                         'manual_attention_required','manual_attention_reason','payout_hold_notified_at');
  -- expect 5 rows
  SELECT filename, checksum FROM migration.schema_migrations WHERE filename LIKE '08%';
  ```

## 3. Deploy code

Order matters only in that the DB must be ahead of the app:

1. provider-service (retry ladder, first-hold notification, `/admin/payout-holds`)
2. payment-service (no change in this batch; restart only if env changed)
3. frontend (admin console — "Bank Verification Holds" panel on `/admin/settlements`)

Typecheck evidence at time of writing: `provider-service` and `frontend`
`tsc --noEmit` both exit 0.

## 4. Webhook registration

Register on the Razorpay / RazorpayX dashboards against the **public** URL
(`WEBHOOK_BASE_URL`). Both gateways proxy `/api/providers/*` to
provider-service:5003 (`api-gateway/src/app.ts` L528-539), so the paths below
work through the gateway; if your LB talks to services directly, use
`http://<provider-host>:5003/...` instead.

| Endpoint | Secret used to verify | Events to subscribe |
|---|---|---|
| `POST {WEBHOOK_BASE_URL}/api/providers/webhooks/razorpay` | `RAZORPAY_PAYOUT_WEBHOOK_SECRET` \| `RAZORPAY_WEBHOOK_SECRET` | `payment.captured`, `order.paid` (dedup via `provider.processed_webhook_events`) |
| `POST {WEBHOOK_BASE_URL}/api/providers/onboarding/webhook` | same (same handler) | keep only if the older RazorpayX onboarding hook is registered |
| `POST {WEBHOOK_BASE_URL}/api/providers/webhooks/razorpay-payouts` | `RAZORPAY_PAYOUT_WEBHOOK_SECRET` | `payout.created`, `payout.paid`, `payout.failed` |
| `POST {WEBHOOK_BASE_URL}/api/providers/webhooks/razorpay-fund-account-validation` | `RAZORPAY_PAYOUT_WEBHOOK_SECRET` | `fund_account.validation.created`, `fund_account.validation.processing`, `fund_account.validation.completed`, `fund_account.validation.failed` |
| `POST {WEBHOOK_BASE_URL}/api/payments/webhook` (payment-service) | `RAZORPAY_WEBHOOK_SECRET` | `payment.captured`, `payment.failed`, `order.paid` |
| `POST {WEBHOOK_BASE_URL}/api/payments/razorpay-qr/webhook` (payment-service) | `RAZORPAY_WEBHOOK_SECRET` | QR/street orders only, if the QR feature is enabled |

Rules that make or break this:

- **The RazorpayX secret and the Razorpay key secret are different strings.**
  The fund-account-validation handler 500s if the secret is unset or still a
  `<placeholder>` (`controllers/provider/fundAccountValidationController.ts`
  L12-19) — that is deliberate: an unverified webhook must not flip bank status.
- Register **all four** `fund_account.validation.*` events; the handler ignores
  non-terminal statuses but the `created`/`processing` deliveries are what prove
  the registration works.
- The handlers reply 500 on unexpected internal errors so Razorpay retries. Do
  not put a proxy in front that swallows 5xx or rewrites the body — the HMAC is
  checked against `req.rawBody`, so any body re-serialization fails the check.
- Confirm no CDN/WAF strips `x-razorpay-signature` / `x-razorpay-event-id`.

## 5. Smoke test (run after §2-§4)

Kill switches are on while you smoke-test, so nothing charges money twice.

```powershell
# 0. Workers and webhooks off for the test window
$env:BANK_VERIFICATION_RECHECK_DISABLED = 'true'   # then restart provider-service
```

```powershell
# 1. Health of every service (liveness + readiness + metrics are all exposed)
foreach ($p in 5000,5001,5002,5003,5004,5005,5006,5007,5008,5009) {
  try { $r = Invoke-RestMethod "http://localhost:$p/health/ready" -TimeoutSec 5
        Write-Output "$p ready" } catch { Write-Output "$p FAILED $($_.Exception.Message)" } }
```

```powershell
# 2. Admin auth + the new report endpoint (token from the admin login)
$tok = '<admin JWT with payouts:view>'
Invoke-RestMethod -Uri "$env:WEBHOOK_BASE_URL/api/providers/admin/payout-holds?limit=50" `
  -Headers @{ Authorization = "Bearer $tok" } | ConvertTo-Json -Depth 5
# expect: { stats: { heldCount, heldAmount, providerCount, manualAttentionCount,
#                    manualAttentionAmount, oldestHeldAt }, pagination, holds: [...] }
```

```sql
-- 3. The retry ladder exists and is being metered.
SELECT status, validation_attempt_count, last_validation_attempt_at,
       manual_attention_required, left(manual_attention_reason, 40) AS reason
  FROM provider.provider_bank_details ORDER BY updated_at DESC LIMIT 20;

-- 4. First-hold-only notification: exactly one notified row per settlement.
SELECT payout_hold_notified_at IS NOT NULL AS notified, count(*)
  FROM provider.provider_settlements WHERE status = 'ready_for_payout' GROUP BY 1;
SELECT id, jsonb_array_length(COALESCE(audit_trail,'[]'::jsonb)) AS trail_entries
  FROM provider.provider_settlements WHERE payout_hold_notified_at IS NOT NULL
 ORDER BY trail_entries DESC LIMIT 5;   -- repeated sweeps must NOT grow this

-- 5. Nothing escalated that should not have (attempts must never exceed 3
--    without manual_attention_required = true).
SELECT count(*) FROM provider.provider_bank_details
 WHERE validation_attempt_count > 3 AND manual_attention_required = FALSE;  -- expect 0
```

```powershell
# 6. Bank-verification happy path against one test provider (kill switch off):
$env:BANK_VERIFICATION_RECHECK_DISABLED = 'false'   # restart provider-service
# Watch for: [BANK-RECHECK] ... attempt N/3, and after the cap the single
# "Bank account needs your attention" notification.
docker compose logs -f provider-service | Select-String 'BANK-RECHECK|PAYOUT_HELD|needs your attention'
```

```powershell
# 7. Duplicate-webhook safety: replay one fund_account.validation.completed body
# twice; the second must be ACK_DUP / idempotent and must not double-write.
```

Pass criteria: no 5xx from health or the report endpoint, `validation_attempt_count`
increments by exactly 1 per attempt, attempts stop at 3 with
`manual_attention_required = true` and a provider notification, a held settlement
gains one `PAYOUT_HELD_BANK_UNVERIFIED` audit entry and one
`payout_hold_notified_at`, and the admin panel shows the same numbers as the
SQL above.

## 6. Rollback

* Code: redeploy the previous provider-service image; the new columns are
  additive and unread by the old build, so no schema rollback is needed.
* Turn the recheck job off without a redeploy:
  `BANK_VERIFICATION_RECHECK_DISABLED=true`.
* Schema (only if you must):
  ```sql
  ALTER TABLE provider.provider_bank_details
    DROP COLUMN IF EXISTS validation_attempt_count, DROP COLUMN IF EXISTS last_validation_attempt_at,
    DROP COLUMN IF EXISTS manual_attention_required, DROP COLUMN IF EXISTS manual_attention_reason;
  ALTER TABLE provider.provider_settlements DROP COLUMN IF EXISTS payout_hold_notified_at;
  ```
  The ledger row for 082 stays (it records that the file ran); the DROPs above
  are the un-approved part and need the same sign-off as any ledger change.
* Old audit-trail entries appended before this change stay in `audit_trail`;
  nothing here removes them.

## 7. Known gaps at time of writing (do not silently "fix" during deploy)

* Dev ledger has no 082 row (hand-applied). Staging/prod get it from the runner.
* `masking.call_sessions.booking_id` FK is absent on dev, present on
  rehearsal/g4a_fresh → dev is not a faithful rehearsal target for masking
  cascades until the 083-style patch lands.
* `scripts/_apply050_and_check.js` writes a non-hash sentinel into the ledger;
  treat any ledger row whose `checksum` is not 64 hex chars as suspect
  (`SELECT filename, checksum FROM migration.schema_migrations WHERE checksum !~ '^[0-9a-f]{64}$';`).
* `docker-compose.yml` embeds dev-grade default secrets (`JWT_SECRET`,
  `INTERNAL_SERVICE_KEY`, `ENCRYPTION_KEY`, Razorpay test keys, a Google Maps
  key). Expected for local use; fatal if inherited by prod.
* Unverified for prod: actual `max_connections`, whether RazorpayX is enabled on
  the live account, webhook registration state, and real held-settlement volume.
