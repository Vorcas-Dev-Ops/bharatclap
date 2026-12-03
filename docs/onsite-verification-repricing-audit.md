# Phase 0 Read-Only Audit — On-Site Verification & Dynamic Repricing

Status: **audit only**. No source, config, migration, database data, checksum or test was modified.
Companion spec: `On-Site Verification & Dynamic Repricing` (plan `Onsite_Verification_Repricing_b745e482.md`).
Evidence was read directly from the repo on 2026-11-22; every claim below cites the file (and lines where useful).

---

## 1. Amendment model: constraints, types, transitions, signed deltas

**Schema** — `migrations/060_booking_amendments.sql`:

| Object | Exact definition | Re-runnability note |
|---|---|---|
| `booking_amendments.kind` | inline `CHECK (kind IN ('extend_time','additional_work'))` — **unnamed** (auto-named `booking_amendments_kind_check` by Postgres) | 065 must DROP + re-ADD by the auto name (project convention; `ADD CONSTRAINT` has no IF NOT EXISTS) |
| `booking_amendments.status` | inline CHECK: `requested, quoted, customer_approved, customer_declined, provider_rejected, expired, applied` | scope_change reuses this enum unchanged |
| `delta_amount` | `NUMERIC(12,2)` — **no sign CHECK**, negatives already permitted at DB level | no relaxation needed |
| `amendments_extra_minutes_positive` | named CHECK `extra_minutes IS NULL OR > 0` | leave untouched |
| `amendments_quantity_positive` | named CHECK `quantity IS NULL OR >= 1` | leave untouched |
| `amendments_extend_has_minutes` / `amendments_addwork_has_subservice` | named per-kind NOT-NULL guards | scope_change needs its own analogous CHECK (`proposed_snapshot IS NOT NULL`) |
| `booking_amendments.version` | `INT NOT NULL DEFAULT 0` — optimistic compare-and-swap | application serialization precedent exists |
| `booking_amendment_payments.method` | `VARCHAR(20) NOT NULL DEFAULT 'cod' CHECK (method IN ('cod','upi','prepaid'))` | **no `'online'` value exists** — see Conflict C1 |
| `booking_amendment_payments.amount` | `NUMERIC(12,2) NOT NULL` — **no sign CHECK** | negative-delta payment rows are prevented by service code only (none exists yet) |
| `booking_amendment_payments.status` | `pending, link_created, collected, waived, failed` — **separate from the amendment lifecycle** | matches the design check "keep payment status separate" |
| Unique indexes | `uq_amendment_payment_amendment` (1 payment per amendment), `uq_amendment_payment_webhook` (partial, webhook replay guard), `uq_amendment_idempotency` (partial on `idempotency_key`) | no "one pending scope_change per booking" index exists yet |
| `booking_amendment_events` | append-only; immutability trigger attached in `061` (`trg_immutable_booking_amendment_events`) | audit precedent for `booking_face_verifications` |

**State machine + concurrency (code)** — `booking-service/src/controllers/booking/amendmentController.ts`:
- Transitions are CAS via `BookingAmendmentRepository.transition({expectedVersion, fromStatuses, toStatus})`; every mutation appends to `booking_amendment_events`.
- `approveExtend` (L309-358) runs approval+application in **one transaction**: `findByIdForUpdate` on the amendment, `lockProviderAdvisory` on the provider, schedule-overlap re-check `FOR UPDATE`, booking non-terminal + `version` re-check, then money write. This is the exact locking skeleton a `scope_change` apply should reuse.
- **Important:** extend moves the amendment to `applied` *before* the delta is paid — the delta lives `pending → link_created → collected` on its own row. So "applied" today means "scope accepted", not "money captured".
- Delta rails use **Razorpay Payment Links** (`createAmendmentCollectionLink` → `POST /payments/create-collection-link` with `notes.amendment_ref`), not UPI QR.
- `internalAmendmentPaymentConfirmed` (L780-814) is webhook-idempotent: `UPDATE … WHERE status <> 'collected'` + unique `webhook_idempotency_key`; 23505 → reported as idempotent success.
- Quote validity: `AMENDMENT_QUOTE_VALIDITY_MINUTES` (default 60); expired quotes → `expired` transition on touch.
- `additional_work` approval creates the child booking via `createBookingSet({ payment_method: 'cod', programmatic: true, idempotencyKey: 'addwork:'+amendmentId })` (L629) — **a hard-coded COD entry point**.

