-- Account deletion authorization proofs.
--
-- The OTP proves control of the account identifier. This table stores only a
-- hash of the short-lived proof returned to the client, binds it to the auth
-- user and (after initiation) the deletion request, and makes replay impossible.
CREATE TABLE auth.account_deletion_proofs (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id         UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    token_hash      CHAR(64) NOT NULL UNIQUE,
    expires_at      TIMESTAMPTZ NOT NULL,
    consumed_at     TIMESTAMPTZ,
    request_id      UUID REFERENCES auth.account_deletion_requests(id) ON DELETE SET NULL,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX ix_account_deletion_proofs_user_active
    ON auth.account_deletion_proofs(user_id, created_at DESC)
    WHERE consumed_at IS NULL;

CREATE INDEX ix_account_deletion_proofs_request
    ON auth.account_deletion_proofs(request_id)
    WHERE consumed_at IS NOT NULL AND request_id IS NOT NULL;

-- The service serializes initiation per user with a transaction advisory lock.
-- This index keeps the idempotency lookup cheap without failing deployment on
-- legacy duplicate requests.
CREATE INDEX ix_account_deletion_requests_user_active
    ON auth.account_deletion_requests(user_id, created_at DESC)
    WHERE status IN ('pending', 'processing');
