import {settlementPosition} from "./paymentReconciliation.js";

const currencies=["XCD","USD"];
const invoiceStages=new Set(["invoiced","completed","paid"]);
const integer=v=>typeof v==="number"&&Number.isSafeInteger(v)&&v>=0;
const minor=v=>typeof v==="string"&&/^\d+$/.test(v)&&Number.isSafeInteger(Number(v))?Number(v):integer(v)?v:null;
const empty=()=>({jobs:0,invoiceStageJobs:0,dispatchConfirmedJobs:0,grossMinor:0,refundMinor:0,netReceivedMinor:0,invoiceStageValueMinor:0,invoiceStageCreditMinor:0,invoiceStageOutstandingMinor:0,overpaidMinor:0,cancelledNetMinor:0,preInvoiceNetMinor:0});
export function projectSettlementDashboard(rows) {
 const totals={XCD:empty(),USD:empty()};
 const unavailable=()=>({version:1,status:"unavailable",jobCount:null,classifiedCount:null,reconciliationCount:null,currencies:null});
 if(!Array.isArray(rows)||rows.length>10000)return unavailable();
 const ids=new Set();let classified=0,reconciliation=0;
 for(const r of rows){
  if(!r||typeof r.job_id!=="string"||!r.job_id||ids.has(r.job_id))return unavailable();
  ids.add(r.job_id);
  const currency=r.currency;
  const [agreed,gross,refund,credit,revision]=[r.agreed_minor,r.gross_minor,r.refund_minor,r.credit_minor,r.adjustment_revision].map(minor);
  if(!currencies.includes(currency)||r.currency_conflict!==false||[agreed,gross,refund,credit,revision].some(n=>n===null)||refund>gross||credit>agreed){reconciliation++;continue;}
  const p=settlementPosition({grossMinor:gross,refundMinor:refund,creditMinor:credit,adjustmentRevision:revision,agreedValueMinor:agreed});
  const invoiceStage=invoiceStages.has(r.status);
  // Job status is not proof that a document was issued. Count only durable dispatch evidence.
  const dispatched=r.dispatch_confirmed===true;
  if((r.status==="paid"&&p.status!=="settled")||(dispatched&&!invoiceStage)||r.dispatch_uncertain===true){reconciliation++;continue;}
  const t=totals[currency];classified++;
  t.jobs++;
  t.grossMinor+=p.grossMinor;t.refundMinor+=p.refundMinor;t.netReceivedMinor+=p.paidMinor;
  if(invoiceStage){t.invoiceStageJobs++;t.invoiceStageValueMinor+=p.invoiceMinor;t.invoiceStageCreditMinor+=p.creditMinor;t.invoiceStageOutstandingMinor+=p.outstandingMinor;}
  if(dispatched)t.dispatchConfirmedJobs++;
  t.overpaidMinor+=p.overpaidMinor;
  if(r.status==="cancelled")t.cancelledNetMinor+=p.paidMinor;
  else if(!invoiceStage)t.preInvoiceNetMinor+=p.paidMinor;
  if(!Object.values(t).every(integer))return unavailable();
 }
 return {version:1,status:reconciliation?"partial":"complete",jobCount:rows.length,classifiedCount:classified,reconciliationCount:reconciliation,currencies:Object.fromEntries(currencies.map(c=>[c,totals[c].jobs||!rows.length?totals[c]:null]))};
}

// One read-only statement, a consistent snapshot of existing job positions.
// The planning snapshot must identify currency; never infer historical currency from current settings.
export async function readSettlementDashboard(db,accountId){
 const {rows}=await db.query(`
 SELECT p.job_id,j.status,p.agreed_minor::text,p.gross_minor::text,p.refund_minor::text,
        p.credit_minor::text,p.adjustment_revision::text,
        o.currency,
        (p.currency_conflict OR o.n<>1 OR w.n<>1 OR o.currency IS DISTINCT FROM w.currency OR EXISTS(
          SELECT 1 FROM payments x WHERE x.account_id=p.account_id AND x.jobId=p.job_id AND x.status='recorded'
            AND x.amount<>0 AND x.payment_currency IS DISTINCT FROM o.currency
        ) OR EXISTS(
          SELECT 1 FROM payment_adjustments a WHERE a.account_id=p.account_id AND a.job_id=p.job_id
            AND a.state='approved' AND a.currency IS DISTINCT FROM o.currency
        )) AS currency_conflict,
        EXISTS(SELECT 1 FROM job_invoice_dispatches d WHERE d.account_id=p.account_id AND d.job_id=p.job_id
          AND d.state='sent' AND d.provider_message_id IS NOT NULL AND d.provider_message_id=d.dispatch_message_id
          AND d.pdf_sha256 ~ '^[0-9a-f]{64}$' AND d.invoice_issued_at IS NOT NULL) AS dispatch_confirmed,
        EXISTS(SELECT 1 FROM job_invoice_dispatches d WHERE d.account_id=p.account_id AND d.job_id=p.job_id
          AND (d.state IN ('sending','uncertain') OR (d.state='sent' AND NOT COALESCE(d.provider_message_id=d.dispatch_message_id AND d.pdf_sha256 ~ '^[0-9a-f]{64}$' AND d.invoice_issued_at IS NOT NULL,false)))) AS dispatch_uncertain
 FROM job_payment_positions_v2 p JOIN jobs j ON j.id=p.job_id AND j.account_id=p.account_id
 CROSS JOIN LATERAL (SELECT count(*) n,min(commercial_snapshot->>'currency') currency
   FROM tiquet_planning_outbox WHERE account_id=p.account_id AND job_id=p.job_id) o
 CROSS JOIN LATERAL (SELECT count(*) n,min(currency) currency FROM settings WHERE account_id=p.account_id) w
 WHERE p.account_id=$1
 ORDER BY p.job_id LIMIT 10001
 `,[accountId]);
 return projectSettlementDashboard(rows);
}