## 2. Booking-creation entry points and COD assignment

`INSERT INTO booking.bookings` exists in exactly **two** places:

1. `booking-service/src/services/bookingCreationService.ts` L707 — the shared creation core. `payment_method` is written as **`payment_method || 'cod'`** (L730, and again for payment linkage L827): an omitted or unknown method silently becomes COD. Online method requires a `payment_id` verified via `verifyPaymentInternal` (L636-640, 402 on missing ref).
2. `booking-service/src/repositories/bookingRepository.ts` L582 (`BookingRepository.create`) — **zero callers found** in `booking-service/src` (grep for `.create(` on the repository returned nothing). It does not write `payment_method` at all (DB default/NULL). Dead/legacy path; must stay dead or be covered by the COD block.

Callers of `createBookingSet` (all three are COD-relevant):
- `controllers/booking/createController.ts` — customer checkout `POST /api/bookings` (`protect, validate(createBookingSchema)`); passes `req.body.payment_method` through unvalidated: `createBookingSchema` types it `z.string().optional()` (`middleware/validate.ts` L32) — **no enum**.
- `services/recurringBookingWorker.ts` L362-372 — passes `payment_method: 'cod'` **hard-coded** (see §3).
- `controllers/booking/amendmentController.ts` L625-636 — additional-work child, `payment_method: 'cod'` **hard-coded**.

**No admin-created-booking endpoint exists** in booking-service routes (only customer `POST /`). The spec's "Admin-created booking COD — Blocked" row has no code surface today; the requirement is vacuous unless admin booking creation is added later.

Schema: `bookings.payment_method VARCHAR(20)` has **no CHECK** (`migrations/003_booking.sql` L49) → the COD block must be service-layer, matching the plan.

Client surfaces offering COD (must be removed/hidden):
- Web: `frontend/components/user/checkout/CheckoutPage.tsx` L755 "Pay After Service (COD)"; `frontend/components/user/bookings/BookingCustomerAmendments.tsx` L497 COD radio; `frontend/app/help/page.tsx` FAQ mentions COD (L21, L39); `RecurringPlans.tsx` types `cod | online`.
- Customer Flutter app: `customerapp/lib/screens/cart/payment_selection_screen.dart` (`enum PaymentMethod { razorpay, cod }`, L193 creates booking with `'cod'`); `booking_amendment_sheet.dart` L64 defaults `_paymentMethod = 'cod'`; `api_service.dart` L1506 `paymentMethod = 'cod'` **default parameter**.
- Provider app reads COD display only (`serviceapp/.../job_details_screen.dart` etc.) — must keep working for historical jobs.

## 3. Recurring COD plans and worker behavior

- `migrations/059_recurring_plans.sql` L38: `payment_method VARCHAR(20) NOT NULL DEFAULT 'cod' CHECK (payment_method IN ('cod','online'))` — **existing plans default COD**, and the create validator accepts `cod` (`validate.ts` L66).
- `booking-service/src/services/recurringBookingWorker.ts`:
  - `online` plans are **never charged headlessly**: run is `SKIPPED reason='online_prepay_requires_customer_payment'` + customer notified to pay via checkout (L324-330).
  - Everything else creates the occurrence with `payment_method: 'cod'` (L366).
- Consequence: disabling COD at creation **silently breaks all recurring bookings** unless a plan policy is chosen. The worker already has the skip+notify machinery for the online path, so "pause + require online re-authorization per occurrence" is nearly free; "auto-convert to online" is not implementable headlessly (no saved-payment charge exists).
- Live data count of `cod` plans: **queried 2026-11-23 (read-only) — 0 rows in `booking.recurring_plans` entirely** on `bharatclap_migration_test`, so the dev blast radius of D1 is zero today; the policy decision still matters for prod data.

## 4. Payment/refund idempotency and `reconcileAmendmentDeltas`

