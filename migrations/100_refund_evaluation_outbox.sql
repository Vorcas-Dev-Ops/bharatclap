-- 100_refund_evaluation_outbox.sql
-- Transactional outbox for customer refund evaluation requests.
--
-- When a booking is cancelled (via any path — customer cancel, admin force
-- cancel, timeout), a row is written HERE inside the same transaction as the
-- status transition. A booking-service worker polls PENDING rows and calls the
-- refund-service /api/refunds/internal/evaluate endpoint.
--
-- Idempotency: event_id is ALWAYS 'refund_<booking_id>' regardless of which
-- cancellation path wrote the row. ON CONFLICT DO NOTHING makes repeated
-- writes safe. The refund-service uses the same key as its own idempotency
-- guard (payment.refunds.ux_refund_idempotency), so at most ONE refund row
-- exists per booking even if both paths fire.

CREATE TABLE IF NOT EXISTS booking.refund_evaluation_outbox (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    event_id        TEXT NOT NULL UNIQUE,           -- 'refund_<booking_id>'
    booking_id      UUID NOT NULL,
    reason          TEXT NOT NULL DEFAULT 'CUSTOMER_CANCELLATION',
    cancellation_fee NUMERIC(12,2) DEFAULT 0,
    status          VARCHAR(20) NOT NULL DEFAULT 'PENDING'
                        CHECK (status IN ('PENDING', 'PROCESSING', 'PUBLISHED', 'DLQ')),
    attempts        INTEGER NOT NULL DEFAULT 0,
    last_error      TEXT,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Worker picks up PENDING rows oldest-first
CREATE INDEX IF NOT EXISTS ix_refund_eval_outbox_pending
    ON booking.refund_evaluation_outbox (created_at ASC)
    WHERE status = 'PENDING';

-- updated_at trigger (mirrors the pattern in 010_updated_at_triggers.sql)
DO $$ BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_trigger WHERE tgname = 'trg_updated_at_refund_eval_outbox'
    ) THEN
        CREATE TRIGGER trg_updated_at_refund_eval_outbox
            BEFORE UPDATE ON booking.refund_evaluation_outbox
            FOR EACH ROW
            EXECUTE FUNCTION public.set_updated_at();
    END IF;
END $$;
