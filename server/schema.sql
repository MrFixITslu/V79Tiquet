-- ==============================================================-- Tiquet PostgreSQL Schema
-- Migration from SQLite to PostgreSQL 16
-- ==============================================================
-- 1. Accounts (Tenants)
-- App Help receipts are deliberately independent of the job FK. Keep deletion
-- tombstones so an uncertain delivery retry cannot recreate a deleted ticket.
CREATE TABLE IF NOT EXISTS hub_help_support_receipts (
    request_id TEXT PRIMARY KEY,
    requester_hash TEXT NOT NULL,
    body_sha256 TEXT NOT NULL,
    job_id TEXT NOT NULL,
    account_id TEXT NOT NULL,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_hub_help_requester_time ON hub_help_support_receipts(requester_hash, created_at);
CREATE TABLE IF NOT EXISTS accounts (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    createdAt TEXT NOT NULL,
    status TEXT DEFAULT 'active',
    plan TEXT DEFAULT 'trial',
    suspendedAt TEXT,
    trialEndsAt TEXT,
    stripeCustomerId TEXT
);

-- 2. Users
CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    email TEXT NOT NULL,
    role TEXT NOT NULL,
    failed_login_attempts INTEGER DEFAULT 0,
    locked_until TEXT,
    password_hash TEXT,
    twoFactorSecret TEXT,
    twoFactorEnabled INTEGER DEFAULT 0,
    oauth_provider TEXT,
    oauth_id TEXT,
    reset_token_hash TEXT,
    reset_token_expires TEXT,
    account_id TEXT DEFAULT 'default_account',
    permissions TEXT,
    must_change_password INTEGER DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_users_account ON users(account_id);
CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_oauth ON users(oauth_provider, oauth_id) WHERE oauth_provider IS NOT NULL;

-- 3. User Permissions
CREATE TABLE IF NOT EXISTS user_permissions (
    user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
    permission TEXT,
    account_id TEXT DEFAULT 'default_account'
);

-- 4. Jobs (Tickets)
CREATE TABLE IF NOT EXISTS jobs (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    client TEXT NOT NULL,
    description TEXT,
    status TEXT NOT NULL,
    createdAt TEXT NOT NULL,
    dueDate TEXT,
    amount DOUBLE PRECISION,
    priority TEXT NOT NULL,
    invoiceNotes TEXT,
    assignedTo TEXT,
    clientEmail TEXT,
    clientId TEXT,
    secureToken TEXT,
    secureTokenExpires TEXT,
    secureTokenRevokedAt TEXT,
    depositPaid INTEGER DEFAULT 0,
    timerStartedAt TEXT,
    stageAssignments TEXT,
    timeLogs TEXT,
    quoteApproved INTEGER DEFAULT 0,
    lineItems TEXT,
    deliverables TEXT,
    ffproSyncStatus TEXT,
    ffproEventId TEXT,
    intakeEventId TEXT,
    account_id TEXT DEFAULT 'default_account'
);
CREATE INDEX IF NOT EXISTS idx_jobs_account ON jobs(account_id);
CREATE INDEX IF NOT EXISTS idx_jobs_ffpro_sync_status ON jobs(ffproSyncStatus) WHERE ffproSyncStatus = 'pending';
CREATE UNIQUE INDEX IF NOT EXISTS idx_jobs_intake_event ON jobs(intakeEventId) WHERE intakeEventId IS NOT NULL;

-- Legacy jobs retain their existing 30% deposit until a reviewer selects an
-- explicit new policy for an FFPRO-linked service project.
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS depositPolicy TEXT;
-- Versioned finance-review hold state. Additive; existing commercial/payment
-- contracts and all legacy views remain unchanged.
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS financeReviewStatus TEXT NOT NULL DEFAULT 'clear';
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS financeReviewRevision INTEGER NOT NULL DEFAULT 0;
DO $$
BEGIN
 IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='jobs_finance_review_status_valid') THEN
  ALTER TABLE jobs ADD CONSTRAINT jobs_finance_review_status_valid
   CHECK (financeReviewStatus IN ('clear','review_required','resolved'));
 END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='jobs_finance_review_revision_valid') THEN
  ALTER TABLE jobs ADD CONSTRAINT jobs_finance_review_revision_valid CHECK (financeReviewRevision>=0);
 END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='jobs_deposit_policy_valid') THEN
    ALTER TABLE jobs ADD CONSTRAINT jobs_deposit_policy_valid
      CHECK (depositPolicy IS NULL OR depositPolicy IN
        ('review_pending','twenty_percent','waived'));
  END IF;
