# Catalog & Pricing redesign — corrected design pack

Status: IMPLEMENTED (2026-11-17) — migration 064 applied to the local test DB;
code shipped behind the unreleased-feature policy (see §6/§7).
Date: 2026-11-17
Owner decisions (2026-11-17) recorded in §4; SQL re-verified against the live
`bharatclap_migration_test` schema and the actual `pricingEngine` code — see §5.
Supersedes: the draft class diagram reviewed in the release-audit follow-up.

This pack contains three mutually consistent artifacts:

1. [Corrected UML class diagram](#1-corrected-uml-class-diagram) — aligned with the real
   `catalog` schema and the existing `pricingEngine` plugin pipeline.
2. [Architecture & database design](#2-architecture--database-design) — including the
   proposed migration `064_catalog_pricing_model.sql` and its rollback.
3. [Implementation-ready Antigravity prompt](#3-implementation-ready-antigravity-prompt).

---

## 0. Ground truth this design must respect (verified in code)

| Fact | Where |
|---|---|
| Catalog hierarchy is **three levels**: `categories → services → subservices` | `migrations/002_catalog.sql` |
| Bookings reference **`subservice_id`** (not service, not category) | `booking.bookings.subservice_id`, `getCatalogBatch` |
| Subservice already owns normalized children: `subservice_variants`, `subservice_packages`, `package_variants`, `service_preparations`, `accessories` | `002_catalog.sql` |
| Pricing today = flat `base_price`/`duration` on subservice **plus a rule-plugin pipeline** over a context: `TIME_SLOT, MEMBERSHIP, COUPON, SURGE, HOLIDAY, TAX` | `booking-service/src/services/pricingEngine/types.ts` (`PricingContext`, `RuleEvaluationResult`, `IPricingRulePlugin`) |
| `time_slot_rules` are **surcharges on fixed prices**, not per-hour billing — they are NOT a pricing model | `catalog.time_slot_rules` |
| Package/variant/add-on selection is computed **client-side** today | `frontend/components/beauty/BeautyCatalogPage.tsx` |
| Quote snapshots are **already persisted**: `booking.pricing_quotes.pricing_breakdown` (JSONB) stores `items` + `pricingSnapshot{appliedRules, explainabilityTrace}`; booking creation re-verifies expiry and item set against the stored quote | `pricingQuoteRepository.ts`, `bookingCreationService.ts` |
| `calculateQuote` today takes the base price **from the caller** (`items[].price`) — it does not resolve catalog prices itself; the quote HMAC signs only `subtotal/final_total/slot_charge/items` | `pricingEngine/index.ts` (`calculateQuote`, `generateHMAC`) |
| `accessories` rows carry `price/status/currency` but **no duration** semantics | live schema check, `catalog.accessories` |
| Amendment / recurring flows consume an explainable computed price (`computed_price`, quote lines) | `recurring_runs`, `booking_amendments` |
| Migration ledger `migration.schema_migrations` with SHA-256 checksums; head is 063 | `migrations/runner.ts` |

Design consequences carried through everything below:

- **Item pricing** (what the service itself costs) and **contextual pricing** (what the
  situation adds/removes) stay separate lanes.
- `CatalogService`-style tree/search is a **repository facade**, not a catalog node.
- Shared entities (`AddOn`/accessories, coupons, memberships) are **not** composed
  (owned) by a pricing model; only subservice-scoped rows are.
- Every quote must remain explainable (`lines`) because approval flows depend on it.

---

## 1. Corrected UML class diagram

Rendered with Mermaid (classDiagram). Notation notes after the diagram.

```mermaid
classDiagram
    direction TB

    %% ── Catalog domain tree (3 real levels) ─────────────────────────
    class CatalogNode {
        <<interface>>
        +id() String
        +title() String
    }

    class Category {
        -id: UUID
        -name: String
        -children: List~CatalogNode~
        +children() List~CatalogNode~
    }

    class Service {
        -id: UUID
        -categoryId: UUID
        -serviceName: String
        -children: List~Subservice~
        +children() List~Subservice~
    }

    class Subservice {
        -id: UUID
        -serviceId: UUID
        -name: String
        -pricingModel: PricingModel
        +quote(sel: ItemSelection, ctx: PricingContext) ItemQuote
    }

    CatalogNode <|.. Category : implements
    CatalogNode <|.. Service : implements
    CatalogNode <|.. Subservice : implements
    Category "1" *-- "0..*" CatalogNode : contains
    Service "1" *-- "1..*" Subservice : offers

    %% ── Repository facade (port — NOT a node) ───────────────────────
    class CatalogRepository {
        <<interface>>
        +getTree() CatalogTree
        +getService(id: UUID) Service
        +getSubservice(id: UUID) Subservice
        +search(text: String) List~Subservice~
    }
    CatalogRepository ..> Category : reads
    CatalogRepository ..> Subservice : reads

    %% ── Item pricing lane (shape of the item price) ─────────────────
    class PricingModel {
        <<interface>>
        +baseQuote(sel: ItemSelection) QuoteLines
        +supportsSelection(sel: ItemSelection) boolean
        +totalDuration(sel: ItemSelection) int
    }

    class FixedPackagePricing {
        -variants: Map~Id,ServiceVariant~
        -addOns: Set~AddOnRef~
        -optionGroups: List~OptionGroup~
    }

    class TimeBlockPricing {
        -ratePerHour: Money
        -minMinutes: int
        -maxMinutes: int
        -stepMinutes: int
    }

    PricingModel <|.. FixedPackagePricing : implements
    PricingModel <|.. TimeBlockPricing : implements
    Subservice "1" *-- "1" PricingModel : configured by
    Subservice ..> CatalogRepository : loaded via

    %% composition only where the row dies with the subservice
    FixedPackagePricing "1" *-- "1..*" ServiceVariant : owns
    FixedPackagePricing "1" *-- "0..*" OptionGroup : owns
    %% shared catalog entity — aggregation, not composition
    FixedPackagePricing "1" o-- "0..*" AddOn : references

    %% ── Contextual pricing lane (what the situation changes) ────────
    class PricingContext {
        <<value>>
        -userId: UUID
        -timeSlot: String
        -scheduledDate: Date
        -city: String
        -couponCode: String
    }

    class PricingRulePlugin {
        <<interface>>
        +name() String
        +priority() int
        +evaluate(ctx: PricingContext, currentTotal: Money) RuleDelta
    }

    class TimeSlotRule
    class MembershipRule
    class CouponRule
    class SurgeRule
    class HolidayRule
    class TaxRule

    PricingRulePlugin <|.. TimeSlotRule
    PricingRulePlugin <|.. MembershipRule
    PricingRulePlugin <|.. CouponRule
    PricingRulePlugin <|.. SurgeRule
    PricingRulePlugin <|.. HolidayRule
    PricingRulePlugin <|.. TaxRule

    class PricingPipeline {
        -rules: List~PricingRulePlugin~
        +apply(base: Money, ctx: PricingContext) List~RuleDelta~
    }
    PricingPipeline "1" *-- "0..*" PricingRulePlugin : ordered chain
    Subservice ..> PricingPipeline : quote() passes through

    %% ── Selection & explainable quote (approval-flow contract) ──────
    class ItemSelection {
        <<value>>
        -variantId: Id?
        -addOnIds: Set~Id~
        -options: Map~Group,Choice~
        -requestedMinutes: int?
    }

    class QuoteLine {
        <<value>>
        -label: String
        -amount: Money
        -source: LineSource
    }

    class ItemQuote {
        <<value>>
        -price: Money
        -durationMinutes: int
        -lines: List~QuoteLine~
    }

    class LineSource {
        <<enumeration>>
        VARIANT, ADDON, OPTION, TIME_BLOCK,
        TIME_SLOT_SURCHARGE, COUPON, MEMBERSHIP,
        SURGE, HOLIDAY, TAX
    }

    Subservice ..> ItemSelection : quote(sel)
    PricingModel ..> ItemSelection : reads
    PricingModel ..> QuoteLine : emits base lines
    PricingPipeline ..> QuoteLine : emits adjustment lines
    ItemQuote "1" *-- "1..*" QuoteLine : explained by
    QuoteLine "1" --> "1" LineSource : tagged
```

### Notation decisions (the fixes from the review)

| Old diagram | Corrected here | Why |
|---|---|---|
| Diamond on the `CatalogNode` end | Composition diamond on `Category`/`Service` (the whole) | Ownership arrow points at the owner |
| `Category → CatalogService` dashed | `Category *-- CatalogNode`, `Service *-- Subservice` | Realized hierarchy = 3 DB levels; bookings key on subservice |
| `CatalogService` in the inheritance lane | `CatalogRepository` port, outside the tree | Facade/API is not domain data |
| `Service → pricingModel` dashed dependency | Solid association `Subservice *-- PricingModel` | It is a persisted attribute, not a transient dependency |
| `AddOn` composed by pricing | `o--` aggregation (`AddOnRef`) | Accessories are shared catalog rows; composition would duplicate/delete them per model |
| `quote(sel)` only | `baseQuote(sel)` (item lane) + `PricingPipeline.apply` (context lane), merged into `ItemQuote.lines` | Matches the live `IPricingRulePlugin` engine; keeps coupons/surge/tax expressible |
| `ItemQuote.lines` untyped | `QuoteLine { label, amount, source: LineSource }` | Explainability is a hard requirement for price-approval, amendment quotes and reconciliation |
| `«record»` classes with mutators (`add(node)`, `children: List`) | All selection/quote classes are immutable `<<value>>`; tree classes expose read-only views | Records must not carry mutators |
| `durationMinutes` on `ItemSelection` | Duration lives on the **variant/task** and `TimeBlockPricing.requestedMinutes` only | One source of truth; selection never stores derived duration |
| `requiredSkill: Skill`, `fulfilments`, `TaskTemplate`, `supports(mode)` | **Out of scope** for this iteration | No tables, no code paths exist for them; re-introduce with their own migration when the provider-capability feature is specced |

---

## 2. Architecture & database design

### 2.1 The two pricing lanes (runtime contract)

```
ItemSelection ──▶ Subservice.quote(sel, ctx)
                    │
                    ├─ 1. PricingModel.baseQuote(sel)      → base QuoteLines (VARIANT/ADDON/OPTION/TIME_BLOCK)
                    ├─ 2. PricingPipeline.apply(base, ctx) → adjustment QuoteLines (COUPON/SURGE/TAX/…)
                    └─ 3. ItemQuote { price, duration, lines }   (immutable, explainable)
```

- Step 1 is **catalog data** (owned by catalog-service).
- Step 2 is **situation** (owned by booking-service `pricingEngine`, rules stay in their
  existing tables: `time_slot_rules`, `coupons`, `memberships`, `offers`, `platform_settings` tax).
- Step 3 replaces today's flat `calculateQuote().final_total` contract **additively**:
  `final_total` stays; `lines[]` is added. Existing consumers (recurring
  `computed_price`, extend quotes, `feeShadowValidator`, reconciliation SQL) keep working.
- **Snapshot-at-quote already exists**: `pricing_breakdown` is written when the quote
  is issued and re-checked at booking creation, so "recalculating a historical booking
  must not change its original quote" is satisfied by adding `lines[]` **into the same
  JSONB breakdown** — no new table, no new column.
- **Two engine caveats the implementation must respect** (verified in code):
  1. Today the base price arrives via `context.items[].price` from the caller. For
     `time_block` subservices the engine must resolve the base **server-side** from the
     subservice's `pricing_config` (via `getCatalogBatch`, already imported) and never
     trust a client-supplied price for them. The `fixed_package` trust path stays
     byte-identical to avoid regressions (tightening it globally is a separate,
     shadow-tested follow-up).
  2. `generateHMAC` signs a fixed field set. `lines[]` must be added **outside** the
     signed payload (or the payload versioned explicitly), otherwise every existing
     quote verification breaks.

### 2.2 Schema changes — additive, back-compatible

New columns only; no renames, no drops. Default `'fixed_package'` reproduces today's
behavior exactly, so the migration is safe to apply before any code ships.

```sql
-- 064_catalog_pricing_model.sql
-- BharatClap PostgreSQL Migration — item-pricing model on subservices
-- Owner: catalog-service / booking pricing owner
--
-- Adds a per-subservice pricing-model discriminator + JSONB config so
-- TimeBlockPricing (hourly jobs) can exist alongside the current flat
-- base_price model. Additive only: default 'fixed_package' + empty config
-- reproduces today's behaviour byte-for-byte.

BEGIN;

ALTER TABLE catalog.subservices
    ADD COLUMN IF NOT EXISTS pricing_model_type TEXT NOT NULL DEFAULT 'fixed_package'
        CHECK (pricing_model_type IN ('fixed_package', 'time_block')),
    ADD COLUMN IF NOT EXISTS pricing_config JSONB NOT NULL DEFAULT '{}'::jsonb;

-- Shape guard: a time_block subservice must carry a valid config; fixed_package
-- keeps using base_price/duration columns as before.
ALTER TABLE catalog.subservices
    ADD CONSTRAINT subservices_time_block_config_check
    CHECK (
        pricing_model_type <> 'time_block'
        OR (
            jsonb_typeof(pricing_config -> 'rate_per_hour') = 'number'
            AND (pricing_config ->> 'rate_per_hour')::numeric > 0
            AND jsonb_typeof(pricing_config -> 'min_minutes') = 'number'
            AND jsonb_typeof(pricing_config -> 'max_minutes') = 'number'
            AND (pricing_config ->> 'min_minutes')::numeric <= (pricing_config ->> 'max_minutes')::numeric
        )
    );

-- Option groups (choices like "oil type", "mode") — subservice-scoped, owned.
CREATE TABLE IF NOT EXISTS catalog.subservice_option_groups (
    id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    subservice_id  UUID NOT NULL REFERENCES catalog.subservices(id) ON DELETE CASCADE,
    name           TEXT NOT NULL,
    required       BOOLEAN NOT NULL DEFAULT TRUE,
    choices        JSONB NOT NULL DEFAULT '[]'::jsonb,  -- [{id,label,price_delta,extra_minutes}]
    sort_order     INTEGER NOT NULL DEFAULT 0,
    UNIQUE (subservice_id, name)
);

-- Add-on references: reuse catalog.accessories as the shared AddOn entity;
-- this join table lets a subservice reference a subset (aggregation, not copies).
-- NOTE (verified): accessories have price/status but NO duration semantics, so
-- the per-reference selection delta (extra minutes) lives on the join row.
CREATE TABLE IF NOT EXISTS catalog.subservice_addons (
    subservice_id  UUID NOT NULL REFERENCES catalog.subservices(id) ON DELETE CASCADE,
    accessory_id   UUID NOT NULL REFERENCES catalog.accessories(id),
    extra_minutes  INTEGER NOT NULL DEFAULT 0 CHECK (extra_minutes >= 0),
    sort_order     INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (subservice_id, accessory_id)
);

COMMIT;
```

Rollback (`migrations/test/rollback_064_catalog_pricing_model.sql`, CI/manual only):

```sql
BEGIN;
DROP TABLE IF EXISTS catalog.subservice_addons;
DROP TABLE IF EXISTS catalog.subservice_option_groups;
ALTER TABLE catalog.subservices
    DROP CONSTRAINT IF EXISTS subservices_time_block_config_check;
ALTER TABLE catalog.subservices
    DROP COLUMN IF EXISTS pricing_config,
    DROP COLUMN IF EXISTS pricing_model_type;
COMMIT;
```

### 2.3 Entity → table mapping

| Diagram class | Storage | Ownership |
|---|---|---|
| `Category`, `Service`, `Subservice` | `catalog.categories`, `catalog.services`, `catalog.subservices` (unchanged) | — |
| `PricingModel` discriminator + config | `subservices.pricing_model_type` + `subservices.pricing_config` (JSONB) | composed (column of the subservice) |
| `ServiceVariant` | `catalog.subservice_variants`, `subservice_packages`, `package_variants` (already normalized) | owned |
| `OptionGroup` | **new** `catalog.subservice_option_groups` | owned (CASCADE) |
| `AddOn` | existing `catalog.accessories` (price ✓, availability ✓, duration ✗ — supplied by the join row) | **shared** — referenced via new `catalog.subservice_addons` (with `extra_minutes`) |
| `TimeBlockPricing` params | `pricing_config` JSONB (guarded by CHECK) | composed |
| `PricingRulePlugin` rules | existing `time_slot_rules`, `coupons`, `memberships`, `offers`, `platform_settings` | unchanged (booking-service reads) |
| `ItemQuote` | **already persisted** — `booking.pricing_quotes.pricing_breakdown` JSONB snapshot (verified); `lines[]` joins `items`/`pricingSnapshot` inside the same breakdown, no schema change | — |

JSONB-vs-table decision rule used above: **rows that admins filter/join get tables**
(option groups, add-on refs, variants); **opaque model parameters that are only read
whole by the engine get JSONB** (`pricing_config`).

### 2.4 Service touchpoints

| Component | Change |
|---|---|
| **catalog-service** | CRUD for `pricing_model_type`/`pricing_config` (admin), option-group and add-on-reference endpoints; include both new columns + joined option groups in the `/api/batch` response used by `getCatalogBatch`. |
| **booking-service `pricingEngine`** | New step 0 for **`time_block` only**: resolve base server-side from the subservice's `pricing_config` via `getCatalogBatch` — `rate_per_hour × clamp(round(sel.minutes, step), min, max)`; client-supplied prices are ignored for these items. `fixed_package` keeps the current path byte-for-byte. Then run the existing plugin chain unchanged. Add `lines[]` to the quote result **outside** the HMAC-signed field set. |
| **frontend** | `BeautyCatalogPage` package/variant/add-on math moves server-side progressively: call the quote endpoint instead of recomputing; `BookingCustomerAmendments`/recurring flows unchanged (they already render server prices). |
| **provider-service / dispatch** | None. Duration comes from `ItemQuote.durationMinutes`, same as today. |
| **admin** | Pricing-model picker on the subservice editor (fixed package vs hourly + config form). |

### 2.5 Rollout & safety

1. Apply 064 (dormant — default reproduces current behavior).
2. Ship catalog-service batch-response fields + pricingEngine model-resolution with a
   shadow comparison (reuse the `feeShadowValidator` pattern: log divergence between old
   and new base computation for `fixed_package` subservices; must be zero).
3. Flip the first `time_block` subservice in staging only, after E2E.
4. No feature is released until the existing staging gate (payment round-trips,
   concurrency, six-surface E2E) passes — this doc does not change that decision.

Ledger note: 064 must be applied through `migrations/runner.ts` (or psql + ledger insert
with SHA-256, same as 063), and a rollback round-trip rehearsal on the test DB is
mandatory before staging.

---

## 3. Implementation-ready Antigravity prompt

> Copy the block below as-is. It is self-contained and encodes the repo's conventions.

```text
Repo: E:\vorcas\sumanth\bharatclap (Express/TS microservices, shared Postgres
"bharatclap_migration_test", migration ledger migration.schema_migrations with
SHA-256 checksums; head is 063) plus Flutter apps in E:\vorcas\sumanth\bharatclapapp.

Task: implement the catalog item-pricing redesign exactly as specified in
docs/catalog-pricing-redesign.md (read it first; it is the source of truth —
do not invent a different model).

Scope, in this order:

1. Migration 064_catalog_pricing_model.sql
   - Copy the SQL from §2.2 verbatim (additive: subservices.pricing_model_type
     + pricing_config JSONB with CHECK guard, catalog.subservice_option_groups,
     catalog.subservice_addons).
   - Apply via migrations/runner.ts; if the runner aborts on pre-existing
     checksum drift (known: 045, 050), apply with psql -v ON_ERROR_STOP=1 and
     insert the ledger row with the file's SHA-256 (Get-FileHash), ON CONFLICT
     DO UPDATE — same procedure used for 063.
   - Create migrations/test/rollback_064_catalog_pricing_model.sql (§2.2) and
     run the full rollback round-trip on the test DB, mirroring
     migrations/test/rollback_verify_063.sql. Keep the DB at the applied state.

2. catalog-service
   - Accept/validate pricing_model_type + pricing_config on the subservice
     create/update admin endpoints (validate the same shape as the DB CHECK;
     reject time_block without valid config).
   - CRUD for option groups and add-on references (subservice-scoped; add-ons
     reference existing catalog.accessories ids, with the per-reference
     extra_minutes delta stored on catalog.subservice_addons).
   - Extend the internal POST /api/batch response: every subservice row now
     carries pricing_model_type, pricing_config, option_groups[], addons[].
     Do not change existing field names.

3. booking-service pricingEngine (src/services/pricingEngine)
   - Model resolution as step 0, applied to time_block items ONLY:
       fixed_package -> existing path untouched; output must be byte-identical
                        (client-supplied items[].price still honored, same as
                        today — do NOT tighten this in this iteration).
       time_block    -> resolve base SERVER-SIDE from the subservice's
                        pricing_config via getCatalogBatch (never trust a
                        client price for these items): rate_per_hour * minutes,
                        minutes rounded up to stepMinutes, clamped to
                        [min_minutes, max_minutes]; missing requestedMinutes
                        -> min_minutes.
   - Keep the existing IPricingRulePlugin chain (TIME_SLOT, MEMBERSHIP,
     COUPON, SURGE, HOLIDAY, TAX) running on top of the resolved base, with
     unchanged priorities.
   - Add lines[] to the quote result: one line per base component and per
     RuleEvaluationResult, tagged with the LineSource enum from the doc.
     final_total stays exactly as today (additive only).
   - CRITICAL: generateHMAC signs a fixed field set (subtotal, final_total,
     slot_charge, items). Do NOT add lines to the signed payload — emit them
     as an extra unsigned field, or every existing quote verification breaks.
   - Persistence: lines are stored inside booking.pricing_quotes
     .pricing_breakdown JSONB alongside items/pricingSnapshot (the snapshot
     mechanism already exists — quote re-verification in
     bookingCreationService.ts must keep passing unchanged).

4. Tests (jest, follow existing harness style — mock getDb/withTransaction at
   module boundaries, capture SQL):
   - time_block quote math: step rounding, min/max clamp, missing minutes.
   - fixed_package regression: identical final_total to the old engine for a
     sample matrix of subservices/coupons/surge (shadow-equality test).
   - batch response contract includes the new fields.
   - migration 064 rollback round-trip evidence in the final report.

Hard constraints:
- Do NOT deploy anything, do NOT touch docker-compose or cloudflare tunnels.
- Do NOT modify migrations 001–063 or their ledger rows.
- Do NOT change booking/payment/refund flow behavior — recurring
  computed_price, amendment deltas and settlement must keep passing their
  current suites (booking-service 212 tests, payment-service 25 tests).
- Gate before "done": npx jest green in booking-service + payment-service,
  tsc --noEmit exit 0 in catalog-service, booking-service, payment-service,
  frontend; report exact counts.

Deliver in the final message: changed-file list, contract summary (batch
response + quote lines shape), test/tsc evidence, migration ledger state.
```

---

## 4. Owner decisions (resolved 2026-11-17)

1. **Hourly rate provider override?** — **No, not initially.** `time_block` rates are
   platform-configured on the subservice only. Quotes stay consistent and providers
   cannot reprice customers independently. (Matches the design as drawn; no change.)
2. **Reuse `catalog.accessories` as AddOn?** — **Yes, conditionally.** Verified: accessories
   carry `price`, `currency`, `status` (availability) — compatible. They have **no duration
   semantics**, so the add-on's extra-time delta lives on the reference join
   (`subservice_addons.extra_minutes`), not on the accessory itself. Add-ons whose
   semantics don't fit accessories stay out; do not force them.
3. **Persist quote `lines[]`?** — **Yes, as a booking-time snapshot.** Verified: this
   architecture already exists (`pricing_quotes.pricing_breakdown` JSONB, re-checked at
   booking creation), so `lines[]` rides the same breakdown — no new schema. Historical
   quotes are immutable by construction; recalculation never rewrites them.

Backward-compatibility safeguard (owner-mandated, encoded in §2.2 and the prompt):
migration 064 is additive only, defaults to `fixed_package`, and existing fixed-package
services must produce exactly the same prices and durations as before — enforced by the
shadow-equality test in step 4 of the prompt.

## 5. Verification performed before approval (2026-11-17)

| Check | Result |
|---|---|
| `catalog.subservices` columns | `pricing_model_type`/`pricing_config` absent → 064 is purely additive ✓. `base_price`/`duration` are NULLABLE (intentional — `has_packages` subservices price via package rows), so 064 deliberately does **not** add a "fixed_package requires base_price" CHECK. |
| `catalog.accessories` columns | `id, name, description, price, currency, category_id, image, status` — no duration → join-row `extra_minutes` added to 064 (§2.2). |
| `booking.pricing_quotes` | `pricing_breakdown JSONB NOT NULL`, `quote_id UNIQUE`, expiry re-check in `bookingCreationService.ts` → owner decision 3 needs **no schema change**. |
| `pricingEngine/index.ts` | Base price is caller-supplied (`items[].price`); HMAC signs only `subtotal/final_total/slot_charge/items` → two caveats added to §2.1 and the prompt (server-side resolution for time_block; lines outside the signed payload). |
| Migration ledger | Head still 063 at approval time; 064 applied afterwards — see §7. |

## 6. Post-approval schema re-check (implementation-time findings)

| Check | Result |
|---|---|
| `catalog.accessories` live columns | Confirmed `price`/`status` present, **no duration column** — the 064 join-row `extra_minutes` delta is required, as designed. |
| 064 additive/backward-compat | `pricing_model_type` has DEFAULT 'fixed_package', `pricing_config` DEFAULT '{}' — all 180 existing seed rows map to fixed_package unchanged. |
| CHECK re-runnability | `ADD CONSTRAINT` has no IF NOT EXISTS — 064 uses drop+add for both guards, making the script safely re-runnable. |
| `subservices.tax_regime` | Pre-existing NOT NULL **without default** and not populated by `SubServiceRepository.create` — unrelated to 064 but blocks scratch-row inserts; `create` now passes it through when supplied (no implicit business default added). Flagged for separate triage. |

## 7. Implementation status (2026-11-17)

Applied locally; nothing deployed. Features remain unreleased per the standing audit policy.

| Artifact | Status | Evidence |
|---|---|---|
| `migrations/064_catalog_pricing_model.sql` | Applied + ledgered (checksum 864b6dd1cd58) | Runner aborted on the known pre-existing 045/050 checksum drift → documented psql fallback used. |
| `migrations/test/rollback_064_catalog_pricing_model.sql` + `rollback_verify_064.sql` | Round-trip verified | rollback → assert gone → re-apply → assert back (columns, both tables, both CHECKs) → ledger checksum refreshed. |
| catalog-service subservice CRUD | pricing_model_type/pricing_config/option_groups/addons accepted, validated, persisted; replace-all semantics match variants/packages | tsc exit 0; live-DB smoke script (see below). |
| catalog-service pricing CRUD routes | `GET/PUT /:id/pricing`, `GET/POST /:id/option-groups`, `PUT/DELETE /:id/option-groups/:groupId`, `GET/POST /:id/addons`, `PUT/DELETE /:id/addons/:accessoryId` — admin-only | Route ordering verified: plural sub-segments never collide with `GET /:id`. |
| `/api/batch` contract | `subservices[]` now carries pricing_model_type, pricing_config, option_groups (with normalized choices), addons (with accessory price/status snapshot) | Smoke: findByIds round-trips all four fields on live rows. |
| booking pricingEngine step 0 | time_block resolved server-side (ceil(rate*min/60), clamped, option/addon deltas); fixed_package path untouched and catalog is not even queried for it | jest: fixed_package HMAC byte-identical to the legacy payload contract. |
| `lines[]` on quotes | Emitted into `pricing_breakdown` via existing quote persistence; **excluded from the HMAC payload** (signature contract unchanged) | jest: signature recomputed over {subtotal, final_total, slot_charge, items} matches. |
| Regression gate | booking jest 220/220 (13 suites, +8 new), payment jest 25/25, tsc exit 0: catalog/booking/payment/frontend, catalog live-DB smoke 7/7 | `catalog-service/scripts/test-subservice-pricing.ts` is the durable catalog-side test (no jest harness in that service). |

Not yet done (deliberately, pending staging per the audit policy): frontend/Flutter selection UI for option groups and add-ons, admin pricing-config screen, and a live end-to-end time_block booking against a configured subservice.
