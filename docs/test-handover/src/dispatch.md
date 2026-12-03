@title Dispatch and Provider Assignment
@subtitle Full code-verified reference for QA and engineering
@version Code-only audit - 2026-11-26
@note Every value was read from source code. Anything not confirmable in code is marked UNVERIFIED.

# Dispatch & Provider Assignment â€” Full Code-Only Reference

@version Verified against the code on 2026-11-26. Every value below was read from source; anything that could not be confirmed in code is marked **UNVERIFIED**.

**How to read this document.** Each rule lists the exact value, the file path, and the function. Values that come from the database or admin settings are marked with their storage location and the hard-coded fallback the code uses when the DB value is missing.

The headline fact, stated up front because it surprises everyone:

> **Production dispatch does NOT rank providers by a weighted score.** It finds candidates with PostGIS and picks the **closest eligible provider** (`ORDER BY distance_meters ASC`, then `available[0]`). A weighted `DispatchScoringEngine` (rating 20%, distance 40%, â€¦) exists in the repo and an admin page edits those weights, but **no production code path calls the engine** â€” it is only referenced by a test script. Rating, acceptance rate, response time, workload, tier, subscription boosts, and fairness rotation have **zero effect** on the order providers are tried in. Details and proof in [Section B](#b-ranking-who-gets-the-job-first).

---

## 1. The flow in one page

1. Customer checks out â†’ `booking-service` creates the booking rows, then fires a background dispatch (`bookingCreationService.ts` â†’ `dispatchMultipleBookings`).
2. The booking is put on a BullMQ queue (`booking-dispatch-queue`). A worker marks it `provider_searching`, sets a search deadline, and calls provider-service over HTTP.
3. `provider-service` searches for candidates in 3 tiers (nearest-online-verified â†’ nearest-verified â†’ any-verified) and offers the job to **exactly one provider at a time** by creating a `provider.job_requests` row with status `pending` and an expiry, plus a socket event and a push notification.
4. The provider **accepts** (booking is atomically flipped to `accepted` and this provider wins the race), **rejects** (offer closed, wallet hold released, that provider is never offered this booking again), or **says nothing** (a 10-second cron expires the offer, releases the hold, and asks provider-service again â€” the previously offered providers are excluded, so the next-closest one is tried).
5. If the whole search window closes without an accept, background workers mark the booking `unassigned_timeout` (offers went out) or `no_availability` (nobody was ever offered) and trigger refund evaluation.
6. If a provider accepted but never started the job within the grace period, the booking is expired, the provider is unassigned, the lead fee refunded, and the booking is re-dispatched â€” up to `MAX_REDISPATCH_ATTEMPTS` (default 3).

```mermaid
flowchart TD
    A[Booking created at checkout] --> B{Redis + BullMQ available?}
    B -- yes --> C[queued: booking-dispatch-queue]
    B -- no --> D[direct async call]
    C --> E[processDispatchBatch]
    D --> E
    E --> F[status = provider_searching<br/>search deadline = DISPATCH_TIMEOUT_MINUTES 30m]
    F --> G[POST provider-service /internal/dispatch-batch]
    G --> H{Tier 1: online, available,<br/>verified, kit OK, â‰¤30 km}
    H -- candidates found --> J[filter wallet/lead-fee, filter schedule conflicts<br/>pick CLOSEST = available0]
    H -- none --> I2{Tier 2: same but busy/offline-availability allowed<br/>still requires is_online + live GPS}
    I2 -- found --> J
    I2 -- none --> I3{Tier 3: any verified active provider<br/>for this subservice, LIMIT 50, no GPS}
    I3 -- found --> J
    I3 -- none --> K[no provider_id returned<br/>stays provider_searching]
    J --> L[create job_request pending<br/>expires_at = tier1Timeout 90s, capped at search deadline<br/>hold lead fee in wallet, socket + push to provider<br/>booking-service writes provider_id back]
    L --> M{provider action}
    M -- accept --> N[atomic assign in booking-service<br/>status accepted, competing offers expired,<br/>provider busy, lead fee deducted]
    M -- reject --> O[offer rejected, hold released,<br/>provider excluded from retries]
    M -- no response --> P[reassignment cron every 10s<br/>offer expired, hold released]
    P --> Q{booking still provider_searching<br/>AND provider_id IS NULL?}
    Q -- yes --> G2[POST /internal/dispatch again<br/>already-offered providers excluded] --> G
    Q -- no --> R[waiting for search deadline]
    K --> R
    R --> S[timeout worker / getMyBookings auto-transition:<br/>unassigned_timeout if any offer existed,<br/>no_availability if none â†’ refund evaluation]
    N --> T{job started within grace?}
    T -- no, past grace 60m --> U[expire, unassign, refund lead fee,<br/>redispatch if attempts â‰¤ MAX_REDISPATCH_ATTEMPTS 3<br/>else unassigned_timeout + refund evaluation]
```

---

## 2. Master rule table

Every dispatch rule, its exact value, where it lives. "DB-configurable" means stored in the JSONB column `provider.dispatch_settings.settings` (single row) â€” but note the **"actually read?"** column: several keys are stored and loaded but never used.

| # | Rule | Value / default | Where (file â†’ function) | Actually read at runtime? |
|---|------|-----------------|--------------------------|---------------------------|
| 1 | Dispatch radius, Tier 1 & 2 | **30 000 m hard-coded** (not the settings value) | `provider-service/src/controllers/dispatchController.ts` â†’ `dispatchToProviders`, `dispatchBatchToProviders` (`radiusMeters: 30000`) | No DB override; `dispatchRadiusMeters` setting is **unused** |
| 2 | Default radius if caller passes none | 10 000 m | `provider-service/src/repositories/providerRepository.ts` â†’ `findNearby` (`options.radiusMeters \|\| 10000`) | Only when radius omitted (dispatch always passes 30 000) |
| 3 | Radius expansion | **Not implemented.** `radiusExpansionKm` (default 5) and `maxDispatchRadiusKm` (default 30) are loaded but never used | `provider-service/src/utils/dispatchExpiry.ts` â†’ `getDispatchConfig` | **No** |
| 4 | Distance calculation | PostGIS `ST_DWithin(geography)` + `ST_Distance(...)` on `provider.providers.live_location` (SRID 4326, meter accuracy) | `providerRepository.ts` â†’ `findNearby` | Yes |
| 5 | Candidate ordering (= the ranking) | `ORDER BY distance_meters ASC LIMIT 50`; pick = first after filters | `findNearby`; `dispatchController.ts` (`available[0]` / `availableTier1.find(...)`) | Yes |
| 6 | GPS staleness window | 5 min, hard-coded default (`options.staleMinutes ?? 5`). The `gpsStaleMinutes: 5` key seeded by `migrations/037` is **never read by findNearby** | `findNearby`; `migrations/037_gps_staleness_and_hold_release.sql` | Value applies; DB key unused |
| 7 | Offer timeout, single dispatch | `config.tier1Timeout \|\| config.acceptanceSec` â†’ **90 s** default (`tier1TimeoutSeconds ?? 90`, fallback `acceptanceTimeoutSeconds ?? 600`) | `dispatchController.ts` â†’ `dispatchToProviders`; `dispatchExpiry.ts` â†’ `getDispatchConfig` | Yes (DB keys `tier1TimeoutSeconds`, `acceptanceTimeoutSeconds`) |
| 8 | Offer timeout, batch dispatch | `tier1Timeout \|\| acceptanceSec \|\| 90` | `dispatchController.ts` â†’ `dispatchBatchToProviders` | Yes |
| 9 | Booking search window | `DISPATCH_TIMEOUT_MINUTES` env, default **30 min** â†’ `provider_search_expires_at` | `booking-service/src/services/bookingDispatchService.ts` â†’ `processDispatchBatch` | Yes (env, not DB) |
| 10 | Offer expiry cap | `min(now + timeout, booking.provider_search_expires_at)` | `dispatchExpiry.ts` â†’ `calcJobRequestExpiry` | Yes |
| 11 | Stale-booking guard | refuse dispatch if `scheduled_at` older than `BOOKING_START_GRACE_MINUTES` env, default **60 min** | `bookingDispatchService.ts` â†’ `processDispatchBatch`; `dispatchController.ts` â†’ `dispatchToProviders` | Yes (env) |
| 12 | Re-dispatch attempts cap (provider no-show) | `MAX_REDISPATCH_ATTEMPTS` env, default **3**. The DB key `maxRedispatchAttempts` (default 3) is loaded but **not used** | `booking-service/src/services/bookingTimeoutWorker.ts` â†’ `processExpiredBookings` | Yes (env) |
| 13 | Job expiry cron cadence | every **10 s** | `provider-service/src/utils/reassignmentCron.ts` â†’ `startReassignmentCron` (started in `server.ts`) | Yes |
| 14 | Timeout worker cadence | every **60 s** (`startTimeoutWorker(intervalMs = 60000)`) | `booking-service/src/services/bookingTimeoutWorker.ts` | Yes |
| 15 | Queue retry policy | BullMQ `attempts: 3`, exponential backoff base **2 000 ms**, deterministic jobId `booking:dispatch:{id}:{redispatch_count}` | `bookingDispatchService.ts` â†’ `dispatchNearbyProviders` | Yes |
| 16 | Lead fee gate amount | `provider.lead_fee_configs.fee_amount` (subservice â†’ service â†’ category â†’ global row), hard-coded fallback **â‚¹100** | `dispatchController.ts` (SQL in both dispatch fns) | Yes (DB) |
| 17 | Wallet eligibility | `(wallet_balance âˆ’ reserved_balance + credit_limit) â‰¥ leadFee` **OR** `subscription_type = 'free_access'`; `is_wallet_blocked = FALSE` | `dispatchController.ts` tier filters; `findNearby` (wallet_blocked) | Yes |
| 18 | Service conflict window | two bookings conflict if same UTC date and `\|timeâ‚âˆ’timeâ‚‚\| < 60 min` (or one side has no time on same date) | `dispatchController.ts` â†’ `isScheduleConflicting` | Yes |
| 19 | Calendar fit | block = `start âˆ’(travel 15 + safety 15) â€¦ start + duration(60) + cleanup(10)` vs `provider.provider_calendar_blocks` | `provider-service/src/services/schedule/ScheduleEngine.ts` â†’ `canBookingFit`; buffers from `dispatch_settings.defaultSafetyBufferMinutes ?? 15`, `defaultCleanupMinutes ?? 10`; duration is **hard-coded 60 min** in the dispatch filter, travel **hard-coded 15 min** | Yes (DB buffers) |
| 20 | Max jobs/day, max concurrent | `maxJobsPerDay`/`maxConcurrentJobs` (dispatch_settings 20/3; per-category `provider.category_dispatch_rules` 5â€“20/1â€“3) | `dispatchSettingsController.ts`, `categoryRulesController.ts` | **No â€” not enforced anywhere in dispatch** |
| 21 | Already-offered exclusion | any provider with ANY `job_requests` row for the booking (rejected, expired, cancelled included) is excluded forever for that booking | `dispatchController.ts` (`alreadyOfferedIds`) | Yes |
| 22 | Gender filter | only for salon/beauty services; `subservice.required_gender`/`genderApplicability`, else `booking.preferred_gender`; matched against `providers.gender` exactly | `dispatchController.ts` â†’ `isSalonService`/`effectiveGender`; `findNearby` (`p.gender = $n`) | Yes in single dispatch; **not passed on batch path** |
| 23 | COD enforcement | overdue if dues > â‚¹0 AND (oldest pending â‰¥ **1 day** OR pending orders > **6**) â†’ `status='suspended'` + `is_dispatch_blocked_by_cod`, block timer `codBlockHours` default **24 h**, unblock tolerance capped at **â‚¹1** | `provider-service/src/utils/codEnforcement.ts` â†’ `evaluateProviderCodState`, `readCodEnforcementConfig` | Yes (DB keys `codBlockHours`, `codUnblockThreshold`) |
| 24 | Simultaneous-accept race | DB partial unique index `ux_job_requests_single_accepted` (one accepted offer per booking) + conditional booking UPDATE (`status IN ('pending','provider_searching')` and search not expired) + provider advisory lock + `FOR UPDATE`; loser gets 409 `ORDER_ALREADY_TAKEN` | `migrations/025_dispatch_concurrency_hardening.sql`; `booking-service/src/controllers/booking/lifecycleController.ts` â†’ `assignProviderInternal`; `provider-service/src/controllers/provider/jobRequestController.ts` â†’ `acceptJobRequest` | Yes |
| 25 | One offer row per (booking, provider) | unique index `ux_job_requests_booking_provider` | `migrations/025` | Yes |
| 26 | Rating cold-start | until the provider has â‰¥ **5** ratings, `average_rating` is forced to **4.50** | `provider-service/src/routes/internalRoutes.ts` â†’ `POST /provider/submit-rating` | Yes |
| 27 | Rating suspension | once count â‰¥ 5 and new average `< 4.0` â†’ `providers.status = 'blocked'` | same endpoint (SQL `CASE`) | Yes |
| 28 | Rating scale / one-per-booking | integer 1â€“5 (DB CHECK); one review per booking (repository pre-check) | `migrations/004_provider.sql` â†’ `rating_events`; `booking-service/src/controllers/reviewController.ts` â†’ `createReview` | Yes |
| 29 | Operating-hours end (multi-service check) | `dispatch_settings.operatingEndHour ?? 20` (8 pm) | `dispatchController.ts` â†’ `validateMultiSchedule` | Yes (DB, not in admin UI) |
| 30 | Admin-assign service radius | `DISPATCH_RADIUS_METERS` env default **30 000 m** | `provider-service/src/controllers/provider/adminAssignmentController.ts` | Yes (env) |
| 31 | Coordinate fallback | if address has no real coords â†’ **77.5946, 12.9716** (Bengaluru) | `dispatchController.ts` both dispatch fns | Yes (quirk, see gaps) |
| 32 | Scoring weights (40/20/15/15/10) | `distanceWeight 40, ratingWeight 20, priorityPackageWeight 15, loadBalancingWeight 15, recencyWeight 10` | `provider-service/src/services/dispatch/DispatchScoringEngine.ts`; defaults also in `dispatchSettingsController.ts` | **No â€” engine only called from `provider-service/src/scripts/testEnterpriseDispatch.ts`** |

---

## A. Eligibility (who is even considered)

### A.1 The candidate pool before tiers

`dispatchController.ts` (`dispatchToProviders` / `dispatchBatchToProviders`) first builds the *registered* pool:

| Rule | Detail | Where |
|------|--------|-------|
| Category/subservice match | provider must have an **active** `provider.provider_services` row with the exact `subservice_id` in `provider_service_subservices` (`ps.is_active = TRUE`). There is **no skill/certification check beyond this registration** | `dispatchController.ts` (SQL `providerServicesRes`) |
| Already offered / rejected / timed out | excluded permanently for this booking â€” the query takes every `provider.job_requests.provider_id` for the booking regardless of status | `dispatchController.ts` (`alreadyOfferedIds`) |
| Multi-service (bundle) bookings | one provider must offer **all** subservices | `dispatchController.ts` â†’ `validateMultiSchedule` |

### A.2 The hard filters inside `findNearby` (Tiers 1 & 2)

All of these are ANDed in one SQL (`provider-service/src/repositories/providerRepository.ts` â†’ `findNearby`, L316-393):

| Filter | Exact condition | Note |
|--------|-----------------|------|
| Not deleted | `p.deleted_at IS NULL` | |
| Account status | `p.status = 'active'` AND `p.status NOT IN ('blocked','suspended')` | suspended/blocked (incl. **COD suspension**) are out; there is no separate "approved" concept here â€” see onboarding below |
| Wallet not blocked | `p.is_wallet_blocked = FALSE` | |
| Onboarding approved | `p.onboarding_status = 'APPROVED'` | |
| KYC | `p.kyc_status = 'verified'` | |
| **Starter kit** | `p.kit_payment_status = 'PAID'` AND `p.kit_collection_status = 'COLLECTED'` | a provider who paid but whose kit was not physically collected is never dispatched |
| Subscription/access | `p.access_status = 'ACTIVE'` | lifecycle columns from `migrations/017`, `018` |
| Online | `p.is_online = TRUE` | **required in Tier 1 AND Tier 2** â€” the "offline OK" comment on Tier 2 is inaccurate; Tier 2 only relaxes availability, not online status |
| Has GPS | `p.live_location IS NOT NULL` and not stale > 5 min (`live_location_updated_at > NOW() âˆ’ 5 min`) | |
| Within radius | `ST_DWithin(live_location::geography, point, 30000)` | |
| Available (Tier 1 only) | `availability_status = 'available' AND is_busy = FALSE` | passed as `onlyAvailable: true` |
| Gender (single-dispatch path only) | `p.gender = 'MALE'/'FEMALE'` when an effective gender applies; `ANY` skips the filter; providers with NULL gender are filtered out when a gender is required | salon keyword list: `SALON, BEAUTY, GROOMING, HAIRCUT, FACIAL, BEARD, WAXING, MAKEUP` in category or subservice name |
| Language | **No language/preference filter exists** in dispatch | |
| Insurance / training / documents | **No check in the dispatch path** (`documentsController` exists but is admin onboarding, not dispatch) | |

### A.3 The controller-side filters (after `findNearby`)

| Check | Formula | Where |
|-------|---------|-------|
| Wallet vs lead fee | `(wallet_balance âˆ’ reserved_balance + credit_limit) â‰¥ leadFee` OR `subscription_type = 'free_access'` | `dispatchController.ts` (`eligibleTier1/2` filters) |
| Schedule conflict (calendar) | `ScheduleEngine.canBookingFit(providerId, start, 60, 15, buffers)` â€” a provider whose travel+service+cleanup block overlaps any `provider_calendar_blocks` row is dropped | `dispatchController.ts` â†’ `filterConflictingProviders`; `ScheduleEngine.ts` |
| Schedule conflict (legacy jobs) | any `job_requests` with status `accepted/pending` whose booking is in `['accepted','on_the_way','arrived','in_progress','waiting_start_otp','waiting_end_otp','service_completed','provider_searching','pending']` and conflicts by <60 min on the same UTC day | same functions |
| User account active | the chosen provider's `auth.users` row must be returned active by the batch user lookup (`availableTier1.find(active) ?? [0]`) | `dispatchController.ts` single path; **batch path skips this** |

**Existing jobs / max-jobs caps:** there is **no per-day or per-concurrent cap enforced at dispatch**. The only workload protection is `is_busy`/`availability_status` (Tier 1), the calendar/slot overlap checks, and the accept-time "busy with an active job" guard (`jobRequestController.ts` â†’ `acceptJobRequest` step 6, immediate job = scheduled within Â±1 h). `maxConcurrentJobs` and `maxJobsPerDay` settings are **not read by any dispatch code** (verified by repo-wide grep).

### A.4 Tier 3 â€” the loose fallback

`dispatchController.ts` (L336-346 / L600-610): raw SQL over the registered pool: `kyc_status='verified' AND status='active' AND deleted_at IS NULL AND (is_wallet_blocked = FALSE OR subscription_type = 'free_access') LIMIT 50`, distance forced to 0.

Note the asymmetries (verified absences): Tier 3 **skips** the kit/access/onboarding checks, the balance-vs-lead-fee gate, online/GPS requirements, gender, and there is **no ORDER BY** â€” so "closest" degrades to "whatever order PostgreSQL returns" (**UNVERIFIED** whether this matters in practice; no test evidence).

### A.5 Wallet-dues summary for QA

| Situation | Gets jobs? |
|-----------|-----------|
| `is_wallet_blocked = TRUE` (any tier) | No |
| Net balance (incl. credit limit) < lead fee | No, unless `subscription_type='free_access'` |
| COD dues within grace (warning marker only) | Yes â€” a `warning` marker does not block |
| COD breach (>1 day overdue or >6 pending) â†’ COD suspension (`status='suspended'`, reason `cod_overdue`) | **No** â€” excluded from all tiers; also `checkAssignEligibility` reports `COD_OVERDUE` for admin assigns |

---

## B. Ranking (who gets the job first)

### B.1 The truth, plainly

The order providers are tried in is decided by exactly one comparator:

```
ORDER BY distance_meters ASC   (findNearby, providerRepository.ts L384)
â†’ then the first row that survives the eligibility/conflict filters is picked
   (available[0] in batch path; find-first-with-active-user in single path)
```

**Factors that do NOT affect ranking (verified â€” searched every consumer):**

| Factor | Used in dispatch ranking? | Where it does exist |
|--------|---------------------------|---------------------|
| Rating / number of reviews | **No** | stored on `providers.average_rating`; shown in UIs; suspension rule F |
| Acceptance rate | **No** | computed only for dashboards (`provider-service/src/controllers/provider/settlementController.ts` L1245-1271; `booking-service/src/controllers/admin/providerResponseAnalyticsController.ts`) |
| Cancellation rate | **No** | `providers.cancellation_count` column exists; **no code found incrementing it** (UNVERIFIED: nothing writes it) |
| Completion rate | **No** | `providers.successful_bookings` exists; not read by dispatch |
| Response time | **No** | `job_requests.response_time_seconds` column exists; **no code found writing it** (accept only sets `responded_at`) |
| Current workload / load balancing | **No** (beyond binary busy/conflict filters) | `workloadScore` only in dead `DispatchScoringEngine` |
| Idle time / fairness rotation | **No** | `recencyScore` only in dead engine |
| Repeat customer history | **No** â€” nothing found | â€” |
| Performance tier / subscription boost | **No** â€” `free_access` only waives the wallet gate, it does not reorder | gate in `dispatchController.ts` |
| New-provider boost | **No** â€” but the cold-start rating of 4.5 is effectively moot since rating is unused | `internalRoutes.ts` |
| Penalties (fraud, cooldown) | **No** | `fraudPenaltyScore`, `cooldownPenaltyFactor` only in dead engine |
| Randomness | **None** anywhere | â€” |

**Tie-breakers:** there is **no secondary ORDER BY**. Two providers at exactly equal `distance_meters` come back in database-dependent (arbitrary) order. Marked **UNVERIFIED** which one wins in practice â€” a QA question, not a code fact.

The dead `DispatchScoringEngine` (if it were ever wired in) would compute:
`score = (100 âˆ’ kmÂ·5)Â·0.40 + (rating/5Â·100)Â·0.20 + (priority?100:0)Â·0.15 + (100 âˆ’ jobsTodayÂ·10)Â·0.15 + recencyÂ·0.10 âˆ’ cooldown(âˆ’20 if â‰¥5 consecutive) âˆ’ fraudPenalty`, floors at 0 (`provider-service/src/services/dispatch/DispatchScoringEngine.ts`). It is imported **only** by `provider-service/src/scripts/testEnterpriseDispatch.ts`.

### B.2 Worked example (current production behavior)

Customer at point C. All three are Tier-1 eligible (online, available, verified, kit collected, wallet OK, no calendar conflict):

| Provider | Distance | Rating (reviews) | Jobs today | Accepted? |
|----------|----------|------------------|------------|-----------|
| P1 | 2.1 km | 4.2 (180) | 9 | **Offered first â€” closest** |
| P2 | 3.5 km | 4.9 (40) | 0 | only if P1 rejects/expires |
| P3 | 2.1 km | 4.7 (5) | 0 | only if tried, tie with P1 broken arbitrarily |

Score-based intuition would put P2 or P3 first. In this codebase **P1 (or P1/P3 in arbitrary order) wins**, because only distance matters. If P1 rejects, the next dispatch round excludes P1 and offers P3 or P2 (still distance-ordered).

---

## C. Offer and acceptance

### C.1 Dispatch mode & offer mechanics

| Rule | Value | Where |
|------|-------|-------|
| Mode | **One provider at a time per round**, sequential rounds (not broadcast). Every round re-runs the tier search; the `ux_job_requests_booking_provider` unique index also means one offer row max per (booking, provider) | `dispatchController.ts`; `migrations/025` |
| How many get the offer | Exactly **1** provider per round (`available[0]`). `tier1ProviderCount` (5) / `tier2ProviderCount` (10) settings exist but are **never used** | `dispatchExpiry.ts` (loaded, unconsumed) |
| Offer expiry | `tier1TimeoutSeconds ?? 90` (single & batch, fallback `acceptanceTimeoutSeconds ?? 600`, batch extra `\|\| 90`), capped at the booking's `provider_search_expires_at` (now + `DISPATCH_TIMEOUT_MINUTES ?? 30` min) | `dispatchController.ts`; `calcJobRequestExpiry` |
| Wallet hold at offer | `type:'hold'` for `leadFee` (default â‚¹100), reference `booking_lead_fee` / `booking_batch_lead_fee`, idempotent per (provider, booking) | `dispatchController.ts` |
| Provider sees (socket `booking_assigned`) | request id, booking display id, service name, amount, address/city/pincode, distance ("x.x km"/"Nearby"), scheduled time, `expires_at` | `dispatchController.ts` payload |
| Provider sees (list `GET /api/providers/job-requests`) | pending offers whose booking is still `provider_searching`/`pending` and not past the 60-min grace; shows service, amount, customer name, location â€” **no expiry field** | `jobRequestController.ts` â†’ `getMyJobRequests` |
| Push notification | Single path sends push (`sendProviderNotification`, type `booking_alert`) + socket. **Batch path (the first dispatch every new booking gets) only sends the socket event â€” no push** | `dispatchController.ts` (single L444; batch L654) |
| Customer feedback at offer | socket `booking_status_update` "A provider has been found! Waiting for their confirmation." | single path only |
| Booking write-back | Batch flow immediately writes `provider_id` onto the booking while status stays `provider_searching`; single-dispatch flow does not write until accept | `bookingDispatchService.ts` â†’ `applyDispatchWriteBack` |

### C.2 Accept â€” including the race

`provider-service/src/controllers/provider/jobRequestController.ts` â†’ `acceptJobRequest` (route `POST /api/providers/job-requests/:id/accept`, guarded by `protect, providerOnly, checkKitApproval, jobActionLimiter`):

1. Provider must be `status='active'`, not deleted, and **`is_online`** (400 otherwise). `checkKitApproval` additionally blocks when `wallet_balance + credit_limit < 0` or wallet blocked (unless subscription active/grace).
2. Idempotent replay: if already accepted (or booking already owned by this provider) â†’ 200 "already accepted" and competitors' pending offers are expired.
3. Booking already accepted by **another** provider â†’ 409 `ORDER_ALREADY_TAKEN`.
4. **Database-clock expiry gate**: `expires_at <= NOW()` in SQL â†’ offer marked `expired`, provider gets 400 "Request has expired".
5. Own-schedule re-check: any of the provider's bookings in `['accepted','confirmed','ready_confirmed','on_the_way','arrived','reached','otp_verified','in_progress','waiting_start_otp']` conflicting < 60 min on the same UTC day â†’ 409 `SCHEDULE_CONFLICT`; immediate jobs (within Â±1 h) blocked outright if provider `is_busy` â†’ 409.
6. HTTP call to `booking-service PUT /api/bookings/internal/:id/assign` (`assignProviderInternal`, `lifecycleController.ts` L195): provider-scope **advisory lock**, then a conditional single UPDATE â€” succeeds only `WHERE status IN ('pending','provider_searching') AND provider_search_expires_at > NOW()`; sets `provider_id`, `status='accepted'`, emits `ProviderAssigned` outbox, activity log, `assignment_history` row.
7. **Two providers accepting at the same instant:** both may pass steps 1-5, but step 6 serialises on the row/advisory lock and the status guard â€” exactly one UPDATE flips the booking; the other gets `BOOKING_ASSIGNMENT_CONFLICT` â†’ 409 `ORDER_ALREADY_TAKEN`, its `job_requests` row is set `cancelled`. Backstop: partial unique index `ux_job_requests_single_accepted`. `23505` anywhere â†’ same 409 mapping.
8. Post-assign: `SlotHoldService.acquireForBooking` (slot held, TTL `SLOT_HOLD_TTL_MINUTES` default **15 min**; COD/prepaid finalize immediately; a slot conflict **rolls the assignment back** to `provider_searching` with 409 `SLOT_CONFLICT`), provider marked busy, competing offers set `expired`, lead fee deducted from wallet (failure â†’ `wallet_outbox` `LEAD_FEE_RECOVERY` row, never a silent loss), customer notified/socket.

### C.3 Reject

`rejectJobRequest` (route `/job-requests/:id/reject`, same guards): offer â†’ `rejected` + `responded_at` (only if still `pending`), wallet hold released (`releaseHoldForBooking`). **No penalty, no rating/acceptance-score effect, no immediate re-dispatch trigger** â€” the next round happens through the same paths as expiry below, and the rejecting provider is permanently excluded from this booking (alreadyOffered).

### C.4 No response / expiry / retry / escalation

| Step | Behavior | Where |
|------|----------|-------|
| Expire offers | every **10 s**, `UPDATE job_requests SET status='expired' WHERE pending AND expires_at <= now`, releasing the wallet hold per booking | `reassignmentCron.ts` (started from `provider-service/src/server.ts` L41) |
| Re-dispatch after expiry | cron calls `/internal/dispatch` again, **only if** booking is still `provider_searching`, `provider_id IS NULL`, no accepted offer exists, and the search window has not passed | `reassignmentCron.ts` L67-88 |
| Provider never offered again? | yes â€” `alreadyOfferedIds` exclusion means every round advances to the next-closest un-offered provider (this IS the "next batch" mechanism) | `dispatchController.ts` |
| Max attempts | **no per-round attempt cap**; rounds simply stop when candidates run out. The attempt cap (`MAX_REDISPATCH_ATTEMPTS = 3`) applies to the separate provider-no-show re-dispatch loop | `bookingTimeoutWorker.ts` |
| Radius escalation | **does not exist** â€” 30 km fixed | â€” |
| Booking marked unassigned | timeout worker part 2 + `getMyBookings` auto-transition: once `provider_search_expires_at <= now` (or no deadline and created â‰¥ **30 min** ago â€” hard-coded interval in `queryController.ts` L178): `unassigned_timeout` if any offer existed, else `no_availability`; all offers expired, refund evaluation triggered (`PROVIDER_SEARCH_TIMEOUT`), customer notified ("Sorry! We couldn't find a providerâ€¦") | `bookingTimeoutWorker.ts` L59-143; `booking-service/src/controllers/booking/queryController.ts` L157-198 |

**Observed gap (verify in QA):** because the batch flow writes `provider_id` back **at offer time**, the cron's re-dispatch condition `!provider_id` is false for those bookings. After an offer expires, automatic re-dispatch therefore appears **blocked for batch-dispatched bookings**; they wait out the 30-min window and close as `unassigned_timeout` even though the pool is not exhausted. The single-dispatch path (used by the cron itself) re-dispatches correctly. Marked **UNVERIFIED at runtime** â€” this is a code-reading conclusion, not an observed test.

---

## D. After assignment

### D.1 Admin manual assign / reassign

| Item | Detail | Where |
|------|--------|-------|
| Who | admin token + `checkPermission('bookings','assign')`; eligibility override needs `bookings.assign_override` | `booking-service/src/routes/bookingRoutes.ts` L173-175 |
| Endpoints | `GET /api/bookings/:id/assign-candidates`, `POST /api/bookings/:id/admin-assign`, `POST /api/bookings/:id/admin-reassign` (reason mandatory for reassign) | `booking-service/src/controllers/booking/adminAssignmentController.ts` â†’ `applyAssignment` |
| Assignable states | assign from `['pending','provider_searching','unassigned_timeout','no_availability','payment_failed']`; reassign from `['assigned','provider_accepted','accepted','confirmed','ready_confirmed','on_the_way']` (never once `in_progress`) | same, L34-37 |
| Eligibility | soft gate (service/area â‰¤30 km/slot/COD) via provider-service `POST /internal/assign-eligibility`; **hard gate always runs in-txn** (exists, not deleted, not suspended/blocked, KYC verified + APPROVED) â€” override can never bypass the hard gate; customerâ‰ provider always enforced | `provider-service/src/controllers/provider/adminAssignmentController.ts`; `booking-service/src/services/assignmentService.ts` â†’ `hardAssignmentGate` |
| Candidate picker | same primitives as dispatch (`findNearby` + `filterConflictingProviders`, `onlyAvailable:false`) â†’ distance-ordered | `getAssignCandidates` |
| Audit trail | append-only `booking.assignment_history` (from/to provider, assigned_by, source `admin`, `override_used`, reason â€” migration 050) + `booking_activities` `provider_assigned/provider_reassigned` + `logBookingActivity` `admin_assigned/admin_reassigned` | `applyAssignment` L231-255, L333 |
| Side effects | competing offers expired, old provider released (`/internal/providers/release`), provider set busy, masking session torn down/reopened, customer + both providers notified (name/photo only, never phone) | `applyAssignment` L269-331 |
| Release requests | provider may request release; admin `POST /api/bookings/release-requests/:id/resolve` (`approve` â†’ booking back to `provider_searching`, provider released & unassigned, offers expired, notifications both sides; `reject` requires a note) | `booking-service/src/controllers/booking/releaseRequestController.ts` â†’ `resolveReleaseRequest` |

### D.2 Provider cancellation after acceptance

- `POST /api/providers/job-requests/:bookingId/request-cancellation` â†’ booking status `cancellation_requested` with `cancel_reason_category='provider_issue'` (default) (`jobRequestController.ts` â†’ `requestCancellation`). Response says "Reassignment initiated" but **no automatic re-dispatch code exists for this transition** â€” allowed next states are `['cancelled','arrived','waiting_start_otp','in_progress','service_completed','completed']` (`lifecycleController.ts` L71); reassignment is the admin's `admin-reassign`/release path.
- **Penalties:** none found. No write to `cancellation_count`, no rating effect, no ranking effect (ranking ignores those anyway). **UNVERIFIED**: whether refund/cancellation-fee policy touches the provider side â€” not in dispatch code.
- **Automatic unassign does exist for no-show:** `bookingTimeoutWorker` part 3 â€” accepted/delayed/waiting_start_otp bookings whose `scheduled_at` is > `BOOKING_START_GRACE_MINUTES` (60 min) in the past and never started: recorded in `booking_previous_providers` (reason "Service not started within 60-min grace period"), lead fee refunded via `lead_refund_outbox`, `redispatch_count+1`, status `expired` + re-dispatch, or `unassigned_timeout` + refund evaluation (`MAX_REDISPATCH_EXCEEDED`) past 3 attempts. Customer sees "Finding replacement provider (Attempt n/3)â€¦".
- Provider going late: accepted but past `scheduled_at` (within grace) â†’ `delayed`, customer notified "Provider is running late." (`bookingTimeoutWorker` part 1).

### D.3 Customer-side changes that touch dispatch

| Change | Effect on assignment | Where |
|--------|--------------------|-------|
| Reschedule | amendment flow (`reschedule` kind): quote â†’ approve; new slot **re-validated against the current provider's schedule under advisory lock**; no re-dispatch to other providers | `booking-service/src/controllers/booking/rescheduleController.ts` |
| Scope amendment | if revised scope no longer fits the provider's schedule the apply is refused with an admin-approval prompt ("Ask the provider to reschedule or choose an eligible alternate partner") | `scopeChangeController.ts` L698 |
| Reschedule while still `provider_searching` | allowed (status list `RESCHEDULE_ELIGIBLE`); the next dispatch round simply uses the new slot in its conflict filters | same |
| Customer cancellation before assignment | `customerCancellationController` treats `pending/provider_searching/unassigned_timeout/no_availability` as the free/unassigned window | `booking-service/src/controllers/customerCancellationController.ts` L75 |

---

## E. Admin controls

Storage: everything admin-editable for dispatch lives in **one JSONB row**: `provider.dispatch_settings.settings` (`migrations/004_provider.sql` L652), plus `provider.category_dispatch_rules`, `provider.lead_fee_configs`. No approval workflow exists for dispatch settings (direct POST â†’ PUT/UPDATE, effective on next `getDispatchConfig` cache refresh â€” **60 s cache**, `dispatchExpiry.ts` L16).

| Setting key | Editable via admin UI? | Default | Read by runtime? | Effect if changed |
|-------------|------------------------|---------|-------------------|-------------------|
| `distanceWeight` 40, `ratingWeight` 20, `priorityPackageWeight` 15, `loadBalancingWeight` 15, `recencyWeight` 10 | **Yes** (`frontend/components/admin/settings/DispatchSettingsPage.tsx`, `GET/POST /api/providers/admin/dispatch-settings`, admin-guarded) | as listed | **No** â€” only dead `DispatchScoringEngine` | **None** (UI is wired to nothing) |
| `maxConcurrentJobs` 3, `maxJobsPerDay` 20, `responseTimeoutSeconds` 600, `dispatchRadiusMeters` 10000 | Yes (same page) | as listed | **No** | **None** |
| per-category `maxJobsPerDay`/`maxConcurrentJobs`/`isEmergencyEnabled` | Yes (`category-rules` admin routes, `provider/category_dispatch_rules`) | Electricians 20/3, Cleaners 12/2, Painters 5/1, Plumbers 18/3, Appliance 15/2; generic 15/3 | **No** | **None** |
| `tier1TimeoutSeconds` (90), `tier2TimeoutSeconds` (90), `acceptanceTimeoutSeconds` (600) | **No UI** â€” DB only | fallbacks shown | **Yes** (offer expiry) | changes offer lifetime |
| `maxRedispatchAttempts` (3) | No UI | fallback 3 | **No** â€” worker uses env `MAX_REDISPATCH_ATTEMPTS` instead | None |
| `tier1ProviderCount` (5), `tier2ProviderCount` (10), `radiusExpansionKm` (5), `maxDispatchRadiusKm` (30) | No UI | shown | **No** | None |
| `defaultSafetyBufferMinutes` (15), `defaultCleanupMinutes` (10) | No UI | shown | **Yes** â€” `ScheduleEngine.resolveBuffers` | shifts calendar-fit blocks |
| `maxAcceptableLatenessMinutes` (5) | No UI | shown | resolved but **unused in `canBookingFit`** | None |
| `operatingEndHour` (20) | No UI | 20 | **Yes** â€” `validateMultiSchedule` only (not single-booking dispatch) | multi-service cutoff |
| `gpsStaleMinutes` (5) | No UI | 5 (seeded by migration 037) | **No** â€” `findNearby` hard-codes 5 | None |
| `codBlockHours` (24), `codUnblockThreshold` (0, hard-capped â‚¹1) | No UI | shown | **Yes** â€” `codEnforcement.ts` | suspension cadence |
| Lead fee amounts | admin route **UNVERIFIED** (table `provider.lead_fee_configs` read by dispatch) | â‚¹100 fallback | **Yes** | eligibility + hold size |

Env-var knobs (deployment, not admin UI): `DISPATCH_TIMEOUT_MINUTES` (30), `BOOKING_START_GRACE_MINUTES` (60), `MAX_REDISPATCH_ATTEMPTS` (3), `DISPATCH_RADIUS_METERS` (30000, admin-assign only), `SLOT_HOLD_TTL_MINUTES` (15), `PROVIDER_SERVICE_URL`, `INTERNAL_SERVICE_KEY`.

---

## F. Rating system

### F.1 Submission & calculation

| Rule | Value | Where |
|------|-------|-------|
| Who/how | customer `POST /api/reviews` with `booking_id, provider_id, service_id, subservice_id, rating, comment` | `booking-service/src/controllers/reviewController.ts` â†’ `createReview` |
| One review per booking | repository pre-check returns 400 "You have already reviewed this booking" | same |
| Which jobs count | the code does **not** verify the booking is completed at review time â€” any booking the client submits for (a completed-job gate on the client side is **UNVERIFIED**) | â€” |
| Propagation | transactional `booking.rating_outbox` row â†’ poller â†’ `POST provider /api/internal/provider/submit-rating` (idempotent via `rating_events` insert) | `reviewController.ts` L93; `ratingOutboxPoller.ts`; `internalRoutes.ts` L234 |
| Formula | **Simple running average** of all submitted ratings, `ROUND((rating_sum+new)/(rating_count+1), 2)`. No time decay, no weighting, no minimum-sample smoothing except the cold-start rule below | `internalRoutes.ts` L270-287 |
| Cold start | while total count < **5**, `average_rating` is forced to **4.50** regardless of actual ratings | same (SQL CASE) |
| Editing | no edit endpoint found | â€” |
| Removing | `DELETE /api/reviews/:id` (author or admin) deletes the review row but **does NOT reverse `rating_sum/rating_count`** â€” the average stays polluted | `reviewController.ts` â†’ `deleteReview` (verified absence) |
| Rating shown to customers | `providers.average_rating` (profile/listing reads) | â€” |
| Rating used for ranking | **not used at all** (Section B) | â€” |

### F.2 Thresholds

| Threshold | Trigger | Effect | Where |
|-----------|---------|--------|-------|
| avg < **4.0** with â‰¥5 ratings | on any new rating | `providers.status = 'blocked'` â†’ disappears from all dispatch tiers | `internalRoutes.ts` L279-282 |
| Low acceptance/ignored offers | analytics counts `unassigned_timeout/no_availability/HIGH_DEMAND_TIMEOUT` per provider; **warning is manual** (`POST /api/admin/provider-response-analytics/provider/:id/warn`) | notification only | `booking-service/src/controllers/admin/providerResponseAnalyticsController.ts` â†’ `warnProvider` |
| "Suspend for low responsiveness" admin endpoint | **stub â€” returns success but performs no DB change** | none (built but not implemented) | same file â†’ `suspendProvider` L324-333 |
| No warning-before-block tier, no priority-loss tier | none exists | â€” | verified absence |

(`HIGH_DEMAND_TIMEOUT` is only ever *read* by analytics/dashboards; no code writes it â€” legacy status.)

---

## G. QA test scenarios

| # | Scenario | Expected result (per code) |
|---|----------|---------------------------|
| 1 | Two providers equidistant (tie) at 2.1 km, Tier-1 eligible | One of them is offered the job; choice is **arbitrary and may flip run-to-run** â€” assert "one of them", never a specific one |
| 2 | No provider registered for the subservice | batch returns `provider_id: null`; booking stays `provider_searching`; at window close â†’ `no_availability` (never an offer row) + refund evaluation |
| 3 | All eligible providers reject | each rejection releases the hold and excludes that provider; **batch-path booking has provider_id written back, so no automatic next-round offer** â€” expect close at `provider_search_expires_at` as `unassigned_timeout` (**confirm the C.4 gap here**) |
| 4 | All offers expire unanswered (single-dispatch path) | 10-s cron expires each offer, releases hold, re-dispatches to the next-closest un-offered provider until pool exhausted; then `unassigned_timeout` |
| 5 | Provider toggles `is_online=false` after offer created but before accepting | accept fails 400 "You must be online to accept job requests" (`acceptJobRequest` step 1); offer still lives until expiry |
| 6 | Provider goes offline *mid-offer* while a second provider exists | second provider is not offered until the first offer expires (one-at-a-time mode) |
| 7 | Two providers accept within the same second (both had offers â€” possible only across rounds) | exactly one booking `accepted`; loser 409 `ORDER_ALREADY_TAKEN` (or `SLOT_CONFLICT` 409 with auto-rollback to `provider_searching`); DB invariant: one accepted `job_requests` per booking (index from migration 025) |
| 8 | Provider with COD breach (dues >1 day, or 7+ pending COD orders) | provider `suspended` + `cod_overdue`; excluded from all tiers and from admin-assign (reason `COD_OVERDUE`); after deposit â†’ auto-reinstate, jobs resume |
| 9 | Provider with wallet net < lead fee â‚¹100 (not free_access) | filtered from Tier 1/2; **Tier 3 still allows them** (no balance gate there) â€” verify which tier answered |
| 10 | Newly onboarded provider, zero ratings | eligible once kit `PAID+COLLECTED`, KYC verified, access ACTIVE, online & available; `average_rating` shows 4.50; wins purely on distance |
| 11 | Radius expansion | **No expansion exists**: search the next tier at the same 30 km, then Tier 3 (any distance). Verify `dispatch_settings.radiusExpansionKm` changes do nothing |
| 12 | Booking scheduled 61 min in the past hits dispatch | refused everywhere (grace guard) â€” batch skip / single returns `stale: true` |
| 13 | Address has no coordinates | dispatch silently searches around **77.5946, 12.9716** (Bengaluru) â€” a Bangalore provider can win for a Delhi booking; verify with a far-city fixture |
| 14 | Salon subservice, `required_gender=FEMALE`, only male providers nearby | single-dispatch path: no Tier1/2 match (gender filter) â†’ falls to Tier 3 which **ignores gender** â€” gender is not actually guaranteed; batch path ignores gender from the start |
| 15 | Provider already holds a booking 45 min away at same UTC day | 60-min conflict rule drops them; a booking â‰¥60 min apart survives the time rule but may still fail the calendar-block fit (travel+safety+cleanup span) |
| 16 | Accepted provider never shows (61+ min past schedule, `started_at` NULL) | timeout worker: `previous_providers` row, lead-fee refund outbox, `redispatch_count=1`, status `expired`, customer "Finding replacement provider (Attempt 1/3)"; after 4th pass â†’ `unassigned_timeout` + `MAX_REDISPATCH_EXCEEDED` refund |
| 17 | Duplicate queue crash (worker restarted mid-dispatch) | deterministic jobId `booking:dispatch:{id}:{redispatch_count}` prevents double-enqueue; duplicate offer insert hits `ux_job_requests_booking_provider` â†’ existing request returned; duplicate hold prevented by existing-hold SELECT |
| 18 | 6th rating of 2.0 pushes average 4.05 â†’ 3.7 | provider flips `blocked` immediately and vanishes from dispatch; customer profile shows blocked rating; re-verification path is admin-side (**UNVERIFIED** â€” not in dispatch code) |
| 19 | Rating deleted by admin after block | `average_rating` unchanged (accumulators not rolled back) â€” provider stays ineligible until another mechanism unblocks |
| 20 | Admin changes `distanceWeight`/`ratingWeight` sliders and re-runs dispatch | **no behavior change** â€” regression-guard the fact that the settings page is inert |
| 21 | Two bookings in one batch, different addresses | batch uses **the first booking's address** for the whole batch (`processDispatchBatch` L99) â€” second booking may be dispatched against the wrong location; file as defect if confirmed at runtime |

---

## H. Consolidated gaps & UNVERIFIED list

1. **Scoring engine + weights UI are dead code** â€” verified by repo-wide grep (only importer: `scripts/testEnterpriseDispatch.ts`). Not UNVERIFIED, verified unused.
2. **No re-dispatch trigger on rejection** â€” verified absence; practical impact depends on gap #3.
3. **Batch write-back of `provider_id` at offer time blocks the cron's `!provider_id` re-dispatch condition** â€” code-reading conclusion; **UNVERIFIED at runtime** (scenario #3).
4. **Batch first-dispatch uses first booking's address for whole batch** â€” **UNVERIFIED at runtime** (scenario #21).
5. **No per-day / concurrency caps, no radius expansion, no tier-based selection, no broadcast** â€” verified absences.
6. **Cancellation/response-time penalty columns never written** (`cancellation_count`, `response_time_seconds`) â€” verified absence of writes in dispatch code; **UNVERIFIED** whether legacy/mongo migration jobs populate them.
7. **Review deletion does not repair rating accumulators** â€” verified absence.
8. **Rating can be submitted for non-completed bookings at API level** â€” server-side completion gate not found; client behavior **UNVERIFIED**.
9. **Admin "suspend provider for low responsiveness" endpoint is a stub** and the provider-detail analytics returns mocked data ("John Electrician") â€” verified in `providerResponseAnalyticsController.ts`.
10. **`HIGH_DEMAND_TIMEOUT` never written** by any code found â€” legacy status, read-only in dashboards.
11. Tier 3 has **no ORDER BY** â€” provider order undefined (**UNVERIFIED** practical behavior); Tier 3 also skips kit/access/wallet-balance gates â€” verify whether that's intended.
12. **Insurance/training/language filters/preference-based routing: not built** â€” verified absence.
13. Lead-fee admin UI storage for `lead_fee_configs` â€” **UNVERIFIED** (table read by dispatch; no admin CRUD route located in this pass).

