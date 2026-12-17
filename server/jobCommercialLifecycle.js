import {createHash,randomUUID} from "node:crypto";

export class CommercialWorkflowError extends Error {
  constructor(message,statusCode=409){super(message);this.statusCode=statusCode;}
}
const reject=(message,status)=>{throw new CommercialWorkflowError(message,status)};
export function moneyMinor(value) {
  if(typeof value!=="number"||!Number.isFinite(value)||value<0||
     !Number.isSafeInteger(Math.round(value*100))||Math.abs(value*100-Math.round(value*100))>1e-5)
    reject("Invalid monetary amount",422);
  return Math.round(value*100);
}
export function invoiceDraftFingerprint({job,client,settings,paidAmount}) {
  if(!job||!job.account_id||!job.id)reject("Missing job identity");
  const currency=String(settings?.currency||"").toUpperCase();
  if(!["XCD","USD"].includes(currency))reject("Record invoice currency",422);
  const recipient=String(job.clientEmail||client?.email||"").trim();
  if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipient))reject("Record valid invoice recipient",422);
  return createHash("sha256").update(JSON.stringify([
    job.account_id,job.id,job.clientId||null,job.client,recipient,
    client?.name||null,client?.company||null,client?.address||null,
    moneyMinor(Number(job.amount)),currency,job.title,job.description,job.lineItems,
    job.invoiceNotes,job.depositPolicy,moneyMinor(Number(paidAmount||0)),
    settings?.name,settings?.address,settings?.email,settings?.phone,
    settings?.paymentTerms,settings?.taxRate,settings?.invoiceCopyEmail
  ])).digest("hex");
}
export async function assertDeliveryAccepted(db,accountId,jobId){
  const r=await db.prepare("SELECT accepted_at FROM job_delivery_acceptance WHERE account_id=? AND job_id=?").get(accountId,jobId);
  if(!r?.accepted_at)reject("Customer delivery acceptance is required.");
  return r.accepted_at;
}
export async function assertInvoiceApproved(db,context){
  const {job}=context;
  if(job.financereviewstatus==="review_required"||job.financeReviewStatus==="review_required")
    reject("Resolve the outstanding finance review before invoicing.");
  await assertDeliveryAccepted(db,job.account_id,job.id);
  const r=await db.prepare("SELECT fingerprint,approved_at FROM job_invoice_drafts WHERE account_id=? AND job_id=?").get(job.account_id,job.id);
  if(!r?.approved_at||r.fingerprint!==invoiceDraftFingerprint(context))reject("Approve the current invoice draft before sending.");
  return r.approved_at;
}
export async function submitDelivery(db,{accountId,jobId,actor,evidenceReference,now=new Date().toISOString()}){
  if(!actor||typeof evidenceReference!=="string"||!evidenceReference.trim()||evidenceReference.length>500)reject("Delivery evidence and an authorised reviewer are required.",422);
  return db.transaction(async tx=>{
    const job=await tx.prepare("SELECT id,status,quoteApproved FROM jobs WHERE id=? AND account_id=? FOR UPDATE").get(jobId,accountId);
    if(!job)reject("Job not found",404);
    if(!job.quoteApproved||!["in-progress","review","completed"].includes(job.status))reject("Approved work must be ready for customer acceptance.");
    const prior=await tx.prepare("SELECT submission_id,evidence_reference,accepted_at FROM job_delivery_acceptance WHERE account_id=? AND job_id=?").get(accountId,jobId);
    if(prior){if(prior.evidence_reference!==evidenceReference.trim())reject("Existing delivery submission requires explicit reconciliation");return {submissionId:prior.submission_id,acceptedAt:prior.accepted_at};}
    const id=randomUUID();
    await tx.prepare("INSERT INTO job_delivery_acceptance(account_id,job_id,submission_id,evidence_reference,submitted_by,submitted_at) VALUES(?,?,?,?,?,?)").run(accountId,jobId,id,evidenceReference.trim(),actor,now);
    return {submissionId:id,acceptedAt:null};
  })();
}
export async function acceptDelivery(db,{accountId,jobId,submissionId,portalToken,now=new Date().toISOString()}){
  return db.transaction(async tx=>{
    const job=await tx.prepare("SELECT id,status,secureTokenExpires FROM jobs WHERE id=? AND account_id=? AND secureToken=? AND secureTokenRevokedAt IS NULL FOR UPDATE").get(jobId,accountId,portalToken);
    if(!job||job.status==="cancelled"||!(Date.parse(job.secureTokenExpires)>Date.parse(now)))reject("Invalid or expired customer link",404);
    const prior=await tx.prepare("SELECT submission_id,accepted_at FROM job_delivery_acceptance WHERE account_id=? AND job_id=?").get(accountId,jobId);
    if(!prior||prior.submission_id!==submissionId)reject("Delivery submission unavailable");
    if(!prior.accepted_at)await tx.prepare("UPDATE job_delivery_acceptance SET accepted_at=?,accepted_by='client-portal' WHERE account_id=? AND job_id=? AND submission_id=?").run(now,accountId,jobId,submissionId);
    return {acceptedAt:prior.accepted_at||now};
  })();
}
export async function prepareInvoiceDraft(db,context,{actor,now=new Date().toISOString()}={}){
  const {job}=context;
  if(!actor)reject("An authenticated invoice preparer is required.",403);
  await assertDeliveryAccepted(db,job.account_id,job.id);
  const fingerprint=invoiceDraftFingerprint(context);
  await db.prepare(`INSERT INTO job_invoice_drafts(account_id,job_id,fingerprint,created_at,created_by) VALUES(?,?,?,?,?)
    ON CONFLICT(account_id,job_id) DO UPDATE SET fingerprint=EXCLUDED.fingerprint,created_at=EXCLUDED.created_at,
    created_by=EXCLUDED.created_by,approved_at=NULL,approved_by=NULL
    WHERE job_invoice_drafts.fingerprint<>EXCLUDED.fingerprint`).run(job.account_id,job.id,fingerprint,now,actor);
  return {fingerprint};
}
export async function approveInvoiceDraft(db,context,{actor,fingerprint,now=new Date().toISOString()}){
  const {job}=context;
  if(job.financereviewstatus==="review_required"||job.financeReviewStatus==="review_required")
    reject("Resolve the outstanding finance review before approving the invoice.");
  if(!actor||fingerprint!==invoiceDraftFingerprint(context))reject("Invoice changed; review the current draft.");
  await assertDeliveryAccepted(db,job.account_id,job.id);
  const draft=await db.prepare("SELECT created_by,approved_at,approved_by FROM job_invoice_drafts WHERE account_id=? AND job_id=? AND fingerprint=?").get(job.account_id,job.id,fingerprint);
  if(!draft)reject("Prepare the current draft before approving.");
  if(draft.created_by===actor)reject("A different authorised team member must approve this invoice.",403);
  if(draft.approved_at)return {approvedAt:draft.approved_at,alreadyApproved:true};
  const result=await db.prepare("UPDATE job_invoice_drafts SET approved_at=?,approved_by=? WHERE account_id=? AND job_id=? AND fingerprint=? AND approved_at IS NULL").run(now,actor,job.account_id,job.id,fingerprint);
  if(result.changes!==1)reject("Invoice approval changed; refresh and review again.");
  return {approvedAt:now,alreadyApproved:false};
}