END $$;


-- Durable Tiquet -> FFPRO planning delivery; no effect on the payment ledger.
CREATE TABLE IF NOT EXISTS tiquet_planning_outbox (
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  event_id TEXT NOT NULL UNIQUE,
  approved_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ,
  lease_until TIMESTAMPTZ,
  project_id TEXT,
  delivered_at TIMESTAMPTZ,
  last_error TEXT,
  PRIMARY KEY(account_id,job_id),
  CONSTRAINT chk_tiquet_planning_status CHECK
    (status IN ('pending','sending','retry','sent','permanent'))
);
CREATE INDEX IF NOT EXISTS idx_tiquet_plan_delivery
 ON tiquet_planning_outbox(status,next_attempt_at);

-- Signed, ordered Tiquet -> FFPRO finance-review status/resolution events.
CREATE TABLE IF NOT EXISTS tiquet_finance_review_outbox (
 event_id TEXT PRIMARY KEY,
 account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
 job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
 organization_id TEXT NOT NULL,
 project_id TEXT,
 revision INTEGER NOT NULL CHECK(revision>0),
 review_status TEXT NOT NULL CHECK(review_status IN ('review_required','resolved')),
 delivery_status TEXT NOT NULL DEFAULT 'pending'
  CHECK(delivery_status IN ('pending','sending','retry','sent','permanent')),
 reason TEXT NOT NULL, actor TEXT NOT NULL, occurred_at TIMESTAMPTZ NOT NULL,
 attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts>=0),
 next_attempt_at TIMESTAMPTZ, lease_until TIMESTAMPTZ,
 delivered_at TIMESTAMPTZ, last_error TEXT,
 UNIQUE(account_id,job_id,revision)
);
CREATE INDEX IF NOT EXISTS idx_tiquet_finance_review_delivery
 ON tiquet_finance_review_outbox(delivery_status,next_attempt_at);


-- Durable close request; created atomically on Review -> Invoiced.
CREATE TABLE IF NOT EXISTS tiquet_planning_closure_outbox (
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  event_id TEXT NOT NULL UNIQUE,
  project_id TEXT NOT NULL,
  invoiced_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ,
  lease_until TIMESTAMPTZ,
  delivered_at TIMESTAMPTZ,
  last_error TEXT,
  PRIMARY KEY(account_id,job_id),
  CONSTRAINT chk_tiquet_close_status CHECK
    (status IN ('pending','sending','retry','sent','permanent'))
);
CREATE INDEX IF NOT EXISTS idx_tiquet_close_delivery
 ON tiquet_planning_closure_outbox(status,next_attempt_at);



ALTER TABLE jobs ADD COLUMN IF NOT EXISTS clientId TEXT;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS secureTokenExpires TEXT;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS secureTokenRevokedAt TEXT;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS cancellationReason TEXT;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS cancelledAt TEXT;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS cancelledBy TEXT;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS invoiceIssuedAt TEXT;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS invoiceSentAt TEXT;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS invoiceSentTo TEXT;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS invoiceSendingAt TEXT;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS websiteAckStatus TEXT;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS websiteAckSentAt TEXT;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS websiteAckAttempts INTEGER DEFAULT 0;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS websiteAckRetryAt TEXT;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS websiteAckLeaseAt TEXT;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS websiteAckError TEXT;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS contactOutcome TEXT;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS contactNotes TEXT;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS contactAt TEXT;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS contactBy TEXT;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS crmSyncStatus TEXT;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS crmSyncLeaseAt TEXT;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS crmLeadId TEXT;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS crmCustomerId TEXT;
CREATE INDEX IF NOT EXISTS idx_website_ack_queue ON jobs(websiteAckStatus, websiteAckRetryAt)
  WHERE websiteAckStatus IN ('queued', 'failed', 'sending');
CREATE INDEX IF NOT EXISTS idx_jobs_client_account ON jobs(account_id, clientId);
CREATE INDEX IF NOT EXISTS idx_jobs_secure_token ON jobs(secureToken) WHERE secureToken IS NOT NULL;
UPDATE jobs
SET secureTokenExpires = (NOW() + INTERVAL '30 days')::text
WHERE secureToken IS NOT NULL AND secureTokenExpires IS NULL;

