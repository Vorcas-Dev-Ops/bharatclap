-- Migration 102: busy-provider tracking staleness.
--
-- A partner who is ON A JOB (is_busy = TRUE) and stops sending location is a
-- different problem from an idle partner going quiet. The existing sweeps
-- (locationCleanupCron, reconciliationWorker) deliberately skip busy partners
-- so they can never silently drop an assignment.
--
-- That leaves a gap: a busy partner whose GPS has gone dark is invisible. This
-- migration adds the state needed to surface them WITHOUT touching the
-- assignment:
--
--   tracking_stale        — TRUE once the partner has been silent past the
--                           busy-stale threshold while on a job.
--   tracking_stale_since  — when the flag was first raised, so the admin can
--                           see how long the blackout has lasted.
--   tracking_stale_reason — WHY the partner cannot be located:
--
--                             'silent' — no position AND no heartbeat. The app
--                                        is gone (killed, crashed, no network).
--                                        This is the urgent one.
--                             'no_gps' — no position, but the app is still
--                                        heartbeating with gps: weak | off. The
--                                        partner is alive and reachable; their
--                                        device just cannot see satellites
--                                        (basement, tunnel, GPS disabled).
--
--                           These need different operator responses, so they
--                           must not share one undifferentiated "stale" label.
--
-- Neither column affects is_online, availability_status, is_busy or the booking
-- assignment. The job stays assigned; only the admin view changes.

ALTER TABLE provider.providers
    ADD COLUMN IF NOT EXISTS tracking_stale BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE provider.providers
    ADD COLUMN IF NOT EXISTS tracking_stale_since TIMESTAMPTZ;

ALTER TABLE provider.providers
    ADD COLUMN IF NOT EXISTS tracking_stale_reason TEXT;

-- The reason is only meaningful while the flag is raised, and only these two
-- values are ever written. NULL is required when the flag is clear.
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
         WHERE conname = 'chk_providers_tracking_stale_reason'
           AND conrelid = 'provider.providers'::regclass
    ) THEN
        ALTER TABLE provider.providers
            ADD CONSTRAINT chk_providers_tracking_stale_reason
            CHECK (
                (tracking_stale = FALSE AND tracking_stale_reason IS NULL)
                OR (tracking_stale = TRUE AND tracking_stale_reason IN ('silent', 'no_gps'))
            );
    END IF;
END
$$;

-- Partial index for the busy-stale sweep: only rows the sweep can ever touch.
CREATE INDEX IF NOT EXISTS ix_providers_busy_tracking_stale
    ON provider.providers (live_location_updated_at)
 WHERE is_busy = TRUE AND deleted_at IS NULL;

-- Default threshold: 3 minutes of silence while on a job.
-- Read from provider.dispatch_settings.settings.busyStaleMinutes; this seeds
-- the key so the sweep has a value on a fresh database.
UPDATE provider.dispatch_settings
   SET settings = settings || '{"busyStaleMinutes": 3}'::jsonb
 WHERE NOT (settings ? 'busyStaleMinutes');
