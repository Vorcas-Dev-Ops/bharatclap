-- 046_masking_number_cooling.sql
-- Number-masking: isolate released virtual numbers with a cooling period
--
-- Closes the gap against the Number Masking guide section 6.1 / 6.4 / 9:
-- a virtual number tied to a past session must never connect unrelated
-- users in the future, so after a session is closed/cancelled the number
-- goes into a short cooling period before it can be re-allocated. The
-- allocation query (masking.repository.allocateVirtualNumber) skips any
-- active number whose released_at is within MASKING_NUMBER_COOLING_MINUTES.

ALTER TABLE masking.virtual_numbers
  ADD COLUMN IF NOT EXISTS released_at timestamptz;

COMMENT ON COLUMN masking.virtual_numbers.released_at IS
  'When the number was last released back to the pool; re-allocation is blocked during the cooling window.';

-- Support the cooling filter scan on the pool allocation path
CREATE INDEX IF NOT EXISTS ix_vn_allocatable
  ON masking.virtual_numbers (status, released_at);

-- Role grants mirror 045 (guarded for pre-012 plain-superuser dev DBs). No
-- new columns need extra privileges: released_at lives on an already-granted
-- table, so nothing to add here.
