import {randomUUID,createHash} from 'node:crypto';
import {moneyMinor} from './jobCommercialLifecycle.js';
import {assertLinkedFinanceOwner,assertAdjustmentApprover} from './financeOwner.js';
import {queueTiquetFinanceReviewEvent} from './tiquetFinanceReviewGateway.js';

const bad=(message,code='PAYMENT_RECONCILIATION',status=409)=>{throw Object.assign(Error(message),{code,status,statusCode:status})};
const text=(v,max=180)=>typeof v==='string'&&v.trim()===v&&v.length>0&&v.length<=max&&!/[\x00-\x1f\x7f]/.test(v);
const amount=n=>Number.isSafeInteger(n)&&n>0&&n<=100000000000;
const fingerprint=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');

export function settlementPosition({grossMinor,refundMinor,creditMinor,adjustmentRevision,agreedValueMinor}){
 if(![grossMinor,refundMinor,creditMinor,adjustmentRevision,agreedValueMinor].every(n=>Number.isSafeInteger(n)&&n>=0)||refundMinor>grossMinor||creditMinor>agreedValueMinor)bad('Financial evidence requires reconciliation');
 const paidMinor=grossMinor-refundMinor,invoiceMinor=agreedValueMinor-creditMinor;
 return {grossMinor,refundMinor,creditMinor,adjustmentRevision,paidMinor,invoiceMinor,overpaidMinor:Math.max(0,paidMinor-invoiceMinor),outstandingMinor:Math.max(0,invoiceMinor-paidMinor),status:paidMinor===invoiceMinor?'settled':paidMinor>invoiceMinor?'overpayment':'outstanding'};
}
export function validatedPaymentPosition(row){
 if(!row)bad('Job unavailable','JOB_NOT_FOUND',404);
 if(row.currency_conflict!==false)bad('Payment currency requires explicit reconciliation','PAYMENT_CURRENCY_MISMATCH');
 return settlementPosition({grossMinor:Number(row.gross_minor),refundMinor:Number(row.refund_minor),creditMinor:Number(row.credit_minor),adjustmentRevision:Number(row.adjustment_revision),agreedValueMinor:Number(row.agreed_minor)});
}
export async function paymentPosition(db,accountId,jobId){
 const row=(await db.query('SELECT gross_minor,refund_minor,credit_minor,adjustment_revision,agreed_minor,ledger_currency,currency_conflict FROM job_payment_positions_v2 WHERE account_id=$1 AND job_id=$2',[accountId,jobId])).rows[0];
 return validatedPaymentPosition(row);
}
async function lockJob(tx,accountId,jobId){
 const job=await tx.prepare('SELECT * FROM jobs WHERE id=? AND account_id=? FOR UPDATE').get(jobId,accountId);
 if(!job)bad('Job unavailable','JOB_NOT_FOUND',404);
 return job;
}
export async function currencyFor(tx,accountId,jobId){
 // Serialize settings changes against monetary writes and quote approval.
 await tx.query('SELECT id FROM accounts WHERE id=$1 FOR SHARE',[accountId]);
 const rows=(await tx.query('SELECT a.hub_organization_id,s.currency,p.commercial_snapshot FROM accounts a LEFT JOIN settings s ON s.account_id=a.id LEFT JOIN tiquet_planning_outbox p ON p.account_id=a.id AND p.job_id=$2 WHERE a.id=$1',[accountId,jobId])).rows;
 const row=rows[0];
 if(rows.length!==1||!row||!['XCD','USD'].includes(row.currency)||row.commercial_snapshot?.currency!==row.currency)bad('Approved invoice currency requires reconciliation','PAYMENT_CURRENCY_MISMATCH');
 return row;
}
async function audit(tx,accountId,jobId,actor,message,now){
 await tx.prepare('INSERT INTO activity_logs (id,job_id,action,timestamp,"user",account_id) VALUES (?,?,?,?,?,?)').run(randomUUID(),jobId,message,now,actor,accountId);
}

