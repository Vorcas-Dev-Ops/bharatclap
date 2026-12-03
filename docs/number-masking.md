# Number Masking (Exotel) Architecture & Implementation

## 1. Overview
The Number Masking module enables customers and service providers (partners) to communicate during an active booking window without exposing real phone numbers.

### Key Decisions
- **Telephony Provider:** Exotel (India-native, +91 virtual number support, GST compliance, rupee billing).
- **Vendor Adapter Pattern:** All vendor interactions are abstracted behind the `TelephonyProvider` interface. Switching between `mock` and `exotel` is controlled strictly by the `TELEPHONY_PROVIDER` environment variable.
- **Dual Mode Support on One Schema:**
  1. **Click-to-call (Primary):** Tapping "Call" in the mobile app triggers the backend to request Exotel (`Calls/connect`) to bridge both parties. Both parties see the virtual ExoPhone as the caller ID.
  2. **Dial-in (Fallback):** Inbound calls to the virtual number hit our webhook; the backend resolves the destination via Redis route cache (<10ms) with PostgreSQL fallback, and replies with routing instructions.
- **Lifecycle:** `pending` → `active` → `grace` (up to 48 hours post-completion) → `closed` (or `cancelled`).
- **Privacy & Defense-in-depth:** Real numbers are never returned to mobile apps, never logged in plaintext (masked as `+91••••••••••`), never included in push notification payloads, and vendor webhook bodies are stored with phone fields stripped. Webhook authentication fails **closed**: in production/staging, a missing `TELEPHONY_WEBHOOK_SECRET` rejects webhooks (503) instead of accepting unsigned traffic, and tokens are compared with `crypto.timingSafeEqual` via the `x-webhook-secret` header.

---

## 2. Architecture & Data Model

### PostgreSQL Tables (`masking` schema - Migration `045_number_masking.sql`)
1. **`masking.virtual_numbers`**: Pool of ExoPhones rented from Exotel. Includes a `released_at` cooling stamp (Migration `046_masking_number_cooling.sql`) so a number released from a closed/cancelled session is isolated for `MASKING_NUMBER_COOLING_MINUTES` before it can be re-allocated — a past number can never bridge unrelated future users.
2. **`masking.call_sessions`**: The core session state table linking `booking_id`, `customer_phone`, and `provider_phone` with validity timestamps and partial unique indexes preventing caller clashes.
3. **`masking.call_logs`**: Call Detail Records (CDR) upserted idempotently using `vendor_call_id`.

---

## 3. Environment Variables

| Variable | Default / Example | Purpose |
|---|---|---|
| `TELEPHONY_PROVIDER` | `mock` / `exotel` | Telephony driver selection (`mock` refuses to load in production/staging) |
| `EXOTEL_ACCOUNT_SID` | `<your-sid>` | Exotel Account SID |
| `EXOTEL_API_KEY` | `<your-key>` | Exotel API Key |
| `EXOTEL_API_TOKEN` | `<your-token>` | Exotel API Token |
| `EXOTEL_SUBDOMAIN` | `api.exotel.com` | Exotel API cluster subdomain |
| `EXOTEL_DEFAULT_EXOPHONE` | `+918047359999` | Virtual caller ID displayed to both parties |
| `TELEPHONY_WEBHOOK_SECRET` | `<secret>` | Fail-closed webhook secret (header `x-webhook-secret`; required in production) |
| `WEBHOOK_BASE_URL` | `https://api.bharatclap.in` | Absolute public base for vendor status callbacks (required with `exotel`) |
| `MASKING_GRACE_HOURS` | `48` | Window after job completion allowing follow-up calls |
| `MASKING_C2C_LIMIT_PER_HOUR`| `6` | Max click-to-call attempts per session per user/hr |
| `MASKING_DIAL_TIMEOUT_SEC` | `30` | Ringing timeout for dial-in routing |
| `MASKING_LOG_RETENTION_DAYS` | `180` | Call-log purge age (scheduler) |
| `MASKING_RAW_PAYLOAD_RETENTION_DAYS` | `30` | raw_payload strip age (scheduler) |
| `MASKING_NUMBER_COOLING_MINUTES` | `30` | Isolation window after a number is released before it can be re-allocated |

---

## 4. Endpoints

### Mobile App
- `GET /api/masking/bookings/:id/masking`
  *Headers:* `Authorization: Bearer <token>`
  *Returns:* `{ available: boolean, sessionId: string, status: string, virtualNumber: string, validUntil: string }` (never returns partner's real number). Party check is derived from `booking.bookings.user_id/provider_id`; unavailable responses are identical for every denial reason.
- `POST /api/masking/bookings/:id/call`
  *Headers:* `Authorization: Bearer <token>`
  *Initiates:* Click-to-call bridge. Rate limited (6/hr, refunded to the caller when the vendor call fails).

### Session Lifecycle (in-process, no HTTP surface)
Sessions are opened and cancelled by booking-service lifecycle hooks
(`src/utils/maskingLifecycleHooks.ts`) — provider assignment opens a session
(idempotent), unassign/cancel/reject/expiry cancels it, and the scheduler
reconciles any terminal booking whose session was missed. There is deliberately
no externally reachable session-mutating endpoint.

### Telephony Provider Webhooks (via gateway `/api` rate limiter)
- `POST /api/masking/webhooks/telephony/incoming`
  *Dial-in router:* Answers within milliseconds using Redis route cache (<10ms) with PostgreSQL fallback; route entries never outlive `valid_until` and blocked/expired state is enforced via a 30s session-guard key.
- `POST /api/masking/webhooks/telephony/call-status`
  *CDR callback:* Idempotent upsert into `masking.call_logs`, initiates async missed-call push notifications. Auth failures return 401, malformed payloads 400, storage failures 500 (vendor retries).

### Admin (`admin`/`super_admin`/`operations_admin`/`support_admin`)
- `GET /api/masking/admin/masking/sessions` (masked phone numbers)
- `GET /api/masking/admin/masking/calls?session_id=<uuid>` (raw_payload never included)
- `POST /api/masking/admin/masking/sessions/:id/block` (instant block; invalidates route/guard caches)
- `GET /api/masking/admin/masking/numbers` (virtual number pool)
- `POST /api/masking/admin/masking/numbers` `{ number, telephony_vendor?, vendor_ref? }`
- `POST /api/masking/admin/masking/numbers/:id/status` `{ status: active|retired|quarantined }`

---

## 5. Switching from Mock to Live Exotel
1. Set in `.env` (booking-service) — the service **refuses to start in
   production** if any of these are missing:
   ```env
   TELEPHONY_PROVIDER=exotel
   EXOTEL_ACCOUNT_SID=your_exotel_sid
   EXOTEL_API_KEY=your_api_key
   EXOTEL_API_TOKEN=your_api_token
   EXOTEL_SUBDOMAIN=api.exotel.com
   EXOTEL_DEFAULT_EXOPHONE=+91804735XXXX
   TELEPHONY_WEBHOOK_SECRET=your_configured_webhook_secret
   WEBHOOK_BASE_URL=https://api.bharatclap.in
   ```
2. In your Exotel dashboard, configure your ExoPhone incoming applet URL to point to:
   `https://api.bharatclap.in/api/masking/webhooks/telephony/incoming`
   and send the `x-webhook-secret: <your_configured_webhook_secret>` header on it
   (never put the secret in the query string).
3. Seed the virtual number pool for dial-in via
   `POST /api/masking/admin/masking/numbers` (one entry per rented ExoPhone).
4. Restart `booking-service`.