- Idempotency infra: `migrations/021_payment_idempotency_and_orders.sql`, `022_webhook_idempotency_and_order_cleanup.sql` (webhook event-id log), `028_refund_event_outbox.sql`.
- `payment.payments.payment_status` CHECK enum is exactly `'Created','Attempted','Authorized','Captured','Failed','Refunded','Partially_Refunded'` (`005_payment.sql`) — "Captured" remains the online truth.
- Refund idempotency: `RefundRepository.findByIdempotency(booking_id, key)`; evaluation key = `x-idempotency-key` header or `${booking_id}:${reason}`; delta refunds key = `${bookingId}:AMENDMENT_DELTA:${amendment_id}` (`refund-service/src/controllers/refundEvaluationController.ts` L48-53, L114-127). Duplicate → `already_exists`, no second refund.
- `reconcileAmendmentDeltas` (L31-93) runs **only inside refund evaluation** (booking cancellation/timeout), never at amendment-apply time. It refunds `collected` deltas against **each delta's own Razorpay transaction** (original capture untouched); cash/`cod` deltas with no transaction are parked `PENDING_GATEWAY` for manual reconciliation; unpaid deltas are `waived`.
- **Negative-delta refunds do not exist anywhere** in booking-service (grep `delta < 0|decrease` → 0 hits). Scenario B (price decrease → refund to original payment method at apply time) is **entirely net-new**, including the `refund_pending/completed/failed` tracking on the amendment.
- `booking_amendment_payments.amount` has no sign CHECK → "negative deltas must never create payment rows" is enforceable only in service code (or add a named CHECK in 065 — see §12).

## 5. Provider KYC selfie storage, access and admin exposure

- Storage: `provider.providers.verification_docs` JSONB with keys `selfie_url, id_proof_url, aadhaar_front_url, aadhaar_back_url` (`provider-service/src/controllers/provider/profileController.ts` L318). Base64 data URIs are uploaded via `saveFileToCloud(value, 'verification-docs')` → **public Cloudinary `secure_url`** stored in the row (L323-325).
- There is **no private/opaque reference mechanism today** — the spec's `snapshot_ref` (opaque private storage reference) has no existing implementation to reuse; a private bucket/signed-access path is net-new and belongs to provider-service (ownership split already agreed).
- Admin exposure: `verification_docs` flows through provider repository row mapping (`provider-service/src/repositories/providerRepository.ts` L86). Every admin provider-detail/KYC-review endpoint response shape must be checked field-by-field in Phase 2 before face records go live; treat as an open security task, not a verified property.
- Bank-account precedent for protection: `036_provider_bank_account_encrypted.sql` (encrypted column) — the same pattern (encrypt at rest, separate read permission) is the model for biometric handling.

## 6. Migration 047 dispatch enforcement vs historical COD jobs

- `migrations/047_cod_dispatch_enforcement.sql` is **bookkeeping-only**: adds `provider.providers.cod_blocked_until`, `cod_block_reason`, a partial index, and `provider_settlements.cod_offset_amount`. It contains no logic blocking booking completion.
- Enforcement lives in `provider-service/src/utils/codEnforcement.ts`: `evaluateProviderCodState` (row `FOR UPDATE`; suspends only when currently `active`; never clobbers admin blocks; reinstates when dues cleared) + a cron scanning providers with `cod_pending` settlements (`payment_type IN ('cod','provider_upi')`).
- Dispatch-side consumption: provider-service `adminAssignmentController.ts` L82-84 rejects candidates with `is_dispatch_blocked_by_cod && cod_block_reason='cod_overdue'`; booking-service admin assign surfaces the same as a soft-eligibility reason.
- **Conclusion:** disabling COD for *new bookings* cannot break historical COD jobs — enforcement is driven by existing `provider_settlements` rows, which persist until reconciled. Providers with legacy COD dues will keep being warned/blocked until they remit, which is the desired behavior. No code in the completion path (`otpController.verifyEndOtp`) reads 047 columns.

## 7. Razorpay QR generation, webhook verification, Captured processing

