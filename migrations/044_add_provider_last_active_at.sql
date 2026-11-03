-- 044_add_provider_last_active_at.sql
-- Add last_active_at column to provider.providers table for tracking active provider heartbeats and stale location cleanup

ALTER TABLE provider.providers ADD COLUMN IF NOT EXISTS last_active_at TIMESTAMPTZ DEFAULT NOW();
CREATE INDEX IF NOT EXISTS ix_provider_last_active_at ON provider.providers (last_active_at) WHERE is_online = TRUE;

