import {assertLinkedFinanceOwner} from './financeOwner.js';
import {randomUUID,createHash} from 'node:crypto';
import {assertInvoiceApproved,invoiceDraftFingerprint} from './jobCommercialLifecycle.js';
import {invoiceRecipient,validateInvoice,renderInvoicePdf,invoiceReference} from './invoiceDocuments.js';
import {invoiceBccForWorkspace} from './billingOptions.js';

const fail=(message,statusCode=409)=>{throw Object.assign(Error(message),{statusCode});};
const safe=(s,n)=>typeof s==='string'&&s.trim()===s&&s.length>0&&s.length<=n&&!/[\x00-\x1f\x7f]/.test(s);
const normal=s=>{if(typeof s!=='string')return '';const v=s.trim(),i=v.lastIndexOf('@');return i>0?v.slice(0,i)+'@'+v.slice(i+1).toLowerCase():'';};
export function acceptedInvoiceRecipient(result,recipient,messageId){
 return result?.success===true&&result.skipped!==true&&result.messageId===messageId&&
  Array.isArray(result.accepted)&&result.accepted.some(x=>normal(x)===normal(recipient))&&
  !(Array.isArray(result.rejected)&&result.rejected.some(x=>normal(x)===normal(recipient)));
}
async function lockJob(tx,accountId,jobId){
 const j=await tx.prepare('SELECT * FROM jobs WHERE id=? AND account_id=? FOR UPDATE').get(jobId,accountId);
 if(!j)fail('Job not found',404);return j;
}
async function audit(tx,accountId,jobId,actor,message,now){
 await tx.prepare('INSERT INTO activity_logs(id,job_id,action,timestamp,"user",account_id) VALUES(?,?,?,?,?,?)').run(randomUUID(),jobId,message,now,actor,accountId);
}
async function recordAccepted(tx,{accountId,jobId,fp,messageId,recipient,issuedAt,sentAt,actor,allowedStates}){
 const updated=await tx.query("UPDATE job_invoice_dispatches SET state='sent',provider_message_id=$1,finished_at=$2 WHERE account_id=$3 AND job_id=$4 AND fingerprint=$5 AND dispatch_message_id=$1 AND state=ANY($6::text[]) RETURNING job_id",[messageId,new Date().toISOString(),accountId,jobId,fp,allowedStates]);
 if(updated.rowCount!==1)fail('Dispatch receipt state changed');
 await tx.prepare('UPDATE jobs SET invoiceIssuedAt=COALESCE(invoiceIssuedAt,?),invoiceSentAt=?,invoiceSentTo=?,invoiceSendingAt=NULL WHERE id=? AND account_id=?').run(issuedAt,sentAt,recipient,jobId,accountId);
 await tx.prepare('INSERT INTO ticket_mail_outbound_refs(message_id,account_id,job_id,recipient,provider_receipt,recorded_at) VALUES(?,?,?,?,?,?)').run(messageId,accountId,jobId,recipient,messageId,sentAt);
 await audit(tx,accountId,jobId,actor,'Invoice '+invoiceReference(jobId)+' acceptance recorded',sentAt);
}
export async function dispatchApprovedInvoice({db,accountId,jobId,actor,loadContext,sendDocument,afterIssue=async()=>{},now=()=>new Date().toISOString()}){
 let claim,invoked=false;
 try{
  claim=await db.transaction(async tx=>{
   await lockJob(tx,accountId,jobId);
   const context=await loadContext(jobId,accountId,tx);
   if(!context?.job)fail('Job not found',404);
   const {job,client,settings,paidAmount}=context;
   if(job.invoiceSentAt)fail('Invoice already issued; use documented adjustment or resend process.');
   if(!['review','invoiced','completed'].includes(job.status))fail('Job is not ready for invoicing.');
   await assertInvoiceApproved(tx,context);
   const recipient=invoiceRecipient(job,client),issue=validateInvoice({...job,status:'invoiced'},recipient);
   if(issue||!safe(recipient,254)||/[<>,;]/.test(recipient))fail(issue||'Invalid invoice recipient.');
   const existing=await tx.prepare('SELECT state FROM job_invoice_dispatches WHERE account_id=? AND job_id=?').get(accountId,jobId);
   if(existing)fail('Invoice dispatch exists. Reconcile delivery before another send.');
   const started=now(),issuedAt=job.invoiceIssuedAt||started,fp=invoiceDraftFingerprint(context);
   const messageId='<'+randomUUID()+'@invoice.v79sl.com>';
   // Render and bind exact bytes before claiming; no provider I/O under locks.
   const pdf=await renderInvoicePdf({job,client,settings,issuedAt,paidAmount});
   const pdfDigest=createHash('sha256').update(pdf).digest('hex');
   await tx.prepare("INSERT INTO job_invoice_dispatches(account_id,job_id,fingerprint,recipient,state,started_at,dispatch_message_id,invoice_issued_at,pdf_sha256) VALUES(?,?,?,?,'sending',?,?,?,?)").run(accountId,jobId,fp,recipient,started,messageId,issuedAt,pdfDigest);
   await tx.prepare('UPDATE jobs SET invoiceSendingAt=? WHERE id=? AND account_id=?').run(started,jobId,accountId);
   return {context,recipient,fp,messageId,started,issuedAt,pdf};
  })();
  const {context,recipient,messageId,fp,started,issuedAt,pdf}=claim,{job,settings}=context,number=invoiceReference(jobId);
  const amount=new Intl.NumberFormat('en-GB',{style:'currency',currency:settings.currency}).format(Number(job.amount));
  const bcc=invoiceBccForWorkspace(settings,recipient);
  invoked=true;
  const result=await sendDocument({to:recipient,bcc,companyName:settings.name||'V79 Tiquet',number,title:job.title,amount,pdf,filename:number+'.pdf',messageId});
  if(!acceptedInvoiceRecipient(result,recipient,messageId)){
   // Only the trusted helper's explicit pre-send configuration skip is
   // definitively not sent. All other failures remain uncertain.
   await db.prepare("UPDATE job_invoice_dispatches SET state=?,finished_at=? WHERE account_id=? AND job_id=? AND fingerprint=? AND dispatch_message_id=? AND state='sending'").run(result?.success===false&&result.skipped===true&&!result.messageId&&!result.accepted?.length?'not_sent':'uncertain',now(),accountId,jobId,fp,messageId);
   fail('Invoice dispatch requires reconciliation; no automatic retry.',503);
  }
  const sentAt=now();
  await db.transaction(async tx=>{
   await lockJob(tx,accountId,jobId);
   await recordAccepted(tx,{accountId,jobId,fp,messageId,recipient,issuedAt,sentAt,actor,allowedStates:['sending']});
  })();
  let lifecyclePending=false;
  try{await afterIssue(jobId,accountId,actor);}catch{lifecyclePending=true;}
  return {success:true,invoice:number,sentTo:recipient,sentAt,lifecyclePending};
 }catch(error){
  if(claim)await db.prepare("UPDATE job_invoice_dispatches SET state=?,finished_at=? WHERE account_id=? AND job_id=? AND fingerprint=? AND dispatch_message_id=? AND state='sending'").run(invoked?'uncertain':'not_sent',now(),accountId,jobId,claim.fp,claim.messageId).catch(()=>{});
  throw error;
 }
}
export async function invoiceDispatchStatus(db,accountId,jobId){
 const j=await db.prepare('SELECT id FROM jobs WHERE id=? AND account_id=?').get(jobId,accountId);if(!j)fail('Job not found',404);
 return await db.prepare('SELECT fingerprint,recipient,state,started_at,finished_at,dispatch_message_id,pdf_sha256,provider_message_id FROM job_invoice_dispatches WHERE account_id=? AND job_id=?').get(accountId,jobId)||null;
}
// Human-reviewed provider evidence only. Does not contact SMTP or resend.
// Known-not-sent claims can be archived and explicitly released; uncertain
// claims are never reset to allow a second dispatch.
export async function reconcileInvoiceDispatch(db,{accountId,jobId,actor,fingerprint,action,messageId,evidenceReference,now=new Date().toISOString()}){
 if(!safe(fingerprint,64)||!safe(messageId,180)||!safe(evidenceReference,500)||!['confirm_accepted','release_not_sent'].includes(action))fail('Complete reconciliation evidence required',422);
 return db.transaction(async tx=>{
  await lockJob(tx,accountId,jobId);await assertLinkedFinanceOwner(tx,accountId,actor);
  const row=(await tx.query('SELECT * FROM job_invoice_dispatches WHERE account_id=$1 AND job_id=$2 FOR UPDATE',[accountId,jobId])).rows[0];
  if(!row||row.fingerprint!==fingerprint||row.dispatch_message_id!==messageId)fail('Dispatch identity does not match');
  if(row.state==='sent'&&action==='confirm_accepted')return {state:'sent',duplicate:true};
  if(action==='release_not_sent'&&row.state!=='not_sent')fail('Only a definitive not-sent claim can be released');
  if(action==='confirm_accepted'&&(!['uncertain','sending'].includes(row.state)||!row.invoice_issued_at||!row.pdf_sha256||(row.state==='sending'&&Date.parse(now)-Date.parse(row.started_at)<300000)))fail('Dispatch is not eligible for evidence reconciliation');
  await tx.query('INSERT INTO job_invoice_dispatch_reconciliations(id,account_id,job_id,fingerprint,message_id,action,evidence_reference,actor,recorded_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)',[randomUUID(),accountId,jobId,fingerprint,messageId,action,evidenceReference,actor,now]);
  if(action==='release_not_sent'){
   await tx.prepare('DELETE FROM job_invoice_dispatches WHERE account_id=? AND job_id=? AND dispatch_message_id=?').run(accountId,jobId,messageId);
   await tx.prepare('UPDATE jobs SET invoiceSendingAt=NULL WHERE id=? AND account_id=?').run(jobId,accountId);
   // A fresh draft approval is required even if the content has not changed.
   await tx.prepare('UPDATE job_invoice_drafts SET approved_at=NULL,approved_by=NULL WHERE account_id=? AND job_id=?').run(accountId,jobId);
   await audit(tx,accountId,jobId,actor,'Definitively not-sent invoice claim released after review',now);
   return {state:'released',requiresFreshApproval:true};
  }
  await recordAccepted(tx,{accountId,jobId,fp:fingerprint,messageId,recipient:row.recipient,issuedAt:row.invoice_issued_at,sentAt:now,actor,allowedStates:['sending','uncertain']});
  return {state:'sent',reviewedEvidence:true};
 })();
}
