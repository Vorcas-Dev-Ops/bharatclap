# Admin ID & Naming Audit

Companion to [`legacy-id-deprecation-audit.md`](./legacy-id-deprecation-audit.md).
That doc owns the *purge* plan for `legacy_mongo_id`; this one records how ids and
display names are stored, surfaced through the API, and rendered in the admin UI
today — plus the normalization applied during the admin dashboard consolidation.

Scope: users, providers, services, subservices, accessories, bookings, refunds,
payouts. Verified against schema `bharatclap_migration_test` (head = 064) and the
catalog/booking/payment service repositories.

## 1. Three coexisting id conventions

| Convention | Example columns | Who consumes it | Status |
|---|---|---|---|
| Canonical UUID | `id` on every table | New clients, FK joins, all internal APIs | Keep — the source of truth |
| Mapper alias | `_id` (= `String(id)`) | Frontend admin + older clients | Keep — emitted by every repository mapper |
| Legacy Mongo | `legacy_mongo_id` (text) | Shipped mobile apps pre-Postgres migration | Keep — purge prerequisites unmet (empty `migration.mongo_id_map`, no read telemetry); see legacy doc §4/§7 |
| Human display id | `booking_id`, `order_id`, `quote_id`, `refund_id`, `gateway_refund_id`, `payout_reference` | Admin tables + customer-facing receipts | Show these as labels; never show a raw UUID as a primary label |

Rule enforced in code: **admin tables label rows with the human id (or a stable
shortened tail when no human id column exists), and route the id lookup through
`frontend/utils/entity.ts`.** UUIDs stay internal.

Where a table has no human id column (`payment.refunds.id`, `provider.payouts.id`)
the UI shows a deterministic shortened tail (`RF` + last 6 hex, first 8 hex upper)
rather than the full UUID. That is intentional and stable, not a raw-UUID leak.

## 2. Name columns and their aliases

Canonical column → what the mapper emits → what the admin UI must render.

| Entity | Canonical column | API fields (mapper) | Admin UI helper |
|---|---|---|---|
| category | `catalog.categories.name` | `name`, `category_name` | `categoryName(x)` |
| service | `catalog.services.service_name` | `service_name`, `name` | `serviceName(x)` |
| subservice | `catalog.subservices.subservice_name` | `subservice_name`, `name` | `subServiceName(x)` |
| accessory | `catalog.accessories.name` | `name`, `title` | `accessoryName(x)` |
| option group | `catalog.subservice_option_groups.name` | `name` | render `name` |
| choice | (inside `choices` JSONB) | `label` | render `label` |
| subservice add-on | references `accessories.name` | joined `name` | `accessoryName(x)` |
| user | `auth.users.name` | `name` | render `name` |
| preparation | `catalog.service_preparations.title` | `title` | render `title` |

`entityId(x)` returns `String(x.id ?? x._id ?? '')` for any row.

## 3. Write-path verification (catalog-service)

Confirmed each create/update persists to the **canonical** column, accepting the
aliases on input so no controller change was needed:

- **Subservices** (`subServiceRepository`): `INSERT ... (service_id, subservice_name, ...)`.
  Update `fieldMap` maps `subservice_name`, `name`, `subserviceName` → `subservice_name`. ✅ canonical.
- **Accessories** (`accessoryRepository`): `create` inserts `data.title || data.name || ''`
  into the `name` column; update `fieldMap` maps both `title` and `name` → `name`.
  The read mapper re-expands to `name` **and** `title`, so the client-side `title`
  never round-trips into a wrong column. ✅ aligned server-side (no column rename).
- **Services** (`serviceRepository`): persists `service_name`; `name` accepted as alias.

No mismatches required a code change on the write path — the repositories already
normalize. The only drift risk was on the **read/display** side (hand-rolled
`a || b` fallbacks scattered across components), addressed next.

## 4. Frontend normalization applied

Introduced `frontend/utils/entity.ts` (`entityId`, `categoryName`, `serviceName`,
`subServiceName`, `accessoryName`) and replaced ad-hoc `x.id || x._id` /
`subservice_name || name` chains in the touched admin surfaces:

- `components/admin/services/ServicesManager.tsx` — all id lookups + service/subservice/category
  display + search now go through the helpers.
- `components/admin/sub-services/SubServiceModal.tsx` — `service_id` payload, add-on key/name.
- `components/admin/accessories/AccessoriesContent.tsx` — id for edit/delete/status, category
  filter key/label, accessory title/name render.
- `components/admin/refunds/RefundsContent.tsx` — row key + refund display id are now **null-safe**
  (the previous `r._id.substring(...)` threw when `_id` was absent) and routed through `entityId`.

Refunds **Pending**/**Disputes** tabs and payouts render shortened display ids and were
left as-is (reused verbatim per the consolidation plan; no raw full-UUID leak found).

## 5. Findings & disposition

| # | Finding | Severity | Disposition |
|---|---|---|---|
| 1 | `RefundsContent` crashed on rows without `_id` (`r._id.substring`) | Medium | Fixed — `entityId` + null-coalesced display id |
| 2 | Accessory UI reads `title` while column is `name` | Low | No change — repository already maps `title`↔`name`; documented |
| 3 | Three id conventions coexist across every row | Info | By design; purge tracked in legacy-id doc, prerequisites unmet |
| 4 | Duplicate `id || _id` fallbacks across admin components | Low | Consolidated behind `entity.ts` in touched files |

No DB migration and no deploy (staging still pending, per standing constraint).
