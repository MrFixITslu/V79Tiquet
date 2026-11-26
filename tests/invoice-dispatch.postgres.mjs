import assert from 'node:assert/strict';
import {randomUUID,createHash} from 'node:crypto';
import {acceptedInvoiceRecipient,dispatchApprovedInvoice,invoiceDispatchStatus,reconcileInvoiceDispatch} from '../server/invoiceDispatch.js';
import {prepareInvoiceDraft,approveInvoiceDraft,submitDelivery,acceptDelivery,assertInvoiceApproved} from '../server/jobCommercialLifecycle.js';
import {assertLinkedFinanceOwner} from '../server/financeOwner.js';
if(process.env.V79_INVOICE_QA_DISPOSABLE!=='yes'||process.env.DB_NAME!=='invoicedispatchqa'||process.env.DB_USER!=='invoicedispatchqa'||process.env.DB_HOST!=='127.0.0.1'||process.env.DATABASE_URL)throw Error('Disposable invoice database required');
const {default:db,ensureDbReady}=await import('../server/db.js');
const account='qa-invoice-account',other='qa-other-account',owner='qa-owner',legacy='qa-local-admin',manager='qa-manager',foreign='qa-other-owner';
const now=new Date().toISOString(),settings={currency:'XCD',name:'Synthetic workspace',email:'qa@example.invalid',invoiceCopyEmail:'copy@example.invalid',taxRate:0,paymentTerms:'Due on acceptance'};
const loadContext=async(id,accountId,executor=db)=>{
 const job=await executor.prepare('SELECT * FROM jobs WHERE id=? AND account_id=?').get(id,accountId);
 return {job,client:{name:'QA customer',address:'Fixture address'},settings,paidAmount:0};
};
const state=jobId=>invoiceDispatchStatus(db,account,jobId);
const jobRow=jobId=>db.prepare('SELECT * FROM jobs WHERE id=? AND account_id=?').get(jobId,account);
async function seed(){
 const id=randomUUID(),token=randomUUID();
 await db.prepare('INSERT INTO jobs(id,account_id,title,client,clientEmail,status,createdAt,priority,quoteApproved,amount,depositPolicy,secureToken,secureTokenExpires) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)').run(id,account,'Synthetic invoice','QA customer','customer@example.invalid','review',now,'medium',1,100,'waived',token,new Date(Date.now()+3600000).toISOString());
 const submitted=await submitDelivery(db,{accountId:account,jobId:id,actor:owner,evidenceReference:'fixture-delivery'});
 await acceptDelivery(db,{accountId:account,jobId:id,submissionId:submitted.submissionId,portalToken:token});
 const context=await loadContext(id,account);
 const draft=await prepareInvoiceDraft(db,context);
 await approveInvoiceDraft(db,context,{actor:owner,fingerprint:draft.fingerprint});
 return id;
}
const attempt=(jobId,sendDocument,overrides={})=>dispatchApprovedInvoice({db,accountId:account,jobId,actor:owner,loadContext,sendDocument,...overrides});
const accepted=async m=>{
 assert.equal(m.to,'customer@example.invalid');assert.equal(m.pdf.subarray(0,5).toString(),'%PDF-');
 assert.equal(m.messageId.startsWith('<'),true);
 return {success:true,messageId:m.messageId,accepted:[m.to],rejected:[]};
};
const recovery=async(jobId,action,extra={})=>{
 const row=await state(jobId);
 return reconcileInvoiceDispatch(db,{accountId:account,jobId,actor:owner,fingerprint:row.fingerprint,action,messageId:row.dispatch_message_id,evidenceReference:'QA provider evidence reference',...extra});
};
try{
 await ensureDbReady();
 assert.equal((await db.query('SELECT current_database() AS name')).rows[0].name,'invoicedispatchqa');
 for(const a of [account,other])await db.prepare('INSERT INTO accounts(id,name,createdAt,hub_organization_id) VALUES(?,?,?,?)').run(a,a,now,'hub-'+a);
 for(const [id,a,role,hub] of [[owner,account,'Admin','qa-hub-owner'],[legacy,account,'Admin',null],[manager,account,'Member','qa-hub-manager'],[foreign,other,'Admin','qa-hub-other']]){
  await db.prepare('INSERT INTO users(id,name,email,role,account_id,oauth_provider,hub_user_id) VALUES(?,?,?,?,?,?,?)').run(id,id,id+'@example.invalid',role,a,hub?'v79-hub':null,hub);
 }
 await db.transaction(tx=>assertLinkedFinanceOwner(tx,account,owner))();
 for(const actor of [legacy,manager,foreign])await assert.rejects(db.transaction(tx=>assertLinkedFinanceOwner(tx,account,actor))(),e=>e.statusCode===403);
 const concurrent=await seed();let calls=0,digest;
 const staleEdit=()=>db.prepare('UPDATE jobs SET invoiceNotes=@note WHERE id=@id AND account_id=@account_id AND invoiceSendingAt IS NULL AND invoiceSentAt IS NOT DISTINCT FROM @expected_invoice_sent_at AND quoteApproved IS NOT DISTINCT FROM @expected_quote_approved').run({id:concurrent,account_id:account,note:'stale edit',expected_invoice_sent_at:null,expected_quote_approved:1});
 const results=await Promise.allSettled(Array.from({length:6},()=>attempt(concurrent,async m=>{
  calls++;digest=createHash('sha256').update(m.pdf).digest('hex');
  assert.equal((await staleEdit()).changes,0);
  assert.equal((await db.prepare("UPDATE jobs SET status=? WHERE id=? AND account_id=? AND status=? AND invoiceSendingAt IS NULL").run('completed',concurrent,account,'review')).changes,0);
  await new Promise(r=>setTimeout(r,60));return accepted(m);
 })));
 assert.equal((await staleEdit()).changes,0);
 assert.equal(calls,1);assert.equal(results.filter(x=>x.status==='fulfilled').length,1);assert.equal(results.filter(x=>x.status==='rejected'&&x.reason.statusCode===409).length,5);
 const complete=await state(concurrent);assert.equal(complete.state,'sent');assert.equal(complete.pdf_sha256,digest);assert.equal(complete.provider_message_id,complete.dispatch_message_id);
 assert.equal((await db.query('SELECT count(*)::int AS n FROM ticket_mail_outbound_refs WHERE job_id=$1',[concurrent])).rows[0].n,1);
 assert.ok((await jobRow(concurrent)).invoiceSentAt);
 await assert.rejects(attempt(concurrent,accepted),e=>e.statusCode===409);
 assert.equal(acceptedInvoiceRecipient({success:true,messageId:'<a@x>',accepted:['copy@example.invalid']},'customer@example.invalid','<a@x>'),false);
 assert.equal(acceptedInvoiceRecipient({success:true,messageId:'<b@x>',accepted:['customer@example.invalid']},'customer@example.invalid','<a@x>'),false);
 console.log('INVOICE_CONCURRENT_DISPATCH_PASS six requests one provider call one durable exact-recipient receipt');
 const partial=await seed();await assert.rejects(attempt(partial,async m=>({success:true,messageId:m.messageId,accepted:['copy@example.invalid'],rejected:[m.to]})),e=>e.statusCode===503);
 assert.equal((await state(partial)).state,'uncertain');assert.equal((await jobRow(partial)).invoiceSentAt,null);
 await assert.rejects(attempt(partial,accepted),e=>e.statusCode===409);
 await assert.rejects(recovery(partial,'release_not_sent'),e=>e.statusCode===409);
 for(const actor of [legacy,manager,foreign])await assert.rejects(recovery(partial,'confirm_accepted',{actor}),e=>e.statusCode===403);
 await assert.rejects(recovery(partial,'confirm_accepted',{messageId:'wrong'}),e=>e.statusCode===409);
 await assert.rejects(recovery(partial,'confirm_accepted',{fingerprint:'a'.repeat(64)}),e=>e.statusCode===409);
 const interrupted=await seed();
 await assert.rejects(attempt(interrupted,async()=>{throw Error('synthetic provider connection lost after acceptance')}));
 assert.equal((await state(interrupted)).state,'uncertain');assert.equal((await jobRow(interrupted)).invoiceSentAt,null);
 assert.equal((await recovery(interrupted,'confirm_accepted')).state,'sent');
 assert.equal((await recovery(interrupted,'confirm_accepted')).duplicate,true);
 assert.equal((await db.query('SELECT count(*)::int AS n FROM job_invoice_dispatch_reconciliations WHERE job_id=$1',[interrupted])).rows[0].n,1);
 assert.ok((await jobRow(interrupted)).invoiceSentAt);
 // Simulate a killed worker's persistent sending claim, before and after the grace interval.
 const crashed=await seed();await assert.rejects(attempt(crashed,async()=>{throw Error('fixture interruption')}));
 await db.query("UPDATE job_invoice_dispatches SET state='sending',started_at=$1 WHERE account_id=$2 AND job_id=$3",[new Date().toISOString(),account,crashed]);
 await assert.rejects(recovery(crashed,'confirm_accepted'),e=>e.statusCode===409);
 await db.query("UPDATE job_invoice_dispatches SET started_at=$1 WHERE account_id=$2 AND job_id=$3",[new Date(Date.now()-600000).toISOString(),account,crashed]);
 assert.equal((await recovery(crashed,'confirm_accepted')).state,'sent');
 const skipped=await seed();
 await assert.rejects(attempt(skipped,async()=>({success:false,skipped:true})),e=>e.statusCode===503);
 const old=await state(skipped);assert.equal(old.state,'not_sent');
 assert.equal((await recovery(skipped,'release_not_sent')).requiresFreshApproval,true);assert.equal(await state(skipped),null);
 await assert.rejects(attempt(skipped,accepted),e=>e.statusCode===409);
 const ctx=await loadContext(skipped,account),fresh=await prepareInvoiceDraft(db,ctx);
 await approveInvoiceDraft(db,ctx,{actor:owner,fingerprint:fresh.fingerprint});
 assert.equal((await attempt(skipped,accepted)).success,true);
 assert.notEqual((await state(skipped)).dispatch_message_id,old.dispatch_message_id);
 const stale=await seed();
 await assert.rejects(attempt(stale,accepted,{loadContext:async(...args)=>({...await loadContext(...args),client:{name:'QA customer',address:'Changed address'}})}),e=>e.statusCode===409);
 assert.equal(await state(stale),null);
 const stageError=await seed();assert.equal((await attempt(stageError,accepted,{afterIssue:async()=>{throw Error('stage error')}})).lifecyclePending,true);
 assert.equal((await state(stageError)).state,'sent');
 console.log('INVOICE_RECOVERY_PASS BCC-only rejection, identity and owner denial, uncertain hold, interrupted send review, known skip release and fresh approval, stale draft rejection, durable stage-error receipt');
 // A receipt-write conflict must roll back all job issuance changes.
 const conflict=await seed();
 await assert.rejects(attempt(conflict,async m=>{
  await db.prepare('INSERT INTO ticket_mail_outbound_refs(message_id,account_id,job_id,recipient,provider_receipt,recorded_at) VALUES(?,?,?,?,?,?)').run(m.messageId,other,'qa-other-job','other@example.invalid',m.messageId,now);
  return accepted(m);
 }));
 assert.equal((await state(conflict)).state,'uncertain');assert.equal((await jobRow(conflict)).invoiceSentAt,null);
 assert.equal((await state(conflict)).provider_message_id,null);
 await assert.rejects(recovery(conflict,'confirm_accepted'));
 assert.equal((await state(conflict)).state,'uncertain');
 assert.equal((await db.query('SELECT count(*)::int AS n FROM job_invoice_dispatch_reconciliations WHERE job_id=$1',[conflict])).rows[0].n,0);
 console.log('INVOICE_ATOMIC_RECEIPT_PASS receipt conflict rolls back job issuance and manual reconciliation');
 console.log('INVOICE_DISPATCH_POSTGRES_PASS');
}finally{await db.pool?.end()}