`payment-service/src/controllers/razorpayQrController.ts` + routes (`routes/paymentRoutes.ts` L44-47):
- **Create** (`POST /razorpay-qr/create`, `protect`): server-authoritative — fetches booking via internal batch API, verifies customer ownership, reads `payable_amount` itself, converts to integer paise via `Money`, creates a `single_use fixed_amount` UPI QR with 16-min TTL. Reuse/expiry rule: an active QR with the **same amount** is reused; a **changed amount expires the old QR** ("Invalidated due to booking payable amount modification") — this already implements "an old QR cannot authorize a different amount" for the booking-level flow.
- **Webhook** (`POST /razorpay-qr/webhook`, no JWT — signature-authenticated): HMAC-SHA256 over the **raw body** with constant-time compare; missing secret → 500, missing sig/rawBody → 400; event-id idempotency via `PaymentRepository.upsertWebhookLog` (duplicate → 200 no-op); handles `qr_code.credited | payment.captured | payment_link.paid`; **amount-integrity check** credited-paise vs stored `amount_paise`, mismatch → `MISMATCH` status + 400 (never applied); success → QR `PAID` + `payment.payments` upsert with `payment_status='Captured'`.
- Booking sync: `POST /api/bookings/internal/update-payment-status` with `payment_method: 'PROVIDER_UPI'` → `lifecycleController.updatePaymentStatusInternal` (L573-630) allow-list maps it to canonical `provider_upi` and `COALESCE`s it onto `bookings.payment_method` (unknown methods are rejected 400 — fail-closed, good). ⚠️ See Conflict C7.
- **Gap for this feature:** the QR flow is booking-scoped and reads `payable_amount`; it has **no amendment/delta awareness**. Delta increases per spec ("separate QR for the difference") need either (a) extending `razorpayQrController` with an `amendment_ref` + server-read delta amount, or (b) keeping the existing payment-link rail. The webhook→booking callback for links already carries `amendment_ref` end-to-end and fails closed to a DLQ (`paymentController.ts` L796-812).

## 8. OTP lifecycle and transaction/locking behavior

`booking-service/src/controllers/booking/otpController.ts`:
- 6-digit OTP (`crypto.randomInt`), **SHA-256 hashed at rest**, `timingSafeEqual` compare, `OTP_EXPIRY_MINUTES=15`, `OTP_MAX_ATTEMPTS=5`, statuses `waiting_start_otp → in_progress → waiting_end_otp → completed/service_completed`.
- ⚠️ **The verify flow is not atomic**: `verifyStartOtp` reads the booking (`findById`, no lock), checks status/attempts/expiry, then `UPDATE … WHERE id = $2` with **no status/version guard** (L235-247). Two concurrent correct-OTP requests both succeed (idempotent outcome today, but there is no lock to build the face-gate on). The planned "OTP + face + transition in one row-locked transaction" is a **net-new fix**, not a small extension — flag as prerequisite work.
- ⚠️ **Legacy `POST /:id/verify` (`verifyBookingOtp`, L547-597)**: verifies only the **start OTP**, has **no provider-authorization check** (no `checkProviderAuth` call) and no status precondition, hard-codes 15% commission, and jumps straight to `completed`. This is a live gate-bypass path that undermines both the OTP gate and the future face gate. Disposition required (Conflict C8).
- `checkProviderAuth` (L69-93) passes on `role==='admin'|'super_admin'` without `admin_role` — weaker than the canonical booking-service `checkPermission`; acceptable for provider endpoints but noted.
- `verifyEndOtp` correctly resolves membership commission and nets already-collected online deltas out of the settlement amount (`sumCollectedOnlineDeltas`, L494-496) — the cumulative-delta money math the spec relies on already exists here.

## 9. Provider assignment and subservice eligibility

- Authoritative check: `POST /api/providers/internal/assign-eligibility` (provider-service `adminAssignmentController.checkAssignEligibility`, `internalAuth`) evaluating service/area match (`provider_services`), distance, time-slot overlap, COD-overdue.
- Booking-service consumes it fail-closed via `internalApi.checkAssignEligibility` (null → 503) in `adminAssignmentController` (L115-140); soft failures are overridable only with permission **`bookings.assign_override`** + mandatory reason; hard lifecycle checks (deleted/suspended/unapproved) always run inside the transaction.
- For `scope_change`: the swap re-eligibility check ("propose AND apply") has a ready-made internal API to call — no new mechanism needed, just invocation at both points, and an explicit re-dispatch path when the assigned provider fails.

## 10. Notification and audit-event infrastructure