// The caller obtains the order from the authenticated Hub status API,
// never from a customer-supplied payment payload. No provider request here.
export async function persistVerifiedProviderPayment(db,{accountId,jobId,order,now=new Date().toISOString()}){
 const transactionId=order?.providerTransactionId;
 if(order?.providerEnvironment!=='live')bad('Sandbox payments are not posted','SANDBOX_PAYMENT_VERIFIED');
 if(order?.provider!=='wipay'||order.sourceApp!=='tiquet'||order.kind!=='invoice'||order.status!=='paid'||order.subjectReference!==jobId||order.externalReference!==jobId||!text(order.id,64)||!text(transactionId,120)||!text(order.organizationId)||!['XCD','USD'].includes(order.currency)||typeof order.paidAt!=='string'||!Number.isFinite(Date.parse(order.paidAt))||Date.parse(order.paidAt)>Date.now()+60000)bad('Verified payment evidence invalid','INVALID_VERIFIED_PAYMENT',422);
 const amountMinor=moneyMinor(order.amount);
 if(!amount(amountMinor))bad('Verified payment amount invalid','INVALID_VERIFIED_PAYMENT',422);
 const fp=fingerprint([order.provider,order.id,transactionId,accountId,jobId,order.organizationId,order.currency,amountMinor,order.paidAt]);
 return db.transaction(async tx=>{
  const job=await lockJob(tx,accountId,jobId);
  const scope=await currencyFor(tx,accountId,jobId);
  if(scope.hub_organization_id!==order.organizationId||scope.currency!==order.currency)bad('Verified payment scope mismatch','PAYMENT_SCOPE',403);
  // Global provider identifiers, not scoped to a tenant/job. Both locks
  // use fixed order; uniqueness is also enforced by the database.
  for(const key of ['wipay:order:'+order.id,'wipay:transaction:'+transactionId])await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[key]);
  const matches=(await tx.query("SELECT * FROM verified_provider_payment_receipts WHERE provider='wipay' AND (provider_order_id=$1 OR provider_transaction_id=$2)",[order.id,transactionId])).rows;
  if(matches.length){
   if(matches.length!==1||matches[0].fingerprint!==fp||matches[0].account_id!==accountId||matches[0].job_id!==jobId)bad('Provider payment identity already recorded; reconciliation required','PROVIDER_REFERENCE_CONFLICT');
   return {id:matches[0].payment_id,job,duplicate:true,position:await paymentPosition(tx,accountId,jobId)};
  }
  // Legacy rows lack exact order binding. Never silently claim or duplicate them.
  const legacy=(await tx.query("SELECT id FROM payments WHERE reference=$1 AND method='card_external' LIMIT 1",[transactionId])).rows[0];
  if(legacy)bad('Historical provider payment requires manual reconciliation','LEGACY_PROVIDER_REVIEW');
  if(job.status==='cancelled'||moneyMinor(Number(job.amount))<=0)bad('Job cannot accept automatic provider posting','JOB_REVIEW_REQUIRED');
  const id=randomUUID(),ffproEventId=randomUUID();
  await tx.prepare("INSERT INTO payments(id,jobId,amount,method,reference,note,receivedAt,recordedAt,recordedBy,status,ffproSyncStatus,ffproEventId,account_id,payment_currency) VALUES(?,?,?,'card_external',?,?,?,?,'WiPay via V79 Billing','recorded','pending',?,?,?)").run(id,jobId,amountMinor/100,transactionId,'Verified V79 Billing order '+order.id,order.paidAt,now,ffproEventId,accountId,order.currency);
  const position=await paymentPosition(tx,accountId,jobId);
  await tx.query("INSERT INTO verified_provider_payment_receipts(provider,provider_order_id,provider_transaction_id,account_id,job_id,payment_id,currency,amount_minor,fingerprint,initial_overpaid_minor,paid_at,recorded_at) VALUES('wipay',$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)",[order.id,transactionId,accountId,jobId,id,order.currency,amountMinor,fp,position.overpaidMinor,order.paidAt,now]);
  if(job.depositPolicy==='twenty_percent'&&position.paidMinor>=Math.round(moneyMinor(Number(job.amount))/5))await tx.prepare('UPDATE jobs SET depositPaid=1 WHERE id=? AND account_id=?').run(jobId,accountId);
  await audit(tx,accountId,jobId,'WiPay via V79 Billing','Verified provider receipt '+order.id+(position.overpaidMinor?' — overpayment requires reconciliation':''),now);
  return {id,job,ffproEventId,duplicate:false,position};
 })();
}
export async function proposePaymentAdjustment(db,{accountId,jobId,actor,requestId,kind,paymentId=null,amountMinor,currency,evidenceReference,reason,now=new Date().toISOString()}){
 if(!text(requestId)||!['refund','credit_note'].includes(kind)||!amount(amountMinor)||!['XCD','USD'].includes(currency)||!text(evidenceReference,180)||!text(reason,500)||(kind==='refund'?!text(paymentId):paymentId!==null))bad('Complete adjustment evidence is required','INVALID_ADJUSTMENT',422);
 const fp=fingerprint([accountId,jobId,kind,paymentId,amountMinor,currency,evidenceReference,reason]);
 try {return await db.transaction(async tx=>{
  const job=await lockJob(tx,accountId,jobId);await assertLinkedFinanceOwner(tx,accountId,actor);
  const scope=await currencyFor(tx,accountId,jobId);
  if(scope.currency!==currency)bad('Adjustment currency mismatch');
  await paymentPosition(tx,accountId,jobId);
  const existing=(await tx.query('SELECT * FROM payment_adjustments WHERE account_id=$1 AND request_id=$2',[accountId,requestId])).rows[0];
  if(existing){if(existing.fingerprint!==fp)bad('Adjustment request conflict');return {adjustmentId:existing.id,fingerprint:fp,state:existing.state,duplicate:true};}
  if(kind==='credit_note'&&!job.invoiceSentAt)bad('Credit note requires an issued invoice');
  if(kind==='refund'&&!await tx.prepare("SELECT id FROM payments WHERE account_id=? AND jobId=? AND id=? AND status='recorded'").get(accountId,jobId,paymentId))bad('Original payment unavailable','PAYMENT_NOT_FOUND',404);
  const id=randomUUID();
  await tx.query("INSERT INTO payment_adjustments(id,account_id,job_id,request_id,kind,payment_id,amount_minor,currency,evidence_reference,reason,fingerprint,proposed_by,proposed_at,state) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'pending')",[id,accountId,jobId,requestId,kind,paymentId,amountMinor,currency,evidenceReference,reason,fp,actor,now]);
  await audit(tx,accountId,jobId,actor,'Adjustment proposed: '+kind+' '+id,now);
  return {adjustmentId:id,fingerprint:fp,state:'pending'};
 })();
 }catch(error){
  // Preserve database uniqueness under concurrent proposals. Translate only
  // this known business conflict; unrelated database failures remain failures.
  if(error?.code==='23505'&&error?.constraint==='payment_adjustments_account_id_kind_evidence_reference_key')
   bad('Evidence reference already recorded; review the existing adjustment.','ADJUSTMENT_EVIDENCE_CONFLICT');
  throw error;
 }
}
export async function approvePaymentAdjustment(db,{accountId,jobId,actor,adjustmentId,expectedFingerprint,now=new Date().toISOString()}){
 return db.transaction(async tx=>{
  const job=await lockJob(tx,accountId,jobId);await assertAdjustmentApprover(tx,accountId,actor);
  const row=(await tx.query('SELECT * FROM payment_adjustments WHERE id=$1 AND account_id=$2 AND job_id=$3 FOR UPDATE',[adjustmentId,accountId,jobId])).rows[0];
  if(!row)bad('Adjustment unavailable','NOT_FOUND',404);
  // Separation of duties: a proposer must never approve their own adjustment.
  if(row.proposed_by===actor)bad('A different authorised finance owner must approve this adjustment','SELF_APPROVAL_FORBIDDEN',403);
  if(row.fingerprint!==expectedFingerprint)bad('Adjustment changed; review again');
  if(row.state==='approved')return {adjustmentId,state:'approved',duplicate:true,position:await paymentPosition(tx,accountId,jobId)};
  const scope=await currencyFor(tx,accountId,jobId);
  if(scope.currency!==row.currency)bad('Adjustment currency mismatch');
  const position=await paymentPosition(tx,accountId,jobId),value=Number(row.amount_minor);
  if(row.kind==='refund'){
   const p=(await tx.query("SELECT amount,payment_currency FROM payments WHERE id=$1 AND account_id=$2 AND jobId=$3 AND status='recorded' FOR UPDATE",[row.payment_id,accountId,jobId])).rows[0];
   if(!p)bad('Original payment unavailable');
   if(p.payment_currency!==row.currency)bad('Historical payment currency requires explicit reconciliation');
   const prior=(await tx.query("SELECT COALESCE(SUM(amount_minor),0) AS amount FROM payment_adjustments WHERE payment_id=$1 AND state='approved' AND kind='refund'",[row.payment_id])).rows[0];
   if(value>moneyMinor(Number(p.amount))-Number(prior.amount))bad('Refund exceeds original payment');
  }else if(!job.invoiceSentAt||value>position.invoiceMinor)bad('Credit note exceeds issued invoice balance');
  await tx.query("UPDATE payment_adjustments SET state='approved',approved_by=$2,approved_at=$3 WHERE id=$1 AND state='pending'",[row.id,actor,now]);
  const next=await paymentPosition(tx,accountId,jobId);
  const depositPolicy=job.depositpolicy??job.depositPolicy;
  if(depositPolicy==='twenty_percent')await tx.query('UPDATE jobs SET depositpaid=$1 WHERE id=$2 AND account_id=$3',[next.paidMinor>=Math.round(moneyMinor(Number(job.amount))/5),jobId,accountId]);
  if(depositPolicy==='twenty_percent'&&next.paidMinor<Math.round(moneyMinor(Number(job.amount))/5)){
   const planning=(await tx.query("SELECT status,project_id FROM tiquet_planning_outbox WHERE account_id=$1 AND job_id=$2 FOR UPDATE",[accountId,jobId])).rows[0];
   if(planning&&['sent','sending','retry'].includes(planning.status)){
    const reviewReason=planning.status==='sent'
     ?'Approved adjustment reduced the qualifying deposit below policy after FFPRO project activation.'
     :'Approved adjustment reduced the qualifying deposit below policy while FFPRO delivery was in flight or uncertain.';
    const review=await queueTiquetFinanceReviewEvent(tx,{accountId,jobId,status:'review_required',reason:reviewReason,actor,now});
    if(!review.duplicate)await audit(tx,accountId,jobId,actor,'Finance review required: '+reviewReason,now);
   }
  }
  await audit(tx,accountId,jobId,actor,'Adjustment approved: '+row.kind+' '+row.id,now);
  return {adjustmentId,state:'approved',position:next};
 })();
}