-- 5. Job Tags
CREATE TABLE IF NOT EXISTS job_tags (
    job_id TEXT REFERENCES jobs(id) ON DELETE CASCADE,
    tag TEXT,
    account_id TEXT DEFAULT 'default_account'
);

-- 6. Activity Logs
CREATE TABLE IF NOT EXISTS activity_logs (
    id TEXT PRIMARY KEY,
    job_id TEXT REFERENCES jobs(id) ON DELETE CASCADE,
    action TEXT NOT NULL,
    timestamp TEXT NOT NULL,
    "user" TEXT NOT NULL,
    account_id TEXT DEFAULT 'default_account'
);

-- 7. Job Messages
CREATE TABLE IF NOT EXISTS job_messages (
    id TEXT PRIMARY KEY,
    job_id TEXT REFERENCES jobs(id) ON DELETE CASCADE,
    sender TEXT NOT NULL,
    content TEXT NOT NULL,
    timestamp TEXT NOT NULL,
    account_id TEXT DEFAULT 'default_account'
);

-- 8. Employees
CREATE TABLE IF NOT EXISTS employees (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    role TEXT NOT NULL,
    salary DOUBLE PRECISION,
    hourlyRate DOUBLE PRECISION,
    hoursWorked DOUBLE PRECISION,
    workerType TEXT NOT NULL,
    paymentMethod TEXT NOT NULL,
    status TEXT NOT NULL,
    isCheckedIn INTEGER DEFAULT 0,
    lastCheckIn TEXT,
    account_id TEXT DEFAULT 'default_account',
    timeCards TEXT
);
CREATE INDEX IF NOT EXISTS idx_employees_account ON employees(account_id);

-- 9. Payroll Records
CREATE TABLE IF NOT EXISTS payroll_records (
    id TEXT PRIMARY KEY,
    employeeId TEXT NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
    employeeName TEXT NOT NULL,
    amount DOUBLE PRECISION NOT NULL,
    date TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    account_id TEXT
);
CREATE INDEX IF NOT EXISTS idx_payroll_account ON payroll_records(account_id);