- Notifications: `sendNotification / sendProviderNotification / sendAdminNotification / enqueueSmsNotification` (booking-service `utils/internalApi.ts` → notification-service), plus `emitSocketEvent` for realtime. Amendment controller already fires all scope-change-adjacent events — reusable as-is.
- Audit: `logBookingActivity` → `booking.booking_activities`; `booking_amendment_events` (append-only trigger via 061); `PaymentCollectionAuditRepository`; `auth.admin_activity_logs` (immutable via 009). The 009-style `prevent_modification()` trigger is the exact pattern for `booking_face_verifications`.
- Admin authorization: canonical `shared/src/auth/adminPermissions.ts` `ADMIN_ROLES`/`PERMISSION_MATRIX` with ceiling-AND-grant; `bookings:face_override` must be added there (single source), and per project invariant an **empty grant list means the matrix alone** — new permission must be added to the matrix rows deliberately.

## 11. Existing tests and actual baselines (measured 2026-11-22, read-only runs)

| Service | Suites | Tests | Result |
|---|---|---|---|
| booking-service | 16 | **241** | 241 passed (confirms stated baseline) |
| payment-service | 4 | **25** | 25 passed (memory said 22 — baseline has drifted upward; use 25) |
| refund-service | — | — | **no jest harness installed** (`node_modules/jest` absent, no tests dir) |
| provider-service | — | — | **no jest harness installed** |

- Amendment/OTP/QR logic in refund- and provider-service is currently untested in-repo. New tests for those behaviors must either be added to booking/payment suites (cross-service middleware imports are an established pattern — `authorizationMatrix.test.ts` imports sibling services) or a harness must be created (a new file, not a modification — allowed in Phase 1+).
- No existing test encodes negative-delta or face-verification behavior (neither feature exists), so the 12 mandatory new tests are purely additive; baseline must not regress.

## 12. Conflicts between specification and current implementation

| # | Spec assumption | Reality | Required adjustment |
|---|---|---|---|
| C1 | 065 flips `booking_amendment_payments.method` DEFAULT `'cod'`→`'online'`, "keep cod in CHECK" | CHECK enum is `('cod','upi','prepaid')` — **`'online'` is not a valid value**; today's delta rail uses `'upi'` for online bookings | 065 must DROP+re-ADD the method CHECK to include a value for online deltas (recommend reusing existing `'upi'` semantics or adding `'online'` deliberately) and set DEFAULT accordingly |
| C2 | "generate QR via Razorpay QR for the difference" | QR flow is booking-scoped, reads `payable_amount`, has no amendment awareness; delta payments today use **payment links** with `amendment_ref` | Either extend `razorpayQrController` (amendment_ref + server-read delta amount + amount-pinning already proven pattern) or keep links. Decision D2 |
| C3 | Amendment becomes `applied` only after Captured | `extend` today marks `applied` before delta capture; payment state lives separately (permitted by the design check) | Keep lifecycle separate; gate **work execution** on delta payment status (`pending/link_created/collected`) instead of inventing a new amendment status — or add explicit `payment_pending` only if UI needs it |
| C4 | Negative delta → refund at apply time | No negative-delta code exists anywhere; `reconcileAmendmentDeltas` runs only on cancellation | Net-new apply-time refund path in refund-service (or booking→refund internal call) with `${bookingId}:SCOPE_REFUND:${amendment_id}` idempotency |
| C5 | 065 "widen kind CHECK" | Inline CHECK is **unnamed** (auto-named `booking_amendments_kind_check`) | Phase 0 (this doc) records intent; executor must confirm the live name from `pg_constraint` before DROP (drop+add named pattern per project convention) |
| C6 | "Admin-created booking COD — Blocked" | No admin booking-creation endpoint exists | Requirement is a no-op today; add a guard note so future admin-create reuses `createBookingSet` (which will carry the block) |
| C7 | QR-paid delta is a normal online payment | QR webhook stamps `bookings.payment_method='provider_upi'` via `update-payment-status` | Verify settlement (`settlementOutboxPoller`) and the Booking Payments report treat `provider_upi` stamped bookings correctly; do not let a customer QR payment flip a COD-legacy classification. Audit item for Phase 5 |
| C8 | Start gate = OTP AND face, atomic | `verifyStartOtp` has no lock/guard; legacy `verifyBookingOtp` bypasses provider auth and status preconditions | Prerequisite hardening in Phase 2: single transaction with `SELECT … FOR UPDATE` + `WHERE status='waiting_start_otp'` guard; retire/guard `POST /:id/verify` (Decision D3) |
| C9 | Recurring COD plans "pause or convert" | Worker cannot charge online headlessly (skips + notifies already) | "Convert to online" can only mean per-occurrence customer checkout; recommend **pause + notify + convert-at-checkout**, reusing the existing online-skip path |
| C10 | `snapshot_ref` is opaque private storage | KYC docs are public Cloudinary URLs | Net-new private storage path in provider-service; do not reuse `verification-docs` folder for biometrics |