export async function resolveTiquetFinanceReview(db,{accountId,jobId,actor,evidenceReference,reason,now=new Date().toISOString()}){
 if(!text(evidenceReference,180)||!text(reason,250))bad('Resolution evidence and reason are required','INVALID_FINANCE_REVIEW_RESOLUTION',422);
 return db.transaction(async tx=>{
  const job=await lockJob(tx,accountId,jobId);
  await assertLinkedFinanceOwner(tx,accountId,actor);
  const current=(await tx.query('SELECT financereviewstatus AS "financeReviewStatus",depositpolicy AS "depositPolicy",amount FROM jobs WHERE id=$1 AND account_id=$2',[jobId,accountId])).rows[0];
  if(!current)bad('Job unavailable','JOB_NOT_FOUND',404);
  if(current.financeReviewStatus==='resolved')return {status:'resolved',duplicate:true};
  if(current.financeReviewStatus!=='review_required')bad('No active financial review exists','FINANCE_REVIEW_NOT_ACTIVE');
  const position=await paymentPosition(tx,accountId,jobId);
  if(current.depositPolicy==='twenty_percent'&&position.paidMinor<Math.round(moneyMinor(Number(current.amount))/5))
   bad('The qualifying deposit shortfall must be corrected before resolving the hold','DEPOSIT_SHORTFALL');
  if(!['twenty_percent','waived'].includes(current.depositPolicy))
   bad('A qualifying deposit policy must be recorded before resolving the hold','DEPOSIT_POLICY_REQUIRED');
  await queueTiquetFinanceReviewEvent(tx,{accountId,jobId,status:'resolved',
   reason:'Finance review resolved: '+reason.trim()+'; evidence: '+evidenceReference.trim(),actor,now});
  await audit(tx,accountId,jobId,actor,'Finance review resolved with evidence '+evidenceReference.trim(),now);
  return {status:'resolved',duplicate:false,position};
 })();
}
