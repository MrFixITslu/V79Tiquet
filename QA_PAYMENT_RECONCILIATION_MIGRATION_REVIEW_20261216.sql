-- REVIEW ONLY: not applied to production. Validate against baseline schema and disposable database.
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
CREATE OR REPLACE VIEW job_payment_positions AS
 SELECT j.account_id,j.id AS job_id,ROUND(COALESCE(j.amount,0)::numeric*100)::bigint AS agreed_minor,
 COALESCE(p.gross_minor,0)::bigint AS gross_minor,
 COALESCE(a.refund_minor,0)::bigint AS refund_minor,
 COALESCE(a.credit_minor,0)::bigint AS credit_minor,
 COALESCE(a.adjustment_revision,0)::bigint AS adjustment_revision
 FROM jobs j
 LEFT JOIN LATERAL (SELECT SUM(ROUND(amount::numeric*100)) AS gross_minor FROM payments WHERE account_id=j.account_id AND jobId=j.id AND status='recorded') p ON TRUE
 LEFT JOIN LATERAL (SELECT SUM(amount_minor) FILTER(WHERE kind='refund') AS refund_minor,SUM(amount_minor) FILTER(WHERE kind='credit_note') AS credit_minor,COUNT(*) AS adjustment_revision FROM payment_adjustments WHERE account_id=j.account_id AND job_id=j.id AND state='approved') a ON TRUE;
