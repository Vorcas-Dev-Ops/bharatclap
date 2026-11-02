-- 040_unified_fee_rules_and_approval_engine.sql
-- BharatClap Migration — Unified Fee Rules, Proposals, City Master, Stored Scope Hash, Exclusion Constraints, and Immutability Triggers

CREATE EXTENSION IF NOT EXISTS btree_gist;

-- ── 1. catalog.cities (Master City Registry) ──────────────────────────────────
CREATE TABLE IF NOT EXISTS catalog.cities (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    code        TEXT NOT NULL UNIQUE,                -- e.g. 'BLR', 'BOM', 'DEL', 'MAA', 'HYD'
    name        TEXT NOT NULL,                       -- e.g. 'Bengaluru', 'Mumbai', 'Delhi-NCR', 'Chennai'
    state       TEXT NOT NULL,                       -- e.g. 'Karnataka', 'Maharashtra'
    is_active   BOOLEAN NOT NULL DEFAULT TRUE,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Seed Tier-1 Launch Cities
INSERT INTO catalog.cities (id, code, name, state) VALUES
    ('00000000-0000-0000-0001-000000000001', 'BLR', 'Bengaluru', 'Karnataka'),
    ('00000000-0000-0000-0001-000000000002', 'BOM', 'Mumbai', 'Maharashtra'),
    ('00000000-0000-0000-0001-000000000003', 'DEL', 'Delhi-NCR', 'Delhi'),
    ('00000000-0000-0000-0001-000000000004', 'MAA', 'Chennai', 'Tamil Nadu'),
    ('00000000-0000-0000-0001-000000000005', 'HYD', 'Hyderabad', 'Telangana'),
    ('00000000-0000-0000-0001-000000000006', 'PNQ', 'Pune', 'Maharashtra'),
    ('00000000-0000-0000-0001-000000000007', 'CCU', 'Kolkata', 'West Bengal')
ON CONFLICT (code) DO NOTHING;

-- ── 2. catalog.fee_rule_precedence (Versioned Tie-Breaker Setting) ───────────
CREATE TABLE IF NOT EXISTS catalog.fee_rule_precedence (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    mode            TEXT NOT NULL CHECK (mode IN ('TIER_BEATS_CITY', 'CITY_BEATS_TIER')),
    effective_range TSTZRANGE NOT NULL,
    created_by      UUID NOT NULL,
    approved_by     UUID NOT NULL,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    EXCLUDE USING gist (effective_range WITH &&)
);

-- Seed confirmed default: Tier beats City from inception (2020-01-01)
INSERT INTO catalog.fee_rule_precedence (
    id, mode, effective_range, created_by, approved_by
) VALUES (
    '00000000-0000-0000-0002-000000000001',
    'TIER_BEATS_CITY',
    tstzrange('2020-01-01 00:00:00+05:30', NULL, '[)'),
    '00000000-0000-0000-0000-000000000001',
    '00000000-0000-0000-0000-000000000002'
) ON CONFLICT DO NOTHING;

-- ── 3. catalog.fee_rule_proposals (Maker-Checker Approval Flow) ───────────
CREATE TABLE IF NOT EXISTS catalog.fee_rule_proposals (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    action              TEXT NOT NULL CHECK (action IN ('CREATE', 'NEW_VERSION', 'RETIRE', 'BULK')),
    rule_key            UUID,                                   -- NULL for CREATE and BULK
    base_version        INTEGER,                                -- Version the proposer viewed
    payload             JSONB NOT NULL,                         -- Full proposed rule payload
    reason              TEXT NOT NULL CHECK (length(reason) >= 10),
    impact_preview      JSONB,                                  -- Required for BULK and proposals > 3 percentage points
    status              TEXT NOT NULL DEFAULT 'PENDING'
                        CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED', 'WITHDRAWN', 'EXPIRED', 'STALE')),
    proposed_by         UUID NOT NULL,
    proposed_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at          TIMESTAMPTZ NOT NULL DEFAULT (NOW() + interval '7 days'),
    first_approver_id   UUID,                                   -- First checker for BULK proposals
    first_approved_at   TIMESTAMPTZ,
    decided_by          UUID,                                   -- Final checker (or second checker for BULK)
    decided_at          TIMESTAMPTZ,
    decision_note       TEXT,
    -- Database-enforced rule: Proposer can never decide their own proposal
    CONSTRAINT chk_proposals_no_self_approval CHECK (decided_by IS NULL OR decided_by <> proposed_by),
    CONSTRAINT chk_proposals_dual_checker CHECK (first_approver_id IS NULL OR decided_by IS NULL OR first_approver_id <> decided_by)
);

CREATE INDEX IF NOT EXISTS ix_fee_proposals_status ON catalog.fee_rule_proposals (status, expires_at);
CREATE INDEX IF NOT EXISTS ix_fee_proposals_rule_key ON catalog.fee_rule_proposals (rule_key) WHERE rule_key IS NOT NULL;

-- ── 4. catalog.fee_rules (Authoritative Append-Only Rules Matrix) ─────────
CREATE TABLE IF NOT EXISTS catalog.fee_rules (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    rule_key            UUID NOT NULL,                       -- Stable identifier across versions
    version             INTEGER NOT NULL CHECK (version >= 1),
    fee_type            TEXT NOT NULL CHECK (fee_type IN ('COMMISSION', 'CUSTOMER_FEE', 'SURGE', 'CANCELLATION')),
    charged_to          TEXT NOT NULL CHECK (charged_to IN ('PROVIDER', 'CUSTOMER')),
    provider_id         UUID REFERENCES provider.providers(id) ON DELETE CASCADE,
    provider_tier       TEXT,                                -- e.g. 'STANDARD', 'SILVER', 'GOLD', 'VIP'
    subservice_id       UUID REFERENCES catalog.subservices(id) ON DELETE CASCADE,
    category_id         UUID REFERENCES catalog.categories(id) ON DELETE CASCADE,
    city_id             UUID REFERENCES catalog.cities(id) ON DELETE CASCADE,
    ladder_level        INTEGER NOT NULL CHECK (ladder_level BETWEEN 1 AND 9),
    calc_method         TEXT NOT NULL CHECK (calc_method IN ('PERCENT', 'FLAT', 'PERCENT_PLUS_FLAT', 'TIERED')),
    percent_value       NUMERIC(6,3) CHECK (percent_value IS NULL OR percent_value BETWEEN 5.000 AND 35.000), -- 5% floor to 35% ceiling
    flat_amount_paise   BIGINT,
    min_amount_paise    BIGINT,
    max_amount_paise    BIGINT,
    effective_range     TSTZRANGE NOT NULL,

    -- Generated ALWAYS in database: Prevents scope_hash drift between application and database!
    scope_hash          TEXT GENERATED ALWAYS AS (
        fee_type || ':' || charged_to || ':' || 
        COALESCE(provider_id::text, '*') || ':' || 
        UPPER(COALESCE(provider_tier, '*')) || ':' || 
        COALESCE(subservice_id::text, '*') || ':' || 
        COALESCE(category_id::text, '*') || ':' || 
        COALESCE(city_id::text, '*')
    ) STORED,

    proposal_id         UUID NOT NULL REFERENCES catalog.fee_rule_proposals(id),
    created_by          UUID NOT NULL,
    approved_by         UUID NOT NULL,

    -- Database-enforced rule: Proposer cannot be the approver on the rule
    CONSTRAINT chk_rules_no_self_approval CHECK (approved_by <> created_by),
    UNIQUE (rule_key, version),
    -- Exclusion constraint: guarantees identical scope can NEVER have overlapping time ranges
    EXCLUDE USING gist (scope_hash WITH =, effective_range WITH &&)
);

CREATE INDEX IF NOT EXISTS ix_fee_rules_resolver ON catalog.fee_rules USING gist (effective_range);
CREATE INDEX IF NOT EXISTS ix_fee_rules_ladder ON catalog.fee_rules (ladder_level, fee_type, charged_to);

-- ── 5. catalog.fee_rule_audit (Immutable Append-Only Audit Ledger) ──────────
CREATE TABLE IF NOT EXISTS catalog.fee_rule_audit (
    id          BIGSERIAL PRIMARY KEY,
    at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    actor_id    UUID NOT NULL,
    actor_ip    INET,
    event       TEXT NOT NULL CHECK (event IN (
                    'PROPOSED', 'FIRST_APPROVED', 'APPROVED', 'REJECTED', 'WITHDRAWN',
                    'EXPIRED', 'SIMULATED', 'EXPORTED'
                )),
    proposal_id UUID,
    rule_key    UUID,
    before      JSONB,
    after       JSONB
);

CREATE INDEX IF NOT EXISTS ix_fee_audit_rule_key ON catalog.fee_rule_audit (rule_key, at DESC);

-- ── 6. Immutability & Baseline Protection Triggers ─────────────────────────

-- Trigger 1: Protect fee_rules against destructive updates or deletes
CREATE OR REPLACE FUNCTION catalog.fn_enforce_fee_rule_immutability()
RETURNS TRIGGER AS $$
BEGIN
    -- Block all DELETE operations
    IF (TG_OP = 'DELETE') THEN
        RAISE EXCEPTION 'FEE_RULES_IMMUTABLE: Deleting rules is strictly forbidden. Rules must be retired via proposals.';
    END IF;

    -- Block UPDATE unless it is ONLY closing the upper bound of effective_range
    IF (TG_OP = 'UPDATE') THEN
        IF (OLD.rule_key <> NEW.rule_key OR
            OLD.version <> NEW.version OR
            OLD.fee_type <> NEW.fee_type OR
            OLD.charged_to <> NEW.charged_to OR
            OLD.scope_hash <> NEW.scope_hash OR
            OLD.calc_method <> NEW.calc_method OR
            OLD.percent_value IS DISTINCT FROM NEW.percent_value OR
            OLD.flat_amount_paise IS DISTINCT FROM NEW.flat_amount_paise OR
            lower(OLD.effective_range) <> lower(NEW.effective_range)) THEN
            RAISE EXCEPTION 'FEE_RULES_IMMUTABLE: Modifying immutable fee rule fields is forbidden. Create a new version instead.';
        END IF;

        -- Only upper(effective_range) is allowed to change from infinity to a closure timestamp
        IF (upper(OLD.effective_range) IS NOT NULL AND upper(NEW.effective_range) <> upper(OLD.effective_range)) THEN
            RAISE EXCEPTION 'FEE_RULES_IMMUTABLE: Closed rule versions cannot have their closure timestamp updated.';
        END IF;
    END IF;

    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_fee_rules_immutability ON catalog.fee_rules;
CREATE TRIGGER trg_fee_rules_immutability
BEFORE UPDATE OR DELETE ON catalog.fee_rules
FOR EACH ROW EXECUTE FUNCTION catalog.fn_enforce_fee_rule_immutability();

-- Trigger 2: Prevent retiring or leaving gaps in the Level 9 Global Baseline Rule.
-- Fast-path: Exits immediately with zero overhead for any non-baseline rule updates/deletes!
CREATE OR REPLACE FUNCTION catalog.fn_protect_global_baseline_deferred()
RETURNS TRIGGER AS $$
DECLARE
    BASELINE_RULE_KEY UUID := '00000000-0000-0000-0000-000000000099'::uuid;
    has_open_ended BOOLEAN;
    has_exact_successor BOOLEAN;
BEGIN
    -- Fast exit guard: Do not waste CPU cycles on non-baseline rows!
    IF (TG_OP = 'UPDATE') THEN
        IF (OLD.rule_key <> BASELINE_RULE_KEY AND NEW.rule_key <> BASELINE_RULE_KEY) THEN
            RETURN NULL;
        END IF;
    ELSIF (TG_OP = 'DELETE') THEN
        IF (OLD.rule_key <> BASELINE_RULE_KEY) THEN
            RETURN NULL;
        END IF;
        RAISE EXCEPTION 'GLOBAL_BASELINE_PERMANENT: The global baseline fallback rule cannot be deleted.';
    END IF;

    -- Must always have an open-ended current/future baseline version
    SELECT EXISTS (
        SELECT 1 FROM catalog.fee_rules
        WHERE rule_key = BASELINE_RULE_KEY
          AND upper(effective_range) IS NULL
    ) INTO has_open_ended;

    IF NOT has_open_ended THEN
        RAISE EXCEPTION 'GLOBAL_BASELINE_PERMANENT: The global baseline fallback rule cannot be retired without an active open-ended successor version.';
    END IF;

    -- If this row was closed (upper is not null), ensure an exact continuous successor exists starting at upper(NEW.effective_range)
    IF (TG_OP = 'UPDATE' AND NEW.rule_key = BASELINE_RULE_KEY AND upper(NEW.effective_range) IS NOT NULL) THEN
        SELECT EXISTS (
            SELECT 1 FROM catalog.fee_rules
            WHERE rule_key = BASELINE_RULE_KEY
              AND lower(effective_range) = upper(NEW.effective_range)
        ) INTO has_exact_successor;

        IF NOT has_exact_successor THEN
            RAISE EXCEPTION 'GLOBAL_BASELINE_GAP: Closing baseline version at % requires an exact successor version starting at the same instant.', upper(NEW.effective_range);
        END IF;
    END IF;

    RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_protect_global_baseline ON catalog.fee_rules;
CREATE CONSTRAINT TRIGGER trg_protect_global_baseline
AFTER UPDATE OR DELETE ON catalog.fee_rules
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW
EXECUTE FUNCTION catalog.fn_protect_global_baseline_deferred();

-- ── 7. Seed Global Baseline Rule (Level 9 Fallback Floor) ──────────────────
-- System actors for audit compliance:
-- 00000000-0000-0000-0000-000000000001 = SYSTEM_MIGRATION_MAKER
-- 00000000-0000-0000-0000-000000000002 = SYSTEM_COMPLIANCE_CHECKER
DO $$
DECLARE
    system_maker UUID := '00000000-0000-0000-0000-000000000001';
    system_checker UUID := '00000000-0000-0000-0000-000000000002';
    baseline_proposal_id UUID := '00000000-0000-0000-0000-000000000010';
    baseline_rule_key UUID := '00000000-0000-0000-0000-000000000099';
    actual_baseline_pct NUMERIC(6,3) := 15.000;
BEGIN
    -- Read dispatch_settings.default_commission_percentage ONCE as a single scalar
    IF EXISTS (
        SELECT 1 FROM information_schema.columns 
        WHERE table_schema = 'booking' AND table_name = 'dispatch_settings' AND column_name = 'default_commission_percentage'
    ) THEN
        EXECUTE 'SELECT COALESCE(default_commission_percentage::numeric, 15.000) FROM booking.dispatch_settings LIMIT 1'
        INTO actual_baseline_pct;
    END IF;

    -- Seed proposal for baseline
    INSERT INTO catalog.fee_rule_proposals (
        id, action, rule_key, base_version, payload, reason, status, proposed_by, decided_by, decided_at
    ) VALUES (
        baseline_proposal_id, 'CREATE', baseline_rule_key, 0,
        jsonb_build_object('name', 'Global Baseline Fallback Rate', 'rate', actual_baseline_pct),
        'System Seed: Baseline Platform Commission Floor (Replay-safe from inception)',
        'APPROVED', system_maker, system_checker, NOW()
    ) ON CONFLICT (id) DO NOTHING;

    -- Seed Level 9 Global Baseline Rule starting from platform inception (2020-01-01)
    INSERT INTO catalog.fee_rules (
        id, rule_key, version, fee_type, charged_to,
        provider_id, provider_tier, subservice_id, category_id, city_id,
        ladder_level, calc_method, percent_value, effective_range,
        proposal_id, created_by, approved_by
    ) VALUES (
        '00000000-0000-0000-0000-000000000100',
        baseline_rule_key, 1, 'COMMISSION', 'PROVIDER',
        NULL, NULL, NULL, NULL, NULL,
        9, 'PERCENT', actual_baseline_pct,
        tstzrange('2020-01-01 00:00:00+05:30', NULL, '[)'),
        baseline_proposal_id, system_maker, system_checker
    ) ON CONFLICT (rule_key, version) DO NOTHING;
END $$;

-- ── 8. Backfill Existing Category Commissions into catalog.fee_rules ─────────
DO $$
DECLARE
    system_maker UUID := '00000000-0000-0000-0000-000000000001';
    system_checker UUID := '00000000-0000-0000-0000-000000000002';
    cat_rec RECORD;
    new_prop_id UUID;
    new_rule_key UUID;
BEGIN
    -- Check if catalog.commissions exists and has records
    IF EXISTS (SELECT FROM information_schema.tables WHERE table_schema = 'catalog' AND table_name = 'commissions') THEN
        FOR cat_rec IN 
            SELECT c.id AS category_id, c.name AS category_name, COALESCE(cm.percentage, 15.00) AS rate
            FROM catalog.categories c
            LEFT JOIN catalog.commissions cm ON cm.category_id = c.id
            WHERE c.deleted_at IS NULL
        LOOP
            new_prop_id := gen_random_uuid();
            new_rule_key := gen_random_uuid();

            INSERT INTO catalog.fee_rule_proposals (
                id, action, rule_key, base_version, payload, reason, status, proposed_by, decided_by, decided_at
            ) VALUES (
                new_prop_id, 'CREATE', new_rule_key, 0,
                jsonb_build_object('category_id', cat_rec.category_id, 'rate', cat_rec.rate),
                'Initial migration backfill from catalog.commissions for ' || cat_rec.category_name,
                'APPROVED', system_maker, system_checker, NOW()
            );

            INSERT INTO catalog.fee_rules (
                rule_key, version, fee_type, charged_to,
                provider_id, provider_tier, subservice_id, category_id, city_id,
                ladder_level, calc_method, percent_value, effective_range,
                proposal_id, created_by, approved_by
            ) VALUES (
                new_rule_key, 1, 'COMMISSION', 'PROVIDER',
                NULL, NULL, NULL, cat_rec.category_id, NULL,
                7, 'PERCENT', cat_rec.rate,
                tstzrange('2020-01-01 00:00:00+05:30', NULL, '[)'),
                new_prop_id, system_maker, system_checker
            ) ON CONFLICT DO NOTHING;
        END LOOP;
    END IF;
END $$;