-- 9b. Customer payment ledger
CREATE TABLE IF NOT EXISTS payments (
    id TEXT PRIMARY KEY,
    jobId TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
    amount DOUBLE PRECISION NOT NULL CHECK (amount > 0),
    method TEXT NOT NULL,
    reference TEXT,
    note TEXT,
    receivedAt TEXT NOT NULL,
    recordedAt TEXT NOT NULL,
    recordedBy TEXT,
    status TEXT NOT NULL DEFAULT 'recorded',
    ffproSyncStatus TEXT,
    ffproEventId TEXT,
    voidedAt TEXT,
    voidedBy TEXT,
    account_id TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_payments_account ON payments(account_id);
CREATE INDEX IF NOT EXISTS idx_payments_job_account ON payments(jobId, account_id);
CREATE INDEX IF NOT EXISTS idx_payments_status ON payments(account_id, status);
CREATE INDEX IF NOT EXISTS idx_payments_ffpro_pending ON payments(ffproSyncStatus) WHERE ffproSyncStatus = 'pending';

-- 10. Files
CREATE TABLE IF NOT EXISTS files (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    size BIGINT NOT NULL,
    type TEXT NOT NULL,
    uploadedAt TEXT NOT NULL,
    uploadedBy TEXT NOT NULL,
    jobId TEXT,
    account_id TEXT DEFAULT 'default_account'
);

-- 11. Settings
CREATE TABLE IF NOT EXISTS settings (
    id TEXT PRIMARY KEY,
    name TEXT,
    address TEXT,
    email TEXT,
    phone TEXT,
    logoUrl TEXT,
    paymentTerms TEXT,
    currency TEXT DEFAULT 'XCD',
    taxRate DOUBLE PRECISION,
    website TEXT,
    account_id TEXT DEFAULT 'default_account'
);

-- Default for future settings rows only; never reinterpret existing balances.
ALTER TABLE settings ALTER COLUMN currency SET DEFAULT 'XCD';

-- Invoice copies are workspace-specific; no global operator copy.
ALTER TABLE settings ADD COLUMN IF NOT EXISTS invoiceCopyEmail TEXT;

-- 12. Clients
CREATE TABLE IF NOT EXISTS clients (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    email TEXT,
    phone TEXT,
    company TEXT,
    notes TEXT,
    createdAt TEXT NOT NULL,
    address TEXT,
    industryId TEXT,
    newsletterOptIn INTEGER DEFAULT 0,
    newsletterOptInToken TEXT,
    newsletterOptedInAt TEXT,
    leadSource TEXT,
    leadStatus TEXT,
    account_id TEXT DEFAULT 'default_account'
);
CREATE INDEX IF NOT EXISTS idx_clients_account ON clients(account_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_clients_newsletter_token ON clients(newsletterOptInToken) WHERE newsletterOptInToken IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_clients_email_account ON clients(account_id, email);

-- 13. Industries
CREATE TABLE IF NOT EXISTS industries (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    account_id TEXT
);
CREATE INDEX IF NOT EXISTS idx_industries_account ON industries(account_id);

-- 14. Email Templates
CREATE TABLE IF NOT EXISTS email_templates (
    id TEXT PRIMARY KEY,
    type TEXT NOT NULL,
    subject TEXT DEFAULT '',
    body TEXT DEFAULT '',
    htmlbody TEXT,
    updatedAt TEXT NOT NULL,
    account_id TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_templates_account_type ON email_templates(account_id, type);
ALTER TABLE email_templates ADD COLUMN IF NOT EXISTS htmlbody TEXT;
ALTER TABLE email_templates ALTER COLUMN body DROP NOT NULL;
ALTER TABLE email_templates ALTER COLUMN body SET DEFAULT '';
ALTER TABLE email_templates ALTER COLUMN subject DROP NOT NULL;
ALTER TABLE email_templates ALTER COLUMN subject SET DEFAULT '';

-- 15. Newsletter Sends
CREATE TABLE IF NOT EXISTS newsletter_sends (
    id TEXT PRIMARY KEY,
    industryId TEXT,
    subject TEXT NOT NULL,
    contentSnapshot TEXT NOT NULL,
    recipientCount INTEGER NOT NULL DEFAULT 0,
    sentAt TEXT NOT NULL,
    sentBy TEXT,
    account_id TEXT
);
CREATE INDEX IF NOT EXISTS idx_newsletter_sends_account ON newsletter_sends(account_id);

-- 16. Notifications
CREATE TABLE IF NOT EXISTS notifications (
    id TEXT PRIMARY KEY,
    user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    message TEXT NOT NULL,
    type TEXT NOT NULL,
    isRead INTEGER DEFAULT 0,
    createdAt TEXT NOT NULL,
    account_id TEXT
);
CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id);
CREATE INDEX IF NOT EXISTS idx_notifications_account ON notifications(account_id);

-- 17. Subscriptions
CREATE TABLE IF NOT EXISTS subscriptions (
    id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    stripe_subscription_id TEXT,
    stripe_customer_id TEXT,
    status TEXT NOT NULL DEFAULT 'trialing',
    plan TEXT NOT NULL DEFAULT 'trial',
    current_period_end TEXT,
    canceled_at TEXT,
    createdAt TEXT NOT NULL
);

-- 18. Super Admins
CREATE TABLE IF NOT EXISTS super_admins (
    id TEXT PRIMARY KEY,
    email TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    createdAt TEXT NOT NULL
);


-- 19. V79 Hub cross-product event outbox
CREATE TABLE IF NOT EXISTS platform_event_outbox (
    id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL,
    event_type TEXT NOT NULL,
    subject_id TEXT,
    correlation_id TEXT,
    occurred_at TEXT NOT NULL,
    payload_json TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'pending',
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at TEXT,
    last_error TEXT,
    sent_at TEXT,
    created_at TEXT NOT NULL
);
ALTER TABLE platform_event_outbox ADD COLUMN IF NOT EXISTS hub_organization_id TEXT;
CREATE INDEX IF NOT EXISTS idx_platform_event_outbox_pending
    ON platform_event_outbox(status, next_attempt_at, created_at);


-- 20. V79 Hub managed identity links
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS hub_organization_id TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_accounts_hub_organization
  ON accounts(hub_organization_id) WHERE hub_organization_id IS NOT NULL;

-- Durable Hub workspace-name delivery state. Never rewrites invoice settings.
CREATE TABLE IF NOT EXISTS hub_org_name_state (
    account_id TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
    name_revision BIGINT NOT NULL CHECK (name_revision BETWEEN 1 AND 9007199254740991),
    name TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS hub_org_name_receipts (
    event_id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    name_revision BIGINT NOT NULL CHECK (name_revision BETWEEN 1 AND 9007199254740991),
    payload_hash TEXT NOT NULL CHECK (length(payload_hash)=64)
);


ALTER TABLE users ADD COLUMN IF NOT EXISTS hub_user_id TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_hub_user
  ON users(hub_user_id) WHERE hub_user_id IS NOT NULL;

-- Private staff-only agent reply drafts; never part of job_messages or customer portal.
CREATE TABLE IF NOT EXISTS agent_reply_drafts (
    id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
    created_by TEXT NOT NULL,
    idempotency_key TEXT NOT NULL,
    content TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'DRAFT' CHECK (status = 'DRAFT'),
    created_at TEXT NOT NULL,
    UNIQUE (account_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_agent_reply_drafts_account_job
    ON agent_reply_drafts(account_id, job_id, created_at DESC);

-- 21. Durable signed-session logout / copied-token revocation.
-- Store only SHA-256 fingerprints (never the raw bearer); expire by JWT epoch seconds.
-- This DDL is additive/idempotent, shared across all app instances using PostgreSQL.
CREATE TABLE IF NOT EXISTS revoked_auth_tokens (
    token_hash TEXT PRIMARY KEY,
    account_id TEXT NOT NULL,
    expires_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_revoked_auth_tokens_expiry ON revoked_auth_tokens(expires_at);
-- Sentinel dedicated service-ingestion extension; no Portal token or billing action.
-- A reversible, default-disabled application endpoint is responsible for inserts.
CREATE TABLE IF NOT EXISTS sentinel_incident_jobs (
    source_incident_id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL REFERENCES accounts(id),
    client_id TEXT NOT NULL REFERENCES clients(id),
    job_id TEXT NOT NULL UNIQUE REFERENCES jobs(id),
    opened_at TEXT NOT NULL,
    recovery_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_sentinel_incident_account ON sentinel_incident_jobs(account_id);
CREATE TABLE IF NOT EXISTS sentinel_ingest_events (
    event_id TEXT PRIMARY KEY,
    source_incident_id TEXT NOT NULL REFERENCES sentinel_incident_jobs(source_incident_id),
    account_id TEXT NOT NULL REFERENCES accounts(id),
    client_id TEXT NOT NULL REFERENCES clients(id),
    action TEXT NOT NULL CHECK (action IN ('ticket.create','ticket.add_recovery_evidence')),
    body_sha256 TEXT NOT NULL,
    job_id TEXT NOT NULL REFERENCES jobs(id),
    processed_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sentinel_events_incident ON sentinel_ingest_events(source_incident_id);

-- Audit independent, one-event-only human approvals. Private signing keys are never stored here.
CREATE TABLE IF NOT EXISTS sentinel_ticket_approvals (
  approval_id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL UNIQUE REFERENCES sentinel_ingest_events(event_id) DEFERRABLE INITIALLY DEFERRED,
  source_incident_id TEXT NOT NULL REFERENCES sentinel_incident_jobs(source_incident_id),
  account_id TEXT NOT NULL REFERENCES accounts(id),
  client_id TEXT NOT NULL REFERENCES clients(id),
  job_id TEXT NOT NULL REFERENCES jobs(id),
  approver_user_id TEXT NOT NULL,
  approval_key_id TEXT NOT NULL,
  evidence_sha256 TEXT NOT NULL,
  approved_at TEXT NOT NULL,
  recorded_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sentinel_approvals_incident ON sentinel_ticket_approvals(source_incident_id);


-- Stable conversion identities survive deletion of a client or job. Never
-- recreate a deleted business record from an uncertain delivery retry.
CREATE TABLE IF NOT EXISTS website_conversion_receipts (
    event_id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL,
    job_id TEXT NOT NULL,
    client_id TEXT NOT NULL,
    created_at TEXT NOT NULL
);


-- New planning approvals carry immutable commercial terms. Historical
-- events keep NULL, which requires reconciliation, not guessed values.
ALTER TABLE tiquet_planning_outbox ADD COLUMN IF NOT EXISTS commercial_snapshot JSONB;
-- Approval-time organisation identity; historic NULL rows require explicit reconciliation.
ALTER TABLE tiquet_planning_outbox ADD COLUMN IF NOT EXISTS hub_organization_id TEXT;

-- Delivery acceptance and invoice review are separate from quote approval.
-- Receipts preserve historical evidence without inventing acceptance for old jobs.
CREATE TABLE IF NOT EXISTS job_delivery_acceptance (
 account_id TEXT NOT NULL, job_id TEXT NOT NULL,
 submission_id TEXT NOT NULL, evidence_reference TEXT NOT NULL,
 submitted_by TEXT NOT NULL, submitted_at TEXT NOT NULL,
 accepted_at TEXT, accepted_by TEXT,
 PRIMARY KEY(account_id,job_id)
);
CREATE TABLE IF NOT EXISTS job_invoice_drafts (
 account_id TEXT NOT NULL, job_id TEXT NOT NULL,
 fingerprint TEXT NOT NULL, created_at TEXT NOT NULL,
 approved_at TEXT, approved_by TEXT,
 PRIMARY KEY(account_id,job_id)
);

ALTER TABLE website_conversion_receipts ADD COLUMN IF NOT EXISTS payload_fingerprint TEXT;
-- Historical receipts remain NULL; never infer an acceptance reference.
ALTER TABLE website_conversion_receipts ADD COLUMN IF NOT EXISTS acceptance_reference_digest TEXT;

-- Actual outbound provider references, not customer supplied subject tokens.
CREATE TABLE IF NOT EXISTS ticket_mail_outbound_refs (
 message_id TEXT PRIMARY KEY,account_id TEXT NOT NULL,job_id TEXT NOT NULL,
 recipient TEXT NOT NULL,provider_receipt TEXT NOT NULL,recorded_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS ticket_mail_reply_receipts (
 provider_id TEXT PRIMARY KEY,fingerprint TEXT NOT NULL,job_id TEXT NOT NULL,
 account_id TEXT NOT NULL,message_id TEXT NOT NULL,received_at TEXT NOT NULL
);

-- A dispatch claim is durable. Uncertain outcomes require reconciliation,
-- not automatic resend after an arbitrary lease expires.
CREATE TABLE IF NOT EXISTS job_invoice_dispatches (
 account_id TEXT NOT NULL,job_id TEXT NOT NULL,
 fingerprint TEXT NOT NULL,recipient TEXT NOT NULL,
 state TEXT NOT NULL CHECK(state IN ('sending','sent','uncertain','not_sent')),
 started_at TEXT NOT NULL,finished_at TEXT,provider_message_id TEXT,
 PRIMARY KEY(account_id,job_id)
);

CREATE TABLE IF NOT EXISTS job_material_plans (
 account_id TEXT NOT NULL,job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE RESTRICT,
 lines JSONB NOT NULL,reviewed_by TEXT NOT NULL,reviewed_at TEXT NOT NULL,
 PRIMARY KEY(account_id,job_id)
);
CREATE TABLE IF NOT EXISTS job_stock_operations (
 operation_id TEXT PRIMARY KEY,account_id TEXT NOT NULL,job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE RESTRICT,
 approval_id TEXT NOT NULL,command JSONB NOT NULL,actor TEXT NOT NULL,
 status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','sending','retry','sent','blocked')),
 receipt JSONB,attempts INTEGER NOT NULL DEFAULT 0,next_attempt_at TIMESTAMPTZ,lease_until TIMESTAMPTZ,
 created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 finance_status TEXT NOT NULL DEFAULT 'pending'
);
CREATE INDEX IF NOT EXISTS idx_job_stock_operations_due ON job_stock_operations(status,next_attempt_at);

CREATE TABLE IF NOT EXISTS job_commercial_snapshots(
 account_id TEXT NOT NULL,job_id TEXT NOT NULL,project_id TEXT NOT NULL,
 revision BIGINT NOT NULL DEFAULT 1,payload JSONB NOT NULL,fingerprint TEXT NOT NULL,
 delivered_revision BIGINT NOT NULL DEFAULT 0,updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 PRIMARY KEY(account_id,job_id)
);

-- Immutable provider receipts and reviewed accounting adjustments. These
-- record externally verified payments/refunds, never initiate money movement.
ALTER TABLE payments ADD COLUMN IF NOT EXISTS payment_currency TEXT CHECK(payment_currency IN ('XCD','USD'));
CREATE TABLE IF NOT EXISTS verified_provider_payment_receipts(
 provider TEXT NOT NULL CHECK(provider='wipay'),
 provider_order_id TEXT NOT NULL,provider_transaction_id TEXT NOT NULL,
 account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
 job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE RESTRICT,
 payment_id TEXT NOT NULL UNIQUE REFERENCES payments(id) ON DELETE RESTRICT,
 currency TEXT NOT NULL CHECK(currency IN ('XCD','USD')),
 amount_minor BIGINT NOT NULL CHECK(amount_minor>0),
 fingerprint TEXT NOT NULL,initial_overpaid_minor BIGINT NOT NULL CHECK(initial_overpaid_minor>=0),
 paid_at TEXT NOT NULL,recorded_at TEXT NOT NULL,
 PRIMARY KEY(provider,provider_transaction_id),UNIQUE(provider,provider_order_id)
);
CREATE TABLE IF NOT EXISTS payment_adjustments(
 id TEXT PRIMARY KEY,account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
 job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE RESTRICT,
 request_id TEXT NOT NULL,kind TEXT NOT NULL CHECK(kind IN ('refund','credit_note')),
 payment_id TEXT REFERENCES payments(id) ON DELETE RESTRICT,
 amount_minor BIGINT NOT NULL CHECK(amount_minor>0),
 currency TEXT NOT NULL CHECK(currency IN ('XCD','USD')),
 evidence_reference TEXT NOT NULL,reason TEXT NOT NULL,fingerprint TEXT NOT NULL,
 proposed_by TEXT NOT NULL,proposed_at TEXT NOT NULL,state TEXT NOT NULL CHECK(state IN ('pending','approved')),
 approved_by TEXT,approved_at TEXT,
 UNIQUE(account_id,request_id),UNIQUE(account_id,kind,evidence_reference),
 CHECK((kind='refund' AND payment_id IS NOT NULL) OR (kind='credit_note' AND payment_id IS NULL)),
 CHECK((state='pending' AND approved_by IS NULL AND approved_at IS NULL) OR (state='approved' AND approved_by IS NOT NULL AND approved_at IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS payment_adjustments_job_idx ON payment_adjustments(account_id,job_id,state);
CREATE INDEX IF NOT EXISTS payment_adjustments_payment_idx ON payment_adjustments(payment_id) WHERE payment_id IS NOT NULL;
-- Legacy seven-column contract retained for original-image startup.
CREATE OR REPLACE VIEW job_payment_positions AS
 SELECT j.account_id,j.id AS job_id,ROUND(COALESCE(j.amount,0)::numeric*100)::bigint AS agreed_minor,
 COALESCE(p.gross_minor,0)::bigint AS gross_minor,
 COALESCE(a.refund_minor,0)::bigint AS refund_minor,
 COALESCE(a.credit_minor,0)::bigint AS credit_minor,
 COALESCE(a.adjustment_revision,0)::bigint AS adjustment_revision
 FROM jobs j
 LEFT JOIN LATERAL (SELECT SUM(ROUND(amount::numeric*100)) AS gross_minor FROM payments WHERE account_id=j.account_id AND jobId=j.id AND status='recorded') p ON TRUE
 LEFT JOIN LATERAL (SELECT SUM(amount_minor) FILTER(WHERE kind='refund') AS refund_minor,SUM(amount_minor) FILTER(WHERE kind='credit_note') AS credit_minor,COUNT(*) AS adjustment_revision FROM payment_adjustments WHERE account_id=j.account_id AND job_id=j.id AND state='approved') a ON TRUE;

-- Versioned financial reconciliation contract; new consumers must use v2.
CREATE OR REPLACE VIEW job_payment_positions_v2 AS
 SELECT j.account_id,j.id AS job_id,ROUND(COALESCE(j.amount,0)::numeric*100)::bigint AS agreed_minor,
 COALESCE(p.gross_minor,0)::bigint AS gross_minor,
 COALESCE(a.refund_minor,0)::bigint AS refund_minor,
 COALESCE(a.credit_minor,0)::bigint AS credit_minor,
 COALESCE(a.adjustment_revision,0)::bigint AS adjustment_revision,
 o.commercial_snapshot->>'currency' AS ledger_currency,
 CASE
   WHEN o.job_id IS NULL THEN (p.receipt_count>0 OR a.adjustment_revision>0 OR j.invoiceSentAt IS NOT NULL OR j.status='paid')
   ELSE (NOT COALESCE(o.commercial_snapshot->>'currency' IN ('XCD','USD'),false)
     OR w.n<>1 OR w.currency IS DISTINCT FROM o.commercial_snapshot->>'currency'
     OR EXISTS(SELECT 1 FROM payments x WHERE x.account_id=j.account_id AND x.jobId=j.id AND x.status='recorded' AND x.payment_currency IS DISTINCT FROM o.commercial_snapshot->>'currency')
     OR EXISTS(SELECT 1 FROM payment_adjustments x WHERE x.account_id=j.account_id AND x.job_id=j.id AND x.state='approved' AND x.currency IS DISTINCT FROM o.commercial_snapshot->>'currency'))
 END AS currency_conflict
 FROM jobs j
 LEFT JOIN tiquet_planning_outbox o ON o.account_id=j.account_id AND o.job_id=j.id
 CROSS JOIN LATERAL (SELECT count(*) n,min(currency) currency FROM settings WHERE account_id=j.account_id) w
 LEFT JOIN LATERAL (SELECT SUM(ROUND(amount::numeric*100)) AS gross_minor,COUNT(*) AS receipt_count FROM payments WHERE account_id=j.account_id AND jobId=j.id AND status='recorded') p ON TRUE
 LEFT JOIN LATERAL (SELECT SUM(amount_minor) FILTER(WHERE kind='refund') AS refund_minor,SUM(amount_minor) FILTER(WHERE kind='credit_note') AS credit_minor,COUNT(*) AS adjustment_revision FROM payment_adjustments WHERE account_id=j.account_id AND job_id=j.id AND state='approved') a ON TRUE;


-- Invoice dispatch receipts preserve the pre-send message identity and PDF digest.
ALTER TABLE job_invoice_dispatches ADD COLUMN IF NOT EXISTS dispatch_message_id TEXT;
ALTER TABLE job_invoice_dispatches ADD COLUMN IF NOT EXISTS invoice_issued_at TEXT;
ALTER TABLE job_invoice_dispatches ADD COLUMN IF NOT EXISTS pdf_sha256 TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_invoice_dispatch_message_id ON job_invoice_dispatches(dispatch_message_id) WHERE dispatch_message_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS job_invoice_dispatch_reconciliations(
 id TEXT PRIMARY KEY,account_id TEXT NOT NULL,job_id TEXT NOT NULL,
 fingerprint TEXT NOT NULL,message_id TEXT NOT NULL,
 action TEXT NOT NULL CHECK(action IN ('confirm_accepted','release_not_sent')),
 evidence_reference TEXT NOT NULL,actor TEXT NOT NULL,recorded_at TEXT NOT NULL
);

-- Signed provider notices are review references only, never trusted sender evidence.
CREATE TABLE IF NOT EXISTS support_mail_notices (
 inbox_id TEXT NOT NULL,email_id TEXT NOT NULL,thread_id TEXT NOT NULL,
 account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE RESTRICT,
 fingerprint TEXT NOT NULL,received_at TEXT NOT NULL,
 state TEXT NOT NULL DEFAULT 'manual_review' CHECK(state='manual_review'),
 PRIMARY KEY(inbox_id,email_id)
);
CREATE INDEX IF NOT EXISTS support_mail_notices_account_idx
 ON support_mail_notices(account_id,inbox_id,received_at DESC,email_id DESC);

-- Additive v3 provenance, legacy receipt fingerprints remain unchanged.
ALTER TABLE website_conversion_receipts ADD COLUMN IF NOT EXISTS commitment_id TEXT;
ALTER TABLE website_conversion_receipts ADD COLUMN IF NOT EXISTS commitment_digest TEXT;
ALTER TABLE website_conversion_receipts ADD COLUMN IF NOT EXISTS commitment_value_minor BIGINT;
ALTER TABLE website_conversion_receipts ADD COLUMN IF NOT EXISTS customer_organization_id TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS website_conversion_commitment_unique ON website_conversion_receipts(commitment_id) WHERE commitment_id IS NOT NULL;

-- Staff-declared Marketing reference, not a cross-service verified receipt.
-- Keep the claim after job deletion to prevent automatic duplicate creation.
CREATE TABLE IF NOT EXISTS marketing_manual_handoffs (
 account_id TEXT NOT NULL,
 enquiry_reference TEXT NOT NULL,
 job_id TEXT NOT NULL,
 client_id TEXT NOT NULL,
 recorded_by TEXT NOT NULL,
 recorded_at TEXT NOT NULL,
 PRIMARY KEY (account_id,enquiry_reference),
 UNIQUE (account_id,job_id)
);

-- Historical manual claims without a fingerprint require reconciliation.
ALTER TABLE marketing_manual_handoffs ADD COLUMN IF NOT EXISTS request_fingerprint TEXT;

-- Finance approval delegation audit (additive; reviewed staging migration).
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