## 13. Required migration 065 changes (corrected against reality)

> **Live-DB verification (2026-11-23, read-only `pg_constraint`/counts against `bharatclap_migration_test`):**
> `booking_amendments_kind_check` = CHECK (kind IN 'extend_time','additional_work') ✓, `booking_amendments_status_check` = the 7-value enum ✓, `booking_amendment_payments_method_check` = ('cod','upi','prepaid') ✓ (no 'online'), named CHECKs `amendments_extra_minutes_positive`/`amendments_quantity_positive`/`amendments_extend_has_minutes`/`amendments_addwork_has_subservice` all present with the quoted definitions ✓.
> Counts: `booking_amendments` = 0 rows, `booking_amendment_payments` non-positive amounts = 0 (so an `amount > 0` CHECK would apply cleanly), `recurring_plans` = 0 rows.
> Ledger: latest recorded filename `064_catalog_pricing_model.sql` → **065 is free**; note the dev ledger holds only 12 rows against 72 files on disk (dev ledger not fully reconciled — apply 065 individually, never via a global runner here).

1. `booking_amendments`: DROP+re-ADD auto-named `booking_amendments_kind_check` to include `'scope_change'`; ADD named `amendments_scope_change_has_snapshot CHECK (kind <> 'scope_change' OR proposed_snapshot IS NOT NULL)`.
2. `booking_amendments`: ADD unique partial index `uq_one_pending_scope_change ON (booking_id) WHERE kind='scope_change' AND status IN ('requested','quoted')`.
3. `booking_amendment_payments`: DROP+re-ADD `booking_amendment_payments_method_check` (live name confirmed above) to add the online delta value (C1) and DEFAULT `'cod'`→online-equivalent; keep `'cod'` allowed for history. ADD `CHECK (amount > 0)` — confirmed safe: zero non-positive rows exist (and zero rows at all).
4. New `booking.booking_face_verifications` (append-only; `snapshot_ref`/`liveness_evidence_ref` opaque; `verifier ('mock','vendor','manual')`; consent, retention-purge columns) + `prevent_modification()` trigger (009/061 pattern) + FKs via guarded DO blocks (061 pattern).
5. `bookings`: nullable `start_verified_at`, `start_face_passed_at` (bookkeeping only).
6. No CHECK on `bookings.payment_method` (COD block stays service-layer; existing rows would violate).
7. Idempotency: BEGIN/COMMIT, `IF NOT EXISTS` everywhere, drop+add named constraints (project pitfall rule), no data edits → safe to re-run.

## 14. Missing authorization / security controls (to add, not yet present)

- `bookings:face_override` permission in the canonical `shared/src/auth/adminPermissions.ts` matrix (ceiling AND grant; empty-grant-means-matrix invariant must hold).
- Server-side write path for face results: only `internalAuth` provider-service → booking-service; no client route that can set `status='passed'`/`match_score`/`verifier`.
- Production guard rejecting `verifier='mock'` (env `FACE_VERIFICATION_MODE` + `NODE_ENV=production` fail-closed).
- Admin provider-detail responses must stop including `verification_docs` URLs (or move behind a specific permission) before biometric flows ship.
- COD block must live inside `createBookingSet` itself (covers all three current callers + any future one), not per-controller, and the `payment_method || 'cod'` default must be inverted to fail closed.
- `verifyBookingOtp` legacy route disposition (D3).

## 15. Exact files/functions Phase 1+ would touch

