// Read-only, tenant-scoped dashboard summary. Never convert an ambiguous ledger.
export async function dashboardPaymentSummary(db, accountId) {
  const {rows} = await db.query(`
    WITH workspace AS (
      SELECT CASE WHEN COUNT(*)=1 AND MIN(currency) IN ('XCD','USD')
                  THEN MIN(currency) END AS currency
      FROM settings WHERE account_id=$1
    ), relevant AS (
      SELECT p.*, j.status, o.commercial_snapshot
      FROM job_payment_positions_v2 p
      JOIN jobs j ON j.id=p.job_id AND j.account_id=p.account_id
      LEFT JOIN tiquet_planning_outbox o ON o.account_id=p.account_id AND o.job_id=p.job_id
      WHERE p.account_id=$1
    ), totals AS (
      SELECT COALESCE(SUM(gross_minor-refund_minor),0) AS received_minor,
        COALESCE(SUM(GREATEST(agreed_minor-credit_minor-gross_minor+refund_minor,0))
          FILTER(WHERE status IN ('invoiced','completed','paid')),0) AS outstanding_minor
      FROM relevant
    ), receipts AS (
      SELECT COUNT(*) AS count
      FROM payments WHERE account_id=$1 AND status='recorded'
    )
    SELECT totals.*, receipts.count,
      CASE WHEN workspace.currency IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM relevant WHERE currency_conflict)
        AND NOT EXISTS (
          SELECT 1 FROM relevant r WHERE
          (r.gross_minor<>0 OR r.refund_minor<>0 OR r.credit_minor<>0 OR
            (r.agreed_minor<>0 AND r.status IN ('invoiced','completed','paid')))
          AND (r.commercial_snapshot->>'currency') IS DISTINCT FROM workspace.currency
        )
        AND NOT EXISTS (
          SELECT 1 FROM payments WHERE account_id=$1 AND status='recorded'
          AND amount<>0 AND payment_currency IS DISTINCT FROM workspace.currency
        )
        AND NOT EXISTS (
          SELECT 1 FROM payment_adjustments WHERE account_id=$1 AND state='approved'
          AND currency IS DISTINCT FROM workspace.currency
        )
        THEN workspace.currency END AS currency
    FROM totals CROSS JOIN receipts CROSS JOIN workspace
  `,[accountId]);
  const row=rows[0];
  return {received:Number(row.received_minor)/100,count:Number(row.count),
    outstandingInvoices:Number(row.outstanding_minor)/100,currency:row.currency||null};
}
