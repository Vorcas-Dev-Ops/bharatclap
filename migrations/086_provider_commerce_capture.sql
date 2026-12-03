-- BharatClap PostgreSQL Migration — provider commerce capture binding
-- Owner: provider-service / provider
--
-- Every paid provider-commerce order must retain the server-created Razorpay
-- order ID, the captured payment ID, and the immutable quantity/amount that was
-- purchased. Verification never accepts a caller-supplied amount as authority.

BEGIN;

ALTER TABLE provider.lead_package_orders
  ADD COLUMN IF NOT EXISTS credits INTEGER,
  ADD COLUMN IF NOT EXISTS razorpay_order_id VARCHAR(255),
  ADD COLUMN IF NOT EXISTS razorpay_payment_id VARCHAR(255),
  ADD COLUMN IF NOT EXISTS idempotency_key VARCHAR(255);

UPDATE provider.lead_package_orders o
   SET credits = p.credits
  FROM provider.lead_packages p
 WHERE p.id = o.package_id
   AND o.credits IS NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_constraint
     WHERE conname = 'ck_lead_package_order_credits_positive'
       AND conrelid = 'provider.lead_package_orders'::regclass
  ) THEN
    ALTER TABLE provider.lead_package_orders
      ADD CONSTRAINT ck_lead_package_order_credits_positive
      CHECK (credits IS NULL OR credits > 0);
  END IF;
END
$$;

CREATE UNIQUE INDEX IF NOT EXISTS uq_lead_package_orders_rzp_order
  ON provider.lead_package_orders (razorpay_order_id)
  WHERE razorpay_order_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_lead_package_orders_rzp_payment
  ON provider.lead_package_orders (razorpay_payment_id)
  WHERE razorpay_payment_id IS NOT NULL AND status = 'paid';

CREATE UNIQUE INDEX IF NOT EXISTS uq_lead_package_orders_idempotency
  ON provider.lead_package_orders (provider_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

-- A separate grant ledger is safe to introduce on an existing database even if
-- earlier vulnerable code created duplicate lead_transactions. The order row
-- lock plus this primary key makes a captured package credit exactly-once.
CREATE TABLE IF NOT EXISTS provider.lead_package_credit_grants (
  order_id             UUID PRIMARY KEY REFERENCES provider.lead_package_orders(id) ON DELETE RESTRICT,
  provider_id          UUID NOT NULL,
  credits              INTEGER NOT NULL CHECK (credits > 0),
  razorpay_payment_id  VARCHAR(255) NOT NULL,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS ix_lead_package_credit_grants_provider
  ON provider.lead_package_credit_grants (provider_id, created_at DESC);

-- Wallet recharge and COD remittance reuse provider_orders. A gateway order ID
-- is unique across all provider commerce, not merely within one order type.
CREATE UNIQUE INDEX IF NOT EXISTS uq_provider_orders_rzp_order
  ON provider.provider_orders (razorpay_order_id)
  WHERE razorpay_order_id IS NOT NULL;

COMMIT;