- booking-service: `services/bookingCreationService.ts` (COD fail-closed default + block), `controllers/booking/createController.ts`, `services/recurringBookingWorker.ts` (plan policy), `controllers/booking/amendmentController.ts` (+ `repositories/bookingAmendmentRepository.ts`) for `scope_change`, `controllers/booking/otpController.ts` (`verifyStartOtp` atomicity, face gate; `verifyBookingOtp` disposition), `controllers/booking/lifecycleController.ts` (`updatePaymentStatusInternal` — C7 review), `utils/internalApi.ts` (eligibility + face-result internal calls), `middleware/validate.ts` (`payment_method` enum), `routes/bookingRoutes.ts`.
- shared: `src/auth/adminPermissions.ts` (new permission) + dist rebuild.
- provider-service: new `FaceVerifier` module + internal verification-result endpoint; KYC selfie access; `verification_docs` exposure trim.
- payment-service: `razorpayQrController.ts` (amendment-aware QR, if D2=QR) or none (if D2=links); webhook already sufficient.
- refund-service: `refundEvaluationController.ts` sibling — new apply-time scope-refund path.
- migrations: `065_onsite_verification_and_scope_change.sql`.
- frontend: `CheckoutPage.tsx`, `BookingCustomerAmendments.tsx`, `RecurringPlans.tsx`, `help/page.tsx` FAQ, admin booking detail (face/scope-change timeline).
- Flutter: `customerapp` `payment_selection_screen.dart`, `booking_amendment_sheet.dart`, `api_service.dart` default param; `serviceapp` start-flow (OTP → face capture → scope review).
- tests: booking-service (baseline 241), payment-service (baseline 25); new suites for scope math, face binding, COD block, webhook/refund idempotency.

## 16. Dependencies and implementation risks

- **R1 (high):** OTP verify non-atomicity + legacy verify route → face gate can be bypassed unless C8 hardening lands in the same phase as the gate.
- **R2 (high):** Recurring COD worker hard-codes COD → COD block without a plan policy silently stops all recurring bookings.
- **R3 (medium):** No negative-delta/refund-at-apply machinery exists; refund-service has no test harness — new money path with the weakest current coverage.
- **R4 (medium):** QR machinery is booking-amount-scoped; amendment-aware QR is real work with amount-pinning requirements (pattern exists, reuse it).
- **R5 (medium):** Biometric storage today = public Cloudinary URLs; compliance claims in the spec (encryption, opaque refs) have no substrate yet.
- **R6 (low):** `provider_upi` stamping on QR-paid bookings may skew settlement/report classification (C7) — verify before launch.
- Cross-service tests hang without `--forceExit --runInBand` (known harness behavior); budget CI time accordingly.

## 17. Unresolved decisions (need owner sign-off)

- **D1** Recurring COD plans: pause + per-occurrence online re-authorization at checkout (recommended, matches existing worker skip path) vs auto-conversion.
- **D2** Delta-increase rail: extend Razorpay QR with amendment awareness (matches spec wording "scan QR") vs keep the proven payment-link `amendment_ref` rail (matches current code).
- **D3** Legacy `POST /:id/verify` (`verifyBookingOtp`): retire, or keep for COD-history jobs with a hard non-COD block?
- **D4** Face freshness window & reassignment semantics: proposed — verification bound to `(booking_id, provider_id)`, valid 15 min (OTP TTL), single-use consumed at start; a provider reassignment always invalidates any prior pass for the new provider (fresh capture required).
- **D5** Biometric retention period for `booking_face_verifications` evidence objects (audit rows kept forever; propose 30-day purge of images, purge event recorded).

## 18. GO / NO-GO recommendation for Phase 1

**GO for Phase 1, with two amendments to the plan:**

1. Phase 1 scope (migration 065 + COD backend block + app changes) is feasible exactly as planned **provided** 065 adopts the corrected constraint handling (§13, C1/C5) and the COD block is implemented inside `createBookingSet` with the `'cod'` default inverted to fail-closed, **and** D1 is decided before the block ships (otherwise recurring bookings silently stop).
2. Add to Phase 1's release condition: "historical COD jobs still dispatch/complete/reconcile" is confirmed safe by this audit (§6) — enforcement is settlement-driven and untouched; keep the regression test anyway (mandatory test #10).

Not a NO-GO: no finding invalidates the architecture. The two highest risks (C8 gate bypass, R2 recurring breakage) are both inside Phase 1/2 scope once D1-D3 are answered.

**Stop here. Awaiting approval before any Phase 1 code.**
