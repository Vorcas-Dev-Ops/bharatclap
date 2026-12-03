-- 059_recurring_plans.sql
-- BharatClap PostgreSQL Migration — Recurring plans + crash-safe run ledger
-- Owner: booking-service
--
-- A "Create Recurring Plan" schedules a full standard booking on a daily /
-- weekly / monthly cadence. Each occurrence is materialised into its own
-- booking by the recurring worker.
--
-- recurring_plans holds the schedule contract. recurring_runs is a CLAIM
-- LEDGER: a PENDING/PROCESSING row is NOT proof a booking exists — only a row
-- with status='CREATED' and a non-null booking_id is. That separation is what
-- makes the worker crash-safe: registration (advance next_run_at) is
-- decoupled from fulfilment (create the booking), so a restart re-claims the
-- unfinished run instead of either double-booking or dropping the occurrence.

BEGIN;

-- ── recurring_plans ────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS booking.recurring_plans (
    id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id                 UUID NOT NULL,               -- auth.users.id (customer)
    subservice_id           UUID NOT NULL,               -- catalog.subservices.id
    address_id              UUID NOT NULL,               -- auth.addresses.id
    frequency               VARCHAR(10) NOT NULL
                            CHECK (frequency IN ('daily', 'weekly', 'monthly')),
    -- days_of_week: 0=Sun..6=Sat. Required when weekly, forbidden otherwise.
    days_of_week            SMALLINT[],
    -- day_of_month: 1..31. Required when monthly, forbidden otherwise. A day
    -- that does not exist in a given month (31st in a 30-day month, 29/30/31
    -- in Feb) is SKIPPED for that month, never rolled forward.
    day_of_month            SMALLINT,
    time_of_day             TIME NOT NULL,
    timezone                TEXT NOT NULL DEFAULT 'Asia/Kolkata',
    start_date              DATE NOT NULL,
    end_date                DATE,
    total_occurrences       INT,
    occurrences_done        INT NOT NULL DEFAULT 0,
    payment_method          VARCHAR(20) NOT NULL DEFAULT 'cod'
                            CHECK (payment_method IN ('cod', 'online')),
    -- Price guard: if the freshly-computed occurrence price exceeds this, the
    -- run is held (SKIPPED reason='price_exceeds_authorization') for customer
    -- re-confirmation instead of auto-booking.
    max_authorized_price    NUMERIC(12,2),
    status                  VARCHAR(12) NOT NULL DEFAULT 'active'
                            CHECK (status IN ('active', 'paused', 'completed', 'cancelled')),
    next_run_at             TIMESTAMPTZ,
    last_run_at             TIMESTAMPTZ,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT recurring_plans_days_of_week_range
        CHECK (days_of_week IS NULL
               OR (array_length(days_of_week, 1) > 0
                   AND days_of_week <@ ARRAY[0,1,2,3,4,5,6]::smallint[])),
    CONSTRAINT recurring_plans_day_of_month_range
        CHECK (day_of_month IS NULL OR (day_of_month >= 1 AND day_of_month <= 31)),
    CONSTRAINT recurring_plans_weekly_shape
        CHECK (frequency <> 'weekly' OR days_of_week IS NOT NULL),
    CONSTRAINT recurring_plans_non_weekly_no_days
        CHECK (frequency = 'weekly' OR days_of_week IS NULL),
    CONSTRAINT recurring_plans_monthly_shape
        CHECK (frequency <> 'monthly' OR day_of_month IS NOT NULL),
    CONSTRAINT recurring_plans_non_monthly_no_dom
        CHECK (frequency = 'monthly' OR day_of_month IS NULL),
    CONSTRAINT recurring_plans_end_after_start
        CHECK (end_date IS NULL OR end_date >= start_date),
    CONSTRAINT recurring_plans_total_positive
        CHECK (total_occurrences IS NULL OR total_occurrences > 0),
    CONSTRAINT recurring_plans_done_within_total
        CHECK (occurrences_done <= COALESCE(total_occurrences, occurrences_done))
);

-- Due-scan index: only active plans have a next occurrence to fire.
CREATE INDEX IF NOT EXISTS ix_recurring_due
    ON booking.recurring_plans (next_run_at)
    WHERE status = 'active';

CREATE INDEX IF NOT EXISTS ix_recurring_user
    ON booking.recurring_plans (user_id);

-- ── recurring_runs (claim ledger) ──────────────────────────────────
CREATE TABLE IF NOT EXISTS booking.recurring_runs (
    id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    plan_id                 UUID NOT NULL REFERENCES booking.recurring_plans(id) ON DELETE CASCADE,
    scheduled_for           TIMESTAMPTZ NOT NULL,        -- occurrence instant in UTC
    booking_id              UUID,                        -- set only when CREATED
    status                  VARCHAR(12) NOT NULL DEFAULT 'PENDING'
                            CHECK (status IN ('PENDING', 'PROCESSING', 'CREATED', 'SKIPPED', 'FAILED')),
    reason                  TEXT,
    last_error              TEXT,
    attempt_count           INT NOT NULL DEFAULT 0,
    next_retry_at           TIMESTAMPTZ,
    locked_by               TEXT,
    locked_until            TIMESTAMPTZ,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- At most one run (and thus at most one booking) per occurrence across
-- retries, restarts and replicas. This is the duplicate-prevention guard.
CREATE UNIQUE INDEX IF NOT EXISTS uq_recurring_run_occurrence
    ON booking.recurring_runs (plan_id, scheduled_for);

-- Claim scan: PENDING/FAILED runs whose retry window has opened, ordered for
-- FOR UPDATE SKIP LOCKED.
CREATE INDEX IF NOT EXISTS ix_recurring_runs_claim
    ON booking.recurring_runs (status, next_retry_at, locked_until);

CREATE INDEX IF NOT EXISTS ix_recurring_runs_plan
    ON booking.recurring_runs (plan_id, scheduled_for DESC);

-- ── bookings: link created occurrences back to their plan ──────────
ALTER TABLE booking.bookings
    ADD COLUMN IF NOT EXISTS recurring_plan_id UUID;

CREATE INDEX IF NOT EXISTS ix_booking_recurring_plan
    ON booking.bookings (recurring_plan_id)
    WHERE recurring_plan_id IS NOT NULL;

COMMIT;
