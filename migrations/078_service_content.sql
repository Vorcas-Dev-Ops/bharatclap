-- BharatClap PostgreSQL Migration — admin-authored service detail content
-- Owner: catalog-service / catalog admin
--
-- The customer-facing service sheet ("Threading" in the Urban-Company sense) is
-- one parent service plus its sub-services as bookable plans. Everything around
-- those plans — the "How it works" walkthrough, "Aftercare tips" and the FAQ —
-- is editorial: it is written by an admin and read verbatim by the app. Nothing
-- here is derived, summarised or invented at runtime, so a section with no rows
-- stays hidden instead of falling back to boilerplate.
--
-- All three tables hang off catalog.services (not catalog.subservices) because
-- the sheet describes the service as a whole; its plans are the sub-services.
-- That also means an admin writes the walkthrough once, not once per variant.
--
-- Columns:
--   * service_id      — the service this content belongs to
--   * display_order   — admin-controlled ordering (ascending)
--   * is_active       — per-row kill switch, so a draft can exist unpublished
--
-- Guards:
--   * FKs ON DELETE CASCADE — a hard-deleted catalog service cannot orphan rows.
--     Normal catalog deletion is a soft delete (deleted_at + status='inactive'),
--     which the read path filters out instead of cascading.
--   * NOT NULL on the field a row is meaningless without (title / tip / question
--     / answer), so an empty row cannot be saved past the API by accident.
--   * CHECK display_order >= 0 — the admin UI sends positional indexes.
--
-- Read path returns only is_active rows for services that are themselves live,
-- ordered by display_order, so an unpublished row is invisible, not placeholder.

BEGIN;

-- ── "How it works" — the numbered walkthrough, each step may carry an image ──
CREATE TABLE IF NOT EXISTS catalog.service_steps (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    service_id    UUID NOT NULL REFERENCES catalog.services(id) ON DELETE CASCADE,
    title         TEXT NOT NULL,
    description   TEXT,
    image         TEXT,
    display_order INTEGER NOT NULL DEFAULT 0,
    is_active     BOOLEAN NOT NULL DEFAULT TRUE,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ── "Aftercare tips" — short advice shown after the service ─────────────────
CREATE TABLE IF NOT EXISTS catalog.service_aftercare_tips (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    service_id    UUID NOT NULL REFERENCES catalog.services(id) ON DELETE CASCADE,
    title         TEXT,
    tip           TEXT NOT NULL,
    display_order INTEGER NOT NULL DEFAULT 0,
    is_active     BOOLEAN NOT NULL DEFAULT TRUE,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ── FAQ — question and answer pairs, rendered as an accordion ───────────────
CREATE TABLE IF NOT EXISTS catalog.service_faqs (
    id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    service_id    UUID NOT NULL REFERENCES catalog.services(id) ON DELETE CASCADE,
    question      TEXT NOT NULL,
    answer        TEXT NOT NULL,
    display_order INTEGER NOT NULL DEFAULT 0,
    is_active     BOOLEAN NOT NULL DEFAULT TRUE,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Named and dropped first so this script stays re-runnable (ADD CONSTRAINT has
-- no IF NOT EXISTS).
ALTER TABLE catalog.service_steps
    DROP CONSTRAINT IF EXISTS service_steps_order_check;
ALTER TABLE catalog.service_steps
    ADD CONSTRAINT service_steps_order_check CHECK (display_order >= 0);

ALTER TABLE catalog.service_aftercare_tips
    DROP CONSTRAINT IF EXISTS service_aftercare_tips_order_check;
ALTER TABLE catalog.service_aftercare_tips
    ADD CONSTRAINT service_aftercare_tips_order_check CHECK (display_order >= 0);

ALTER TABLE catalog.service_faqs
    DROP CONSTRAINT IF EXISTS service_faqs_order_check;
ALTER TABLE catalog.service_faqs
    ADD CONSTRAINT service_faqs_order_check CHECK (display_order >= 0);

-- Customer read path: WHERE service_id = $1 AND is_active ORDER BY display_order.
CREATE INDEX IF NOT EXISTS ix_service_steps_active_order
    ON catalog.service_steps (service_id, display_order)
    WHERE is_active;

CREATE INDEX IF NOT EXISTS ix_service_aftercare_active_order
    ON catalog.service_aftercare_tips (service_id, display_order)
    WHERE is_active;

CREATE INDEX IF NOT EXISTS ix_service_faqs_active_order
    ON catalog.service_faqs (service_id, display_order)
    WHERE is_active;

-- Reuse the shared updated_at trigger function from 010_updated_at_triggers.sql.
DROP TRIGGER IF EXISTS trg_updated_service_steps ON catalog.service_steps;
CREATE TRIGGER trg_updated_service_steps BEFORE UPDATE ON catalog.service_steps
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();

DROP TRIGGER IF EXISTS trg_updated_service_aftercare_tips ON catalog.service_aftercare_tips;
CREATE TRIGGER trg_updated_service_aftercare_tips BEFORE UPDATE ON catalog.service_aftercare_tips
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();

DROP TRIGGER IF EXISTS trg_updated_service_faqs ON catalog.service_faqs;
CREATE TRIGGER trg_updated_service_faqs BEFORE UPDATE ON catalog.service_faqs
    FOR EACH ROW EXECUTE FUNCTION set_updated_at();

COMMIT;
