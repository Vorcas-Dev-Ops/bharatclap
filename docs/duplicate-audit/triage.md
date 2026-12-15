# ponytail duplicate audit — triage

Companion to `report.md` / `report.json`, which `node
scripts/audit-duplicates.mjs --out=docs/duplicate-audit/report.md
--json=docs/duplicate-audit/report.json` regenerates. The report is a listing,
not a verdict: the scanner cannot tell an accidental copy from a layer boundary,
so every hit needs a human. This file records those decisions so the next run
starts from the triage instead of re-deriving it.

Regenerate the numbers with:

```
node scripts/audit-duplicates.mjs --out=docs/duplicate-audit/report.md --json=docs/duplicate-audit/report.json
```

## Where the canonical copies live

`@bharatclap/shared` owns one definition per vocabulary, and services import it:

| module | owns |
| --- | --- |
| `auth/requireRole.ts`, `auth/adminPermissions.ts` | the admin role list and the effective-permission matrix |
| `constants/bookingStatus.ts` | booking statuses plus the named groups (`VOID`, `COMPLETED`, `PRE_ASSIGNMENT`, `RESCHEDULE_ELIGIBLE`) |
| `constants/paymentStatus.ts` | payment statuses and the resolved/open groupings |
| `constants/settlementTypes.ts` | `online` / `cod` / `provider_upi` and the alias resolver |
| `constants/collectionStatus.ts` | COD collection states |
| `constants/payoutStatus.ts` | payout + provider-settlement statuses, the transition table, the in-flight/settled/failed groupings |
| `constants/walletTransactionTypes.ts` | wallet transaction kinds |
| `constants/httpMethods.ts` | the method vocabulary the rate-limit and CORS layers read |
| `constants/gender.ts` | the two gender axes — catalog audience (`men`/`women`/`unisex`) and provider gender (`MALE`/`FEMALE`/`ANY`) — plus the normalizer |
| `constants/calendarLabels.ts` | month, weekday and peak-hour axis labels |
| `constants/addressTypes.ts` | `Home` / `Work` / `Other` |
| `constants/recurringPlans.ts` | recurring frequencies and plan actions |
| `constants/accountTypes.ts` | account subject types and OTP purposes |
| `constants/recipientTypes.ts` | notification `recipient_type` |
| `utils/corsConfig.ts` | the CORS allowlists |
| `utils/lifecycle.ts` | graceful-shutdown wiring |
| `utils/sqlList.ts` | `sqlStringList()` — the only sanctioned way to put a constant list into an `IN (...)` |
| `types/express.d.ts` | the one Express request augmentation (the six service-local copies are gone) |

`shared/tests/vocabularies.test.js` asserts the lists, the groupings and the
classifiers. It runs against `shared/dist` on purpose: every service consumes
the build, so a stale build cannot pass.

## Declared mirrors — duplicate on purpose, and checked

The frontend **cannot** import `@bharatclap/shared`: it is CommonJS with
express/pg dependencies, and the Next.js edge middleware must not bundle them.
So the frontend mirrors the vocabularies it renders, and a JSON fixture ties the
two sides together:

- `frontend/lib/labels.ts` mirrors `shared/src/constants/*`, asserted by
  `shared/tests/vocabularies.test.js` **and** `frontend/lib/labels.test.mjs`
  against `shared/tests/fixtures/vocabularies.json`.
- `frontend/config/adminRoles.ts` mirrors `shared/src/auth/`, asserted against
  `shared/tests/fixtures/admin-effective-permissions.json`.

One fixture, two consumers. When a list changes, the shared suite fails first;
the fixture is regenerated, and only then does the frontend expectation move.

The scanner reports these as duplicate data sets. Section 4 of the report lists
them separately from the open backlog, because they are contracts with a test
behind them, not accidents. They are still listed rather than hidden: a mirror
nobody looks at is how drift starts.

## Deliberately NOT merged

- **Chart weekday order.** `WEEKDAY_LABELS_MON_FIRST` and
  `WEEKDAY_LABELS_SUN_FIRST` are two constants, not one. Chart axes start on
  Monday; calendar grids and `days_of_week` indices are 0=Sunday by definition.
  Collapsing them would shift every axis by one column while still passing a
  set-equality test. The suite asserts both the equality *and* the rotation.
- **Per-screen action gates that happen to share three statuses.**
  `BookingHistory.tsx` gates *Cancel* on `pending|provider_searching|accepted`,
  `BookingDetails.tsx` gates *Re-dispatch* on the same three. The backend group
  with that membership means "reschedulable". Reusing the name across all four
  would make one screen's rule a lie about the other's, so the coincidence
  stays.
- **Status-transition tables.** `lifecycleController`'s map has one entry per
  source status; an entry that happens to contain `completed, cancelled` is not
  the `COMPLETED + VOID` group. Merging on membership rather than meaning would
  couple unrelated edges.
- **CORS prod/dev allowlists** per service: different surfaces, different
  origins. Only the *construction* is shared (`utils/corsConfig.ts`).
- **Boundary adapters.** Each service re-declares its own error response shape
  and request DTOs on purpose; that is the point of a service boundary.
- **Test fixtures** mirror production shapes by design and are excluded from the
  default scan (`--include-tests` opts back in).
- **One-off verification scripts** under `*/scripts/` share `.env` + `utf-8`
  boilerplate. Not domain data; not worth a module.

## Removed as obsolete

- Six service-local `express.d.ts` copies → the shared augmentation.
- Seven identical `loading.tsx` skeletons → one shared skeleton component.
- Inline `Intl` option objects across the frontend → `frontend/lib/format.ts`.
- Two service-local `normalizeGender()` implementations → `normalizeProviderGender()`.
- Two notification-service principal→recipient mappers → one, in the middleware
  that authenticates the principal.
- A private `new Set(['completed','service_completed'])` in
  `provider-service/src/services/providerReferralEligibility.ts` that shadowed
  the shared constant's own name.
- Five copies of `IN ('completed', 'service_completed')` in `dashboardController`
  → `sqlStringList(COMPLETED_BOOKING_STATUSES)`.
- `catalog-service/src/services/ruleEvaluationService.js` — a committed
  tsc-emitted CommonJS artifact sitting next to its `.ts` source. `allowJs` is
  off, so nothing ever compiled or imported it.
- `scripts/test-serviceability-engine.js` and five of the six
  `frontend/scripts/_codemod_*.mjs` one-shot migration scripts whose work is
  verifiably applied (`_codemod_intl_options.mjs --dry-run` reported 0 remaining
  call sites before deletion). `_codemod_a11y_basics.mjs` was kept: its 60%-done
  `<button type>` coverage means the sweep is not provably finished, and the
  script is the only way to finish it mechanically.

## Gate scripts must stay tracked

`.gitignore` blanket-ignores `*.mjs` to keep scratch out of the repo, which also
swallowed four frontend test files that `npm test` runs. They are negated now,
along with `scripts/audit-duplicates.mjs` itself. See the comment block at
`.gitignore:215`; the short version is that a gitignored gate cannot run in a
fresh checkout, and the tempting fix is then to delete the failing step.

## Reading the current numbers

- **Duplicate files: 0.**
- **Duplicate blocks** are dominated by sub-8-line-normalized-window coincidences
  in JSX and by genuinely similar per-service route/middleware scaffolding. Work
  the list top-down by block length; anything under ~12 lines is usually a
  framework idiom, not a copy.
- **Duplicate data sets** are the backlog that still needs judgement. Triage them
  the way the entries above were triaged: confirm the two sites mean the same
  thing before you merge them.
