-- Commercial internal labour cost, distinct from payroll. Append-only revisions.
-- Apply through the existing schema migration path after isolated PostgreSQL verification.
CREATE TABLE IF NOT EXISTS internal_labour_rates (
 account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
 staff_id TEXT NOT NULL,
 rate_id UUID NOT NULL UNIQUE,
 effective_from DATE NOT NULL,
 rate_minor BIGINT NOT NULL CHECK (rate_minor BETWEEN 1 AND 9999999999),
 staff_name_snapshot TEXT NOT NULL,
 actor_hub_user_id TEXT NOT NULL,
 request_id UUID NOT NULL,
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 PRIMARY KEY (account_id, staff_id, effective_from),
 UNIQUE (account_id, request_id)
);
