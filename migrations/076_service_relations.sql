-- 076_service_relations.sql
-- BharatClap PostgreSQL Migration — admin-configured "related services" mapping
-- Owner: catalog-service / catalog admin
--
-- A related-service recommendation is a manual, ordered, per-service mapping.
-- Nothing here is derived at runtime: the customer-facing rail reads exactly the
-- rows an admin configured, so no recommendation is ever random or inferred.
--
--   * service_id          — the service the customer is currently viewing
--   * related_service_id  — the service offered under "You may also need"
--   * display_order       — admin-controlled ordering (ascending)
--   * is_active           — per-relationship kill switch without deleting a row
--
-- Guards:
--   * CHECK service_id <> related_service_id  — a service never recommends itself
--   * UNIQUE (service_id, related_service_id) — no duplicate pair, regardless of
--     is_active, so toggling a relationship off and adding it again is an UPDATE
--   * FKs ON DELETE CASCADE — a hard-deleted catalog service cannot orphan rows.
--     Normal catalog deletion is a soft delete (deleted_at + status='inactive'),
--     which the read path filters out instead of cascading.
--
-- Read path filters target services by (deleted_at IS NULL AND status = 'active'),
-- so an inactive service silently drops out of the rail without admin action.

BEGIN;

CREATE TABLE IF NOT EXISTS catalog.service_relations (
    id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    service_id         UUID NOT NULL REFERENCES catalog.services(id) ON DELETE CASCADE,
    related_service_id UUID NOT NULL REFERENCES catalog.services(id) ON DELETE CASCADE,
    display_order      INTEGER NOT NULL DEFAULT 0,
    is_active          BOOLEAN NOT NULL DEFAULT TRUE,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Named so this script stays re-runnable (ADD CONSTRAINT has no IF NOT EXISTS).
ALTER TABLE catalog.service_relations
    DROP CONSTRAINT IF EXISTS service_relations_no_self_check;
ALTER TABLE catalog.service_relations
    ADD CONSTRAINT service_relations_no_self_check
    CHECK (service_id <> related_service_id);

-- One row per ordered pair; duplicates are rejected by the database, not only
-- by the controller, so concurrent admin writes cannot create them either.
CREATE UNIQUE INDEX IF NOT EXISTS ux_service_relation_pair
    ON catalog.service_relations (service_id, related_service_id);

-- Customer read path: WHERE service_id = $1 AND is_active ORDER BY display_order.
CREATE INDEX IF NOT EXISTS ix_service_relations_active_order
    ON catalog.service_relations (service_id, display_order)
    WHERE is_active;

-- Reverse lookup: "which services recommend this one", and keeps the FK check
-- on related_service_id off a sequential scan when a service is hard-deleted.
CREATE INDEX IF NOT EXISTS ix_service_relations_related
    ON catalog.service_relations (related_service_id);

-- Reuse the shared updated_at trigger function from 010_updated_at_triggers.sql.
DROP TRIGGER IF EXISTS trg_updated_service_relations ON catalog.service_relations;
CREATE TRIGGER trg_updated_service_relations BEFORE UPDATE ON catalog.service_relations
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();

COMMIT;
