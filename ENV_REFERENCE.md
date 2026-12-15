# BharatClap — Environment Variables Reference

This document lists all environment variables used by BharatClap microservices and API Gateway.

> [!IMPORTANT]
> Never commit actual secret values to version control. Copy `.env.example` to `.env` in each service directory for local development.

---

## Global Common Variables (All Services)

| Variable | Description | Default (Dev) | Required in Prod |
|---|---|---|---|
| `NODE_ENV` | Environment stage (`development`, `production`, `test`) | `development` | Yes |
| `PORT` | HTTP Port for the service | Service specific | Yes |
| `SERVICE_NAME` | Identifier used in structured JSON logs | Service specific | Yes |
| `PG_URI` | PostgreSQL connection string (only datastore) | `postgresql://postgres:postgres@127.0.0.1:5432/bharatclap_migration_test` | Yes |
| `DATABASE_URL` | Alternative alias for `PG_URI`, read first by `createPgPool()` | `postgresql://postgres:postgres@127.0.0.1:5432/bharatclap_migration_test` | No |
| `REDIS_URL` | Redis connection URL | `redis://127.0.0.1:6379` | Yes |
| `JWT_SECRET` | Secret key for signing JWT access tokens | `dev_jwt_secret_key` | **Yes (32+ chars)** |
| `JWT_REFRESH_SECRET` | Secret key for signing JWT refresh tokens | `dev_jwt_refresh_secret` | **Yes (32+ chars)** |
| `INTERNAL_SERVICE_KEY` | HMAC/API Key for service-to-service internal calls | `default_internal_secret_key` | **Yes** |
| `ENCRYPTION_KEY` | 32-byte hex key for AES-256-GCM data encryption | (dev default hex) | **Yes (64 hex chars)** |
| `CORS_ORIGINS` | Comma-separated allowed CORS origins | `*` | **Yes** |
| `PG_POOL_MAX` | Max connections one service pool may hold | `8` | **Yes** (the sum must stay inside the server's `max_connections`) |
| `PG_STATEMENT_TIMEOUT_MS` | Server-side statement timeout; the database aborts the query itself | `15000` | **Yes** |
| `PG_QUERY_TIMEOUT_MS` | Client-side query timeout, a little longer than the server-side one | `20000` | **Yes** |
| `PG_SLOW_QUERY_MS` | Threshold from which a query is logged with its duration | `1000` | No |

---

## Database Schema Layout

The application keeps its data in **ten per-domain schemas** in a single
database, and the services always qualify their table names
(`SELECT * FROM auth.admins`). The schemas are created by the migrations:
`auth`, `catalog`, `booking`, `provider`, `payment`, `accounting`,
`notification`, `masking`, `logs` and `migration` (the ledger itself).

Postgres defaults `search_path` to `"$user", public`, so a SQL client that
browses "the tables of this database" sees only the leftover PostGIS objects
in `public` and reports an empty database. The database therefore carries a
database-level `search_path` that lists every application schema:

```sql
ALTER DATABASE bharatclap_migration_test
  SET search_path TO public, auth, catalog, booking, provider, payment,
                    accounting, notification, masking, logs, migration;
```

Apply it with `scripts/database_search_path.sql`. It is a database-level
setting, so it is deliberately **not** a numbered migration: it belongs to no
`migration.schema_migrations` ledger row, and it only reaches sessions that
are opened after it was applied (an open client has to reconnect).

---

## Database Pool Budget

PostgreSQL allows `max_connections` backends (100 by default) and every service
opens its own `pg` pool. The pool size is therefore a **share of the server
budget, not a per-service choice**:

| Setting | Value | Why |
|---|---|---|
| `max_connections` (server) | 100 | `docker-compose.yml` sets it explicitly on the `postgres` service |
| `PG_POOL_MAX` (per service) | 8 | 9 pool-owning services × 8 = 72, the rest is headroom for migrations and admin tooling |
| `PG_POOL_MAX` with the pooler | 4 | PgBouncer multiplexes the clients, so the per-service pool only needs a few connections |

Lower `PG_POOL_MAX` on a service that is idle most of the time and raise it on
one that is saturated — but keep the total under the server budget.

The server-side `statement_timeout` and the client-side `query_timeout` are
both enforced. A query that exceeds the server-side timeout is cancelled by
PostgreSQL, so the connection is released instead of being held for the rest
of a runaway statement.

---

## Optional Compose Profiles

Two profiles are opt-in; the default stack does not start them.

| Profile | Service | Command | Notes |
|---|---|---|---|
| `pgbouncer` | `pgbouncer` | `docker compose --profile pgbouncer up -d` | Connection pooler in front of Postgres. Set `PG_ROUTE_HOST=pgbouncer`, `PG_ROUTE_PORT=6432` and `PG_POOL_MAX=4` in the repo-root `.env` (that is the file Compose interpolates). Configuration: `pgbouncer/pgbouncer.ini`. |
| `loadbalancer` | `nginx` | `docker compose --profile loadbalancer up -d nginx` | Edge proxy in front of `api-gateway` (`LOAD_BALANCER_PORT`, default 8088). Configuration: `nginx/nginx.conf`. |

Two constraints are worth knowing before switching the pooler on:

- **PgBouncer runs in session pooling mode.** `provider-service` takes a
  *session* level advisory lock (`pg_try_advisory_lock`) on a dedicated pooled
  client. In transaction pooling mode the unlock would run on a different
  backend and the lock would leak, blocking the other replicas. Moving to
  transaction mode requires converting those session locks to
  `pg_advisory_xact_lock` first.
- **The per-session `statement_timeout` is dropped by the pooler.**
  `node-postgres` sends it in the startup packet and PgBouncer rejects startup
  parameters it does not know, so `pgbouncer.ini` lists it in
  `ignore_startup_parameters`. The server-side default (`statement_timeout`
  on the `postgres` service) is what bounds a query in that setup. The
  migration runner sets `statement_timeout = 0` for its own session so a long
  index build is never killed by it.

---

## Service-to-Service Circuit Breaker

Every inter-service HTTP client (`*/src/utils/internalApi.ts` and the
api-gateway BFF client) installs the breaker from
`shared/src/utils/circuitBreaker.ts`. It is keyed by target origin, so each
peer has its own breaker.

| Variable | Description | Default |
|---|---|---|
| `CIRCUIT_BREAKER_FAILURE_THRESHOLD` | Consecutive failures before the breaker opens | `5` |
| `CIRCUIT_BREAKER_OPEN_MS` | How long the breaker stays open before a probe is allowed | `15000` |
| `CIRCUIT_BREAKER_RETRY_BASE_MS` | Base delay of the retry backoff | `100` |
| `CIRCUIT_BREAKER_MAX_RETRIES` | Retries a read may get (writes are never retried) | `1` |

---

## Queue and HTTP Retry Backoff

| Variable | Where | Description | Default |
|---|---|---|---|
| `DISPATCH_RETRY_BASE_MS` | booking-service | Base delay of the BullMQ dispatch backoff | `2000` |
| `DISPATCH_RETRY_JITTER` | booking-service | Percentage of the window that is randomised (`0.5` = half) | `0.5` |
| `EMAIL_RETRY_BASE_MS` | notification-service | Base delay of the BullMQ email backoff | `2000` |
| `EMAIL_RETRY_JITTER` | notification-service | Percentage of the window that is randomised | `0.5` |

Without jitter every job that failed during an outage retries on the same
tick, so the whole herd hits the provider at the exact moment it recovers.

---

## Push Notifications (FCM HTTP v1)

Optional. When these are unset, alerts are only delivered through the in-app feed (polling) and every push is logged in **MOCK** mode instead of being reported as delivered.

| Variable | Where | Description | Required |
|---|---|---|---|
| `FIREBASE_SERVICE_ACCOUNT_JSON` | notification-service | Service-account JSON (raw or base64) used to mint OAuth tokens for the v1 API | No |
| `GOOGLE_APPLICATION_CREDENTIALS` | notification-service | Path to the same JSON file (alternative to the inline variable) | No |
| `FIREBASE_API_KEY` | customer / partner app `.env` | Firebase app API key | No |
| `FIREBASE_APP_ID` | customer / partner app `.env` | Firebase app id (`1:...:android:...`) | No |
| `FIREBASE_MESSAGING_SENDER_ID` | customer / partner app `.env` | Messaging sender id | No |
| `FIREBASE_PROJECT_ID` | customer / partner app `.env` | Project id; must match the topics `topic_customer` / `topic_provider` | No |
| `FIREBASE_STORAGE_BUCKET` | customer / partner app `.env` | Optional storage bucket | No |

`FCM_SERVER_KEY` is ignored: Google retired the legacy `/fcm/send` endpoint, so the service now talks to `https://fcm.googleapis.com/v1`.

---

## Service-Specific Port Mapping

| Service | Port | Base Proxy Route |
|---|---|---|
| **API Gateway** | `5000` | `/api/*` |
| **Auth Service** | `5001` | `/api/users`, `/api/address`, `/api/locations` |
| **Catalog Service** | `5002` | `/api/categories`, `/api/services`, `/api/coupons`, `/api/settings` |
| **Provider Service** | `5003` | `/api/providers`, `/api/payouts`, `/api/wallets` |
| **Booking Service** | `5004` | `/api/bookings`, `/api/cart`, `/api/admin/dashboard` |
| **Payment Service** | `5005` | `/api/payments` |
| **Notification Service** | `5006` | `/api/notifications`, `/api/reports` |
| **Refund Service** | `5007` | `/api/refunds` |
| **Admin Service** | `5008` | `/api/admin/*` |
| **Masking Service** | `5009` | `/api/masking` |

---

## Service Integrations

### Auth Service — Admin security
- `ADMIN_ENFORCE_2FA` — when `true` (default in `docker-compose.yml`), an admin without a confirmed TOTP secret is forced through enrollment at login and receives no session until the first 6-digit code is verified. Set to `false` only for a deliberate recovery window.
- `APP_NAME` — issuer label shown in the authenticator app (`BharatClap Admin` by default).
- Admin ownership handover (`/api/users/admin/handover/*`) requires a confirmed 2FA secret, a single-use 64-char code valid for 30 minutes, and writes to `auth.admin_handovers` (migration `055`).

### Auth Service & Notification Service (SMS / OTP)
- `MSG91_AUTHKEY` — MSG91 SMS gateway auth key
- `MSG91_TEMPLATE_ID` — OTP SMS template ID

### Payment Service & Refund Service (Razorpay Gateway)
- `RAZORPAY_KEY_ID` — Razorpay API key ID
- `RAZORPAY_KEY_SECRET` — Razorpay API key secret
- `RAZORPAY_WEBHOOK_SECRET` — Secret for verifying Razorpay webhooks

### Provider Service (RazorpayX payouts and bank-account verification)
- `RAZORPAY_PAYOUT_WEBHOOK_SECRET` — HMAC secret for `POST /api/providers/webhooks/razorpay-fund-account-validation` (falls back to `RAZORPAY_WEBHOOK_SECRET`). Must be the exact value entered on the RazorpayX dashboard; a `<...>` placeholder makes every real webhook fail its signature check, and the handler now answers 500 so nothing is silently ACKed as delivered.
- `RAZORPAYX_ACCOUNT_NUMBER` — the RazorpayX account a payout is deducted from: the **Current Account number**, not the beneficiary's bank account. RazorpayX issues a **different value for test mode and live mode**, so set `RAZORPAYX_ACCOUNT_NUMBER_TEST` for test mode. There is no fallback: when it is unset the payout path throws before the request leaves, so a transfer can never be made from a wrong account.
- `RAZORPAYX_PAYOUT_ACCOUNT_NUMBER` / `RAZORPAYX_VALIDATION_ACCOUNT_NUMBER` (and their `_TEST` variants) — optional per-purpose overrides that fall back to the two variables above. They exist because a fund-account validation may need a RazorpayX Lite customer identifier while a payout deducts from the Current Account.
- `RAZORPAY_PAYOUT_MODE` — payout mode: `NEFT`, `RTGS` or `IMPS` (default `NEFT`). RazorpayX modes are case-sensitive.
- `RAZORPAY_PAYOUT_PURPOSE` — payout purpose classification (default `payout`). New purposes can only be created in the RazorpayX dashboard, never through the API.
- `RAZORPAY_PAYOUT_QUEUE_IF_LOW_BALANCE` — `true` queues the payout when the account balance is too low instead of failing it (default `false`).
- `RAZORPAY_PAYOUT_NARRATION_BRAND` — brand text appended to the settlement narration (default `BharatClap`). RazorpayX accepts only `a-z`, `A-Z`, `0-9` and space in a narration, and the booking reference is placed first because banks truncate it to its first few characters.
- `RAZORPAY_CONTACT_TYPE` — RazorpayX contact classification (default `vendor`).
- `BANK_CHANGE_COOLDOWN_HOURS` — window (default 24) during which a second change to the same bank account is refused, measured from `provider.provider_bank_details.details_changed_at` (migration `080`).
- `BANK_VERIFICATION_RECHECK_DISABLED` — set `true` on every instance except the designated worker to stop the 15-minute stuck-verification job from running there. Even unset, replicas coordinate through a PostgreSQL advisory lock so only one instance does the work per tick.

**RazorpayX webhook events handled** by `POST /api/providers/webhooks/razorpay-payouts`:
`payout.processed`, `payout.updated` (re-dispatched on the entity status — this is where the UTR usually arrives), `payout.initiated`, `payout.queued`, `payout.pending` (Approval Workflow), `payout.rejected`, `payout.failed`, `payout.reversed`, `payout.downtime.started`, `payout.downtime.resolved`. A downtime event puts the batch processor into a deferral window so no payout is started while a bank is down.

### Booking Service — payment method policy and the on-site start gate
- `OTP_EXPIRY_MINUTES` / `OTP_MAX_ATTEMPTS` — Start/End OTP window (default 15) and attempt budget (default 5).
- `ALLOW_COD_NEW_BOOKINGS` — emergency rollback switch for the COD discontinuation. Unset (default) rejects `payment_method='cod'` at booking creation, holds COD recurring plans as `paused` (`reason='cod_disabled_plan_paused'`) and forces amendment deltas onto the online rail. Set `true` only to restore the previous behaviour; historical COD bookings stay readable either way.
- `REQUIRE_FACE_VERIFICATION_AT_START` — on-site start gate. When `true`, `verify-start-otp` additionally requires a fresh `booking.booking_face_verifications` row bound to the assigned provider (evidence is read server-side; a client-claimed `face_verified` is ignored). Default off until the capture endpoint ships, so the OTP hardening and the biometric rollout can be deployed independently.
- `FACE_VERIFICATION_TTL_SECONDS` — freshness window for that evidence (default 900s, matching the OTP window).

---

## Deployment Secret Injection
When deploying via **Docker Compose** or **Kubernetes**:
1. Inject environment variables via deployment environment or Docker secrets.
2. Ensure `ENCRYPTION_KEY`, `JWT_SECRET`, `JWT_REFRESH_SECRET`, `INTERNAL_SERVICE_KEY`, and `RAZORPAY_KEY_SECRET` are stored securely.
