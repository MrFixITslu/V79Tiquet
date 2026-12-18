-- Staging proposal only; apply via reviewed migration after database backup.
-- The table is independent of ticket/job deletion, retaining delegation evidence.
CREATE TABLE IF NOT EXISTS finance_permission_audit (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  actor_user_id TEXT NOT NULL,
  target_user_id TEXT NOT NULL,
  permission TEXT NOT NULL CHECK (permission = 'finance.adjustment.approve'),
  action TEXT NOT NULL CHECK (action IN ('grant','revoke')),
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_finance_permission_audit_tenant_time
 ON finance_permission_audit(account_id,created_at);
