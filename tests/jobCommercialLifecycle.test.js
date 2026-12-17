import test from 'node:test';
import assert from 'node:assert/strict';
import {
  moneyMinor, invoiceDraftFingerprint, submitDelivery, acceptDelivery,
  prepareInvoiceDraft, approveInvoiceDraft, assertInvoiceApproved
} from '../server/jobCommercialLifecycle.js';

const context=()=>({
  job:{id:'job-1',account_id:'account-1',clientId:'client-1',client:'Synthetic Client',
    clientEmail:'client@example.test',amount:125.50,title:'Synthetic delivery',description:'Scope',
    lineItems:'[]',invoiceNotes:'Net 30',depositPolicy:'twenty_percent'},
  client:{name:'Synthetic Client',email:'client@example.test',company:'Synthetic Co',address:'Saint Lucia'},
  settings:{name:'V79 Synthetic',currency:'XCD',paymentTerms:'Net 30'},
  paidAmount:25.10
});

function dbFor({job={id:'job-1',status:'review',quoteApproved:1,secureTokenExpires:new Date(Date.now()+60000).toISOString()},
  delivery=null,draft=null}={}){
  const state={job,delivery,draft,insertCount:0,acceptedCount:0,approvalCount:0};
  const prepare=(sql)=>({
    get:async(...args)=>{
      if(sql.includes('FROM jobs WHERE id=?'))return state.job;
      if(sql.includes('FROM job_delivery_acceptance'))return state.delivery;
      if(sql.includes('FROM job_invoice_drafts'))return state.draft;
      return undefined;
    },
    run:async(...args)=>{
      if(sql.includes('INSERT INTO job_delivery_acceptance')){
        state.insertCount++;
        state.delivery={submission_id:args[2],evidence_reference:args[3],submitted_by:args[4],submitted_at:args[5],accepted_at:null};
        return {changes:1};
      }
      if(sql.includes('UPDATE job_delivery_acceptance')){
        state.acceptedCount++;
        state.delivery={...state.delivery,accepted_at:args[0],accepted_by:'client-portal'};
        return {changes:1};
      }
      if(sql.includes('INSERT INTO job_invoice_drafts')){
        if(!state.draft||state.draft.fingerprint!==args[2])state.draft={fingerprint:args[2],created_by:args[4],approved_at:null,approved_by:null};
        return {changes:1};
      }
      if(sql.includes('UPDATE job_invoice_drafts')){
        state.approvalCount++;
        state.draft={...state.draft,approved_at:args[0],approved_by:args[1]};
        return {changes:1};
      }
      return {changes:1};
    }
  });
  const tx={prepare};
  const db={prepare,transaction:fn=>async()=>fn(tx)};
  return {db,state};
}

test('money amounts are converted to exact minor units',()=>{
  assert.equal(moneyMinor(125.50),12550);
  assert.throws(()=>moneyMinor(-1),/Invalid monetary amount/);
  assert.throws(()=>moneyMinor(1.001),/Invalid monetary amount/);
});

test('delivery submission requires an approved job and stores one immutable evidence reference',async()=>{
  const {db,state}=dbFor();
  const result=await submitDelivery(db,{accountId:'account-1',jobId:'job-1',actor:'staff-a',evidenceReference:'DRIVE:folder-123'});
  assert.ok(result.submissionId);
  assert.equal(state.insertCount,1);
  const retry=await submitDelivery(db,{accountId:'account-1',jobId:'job-1',actor:'staff-a',evidenceReference:'DRIVE:folder-123'});
  assert.equal(retry.submissionId,result.submissionId);
  assert.equal(state.insertCount,1);
  await assert.rejects(()=>submitDelivery(db,{accountId:'account-1',jobId:'job-1',actor:'staff-a',evidenceReference:'different'}),/reconciliation/);
  const unapproved=dbFor({job:{id:'job-1',status:'review',quoteApproved:0}});
  await assert.rejects(()=>submitDelivery(unapproved.db,{accountId:'account-1',jobId:'job-1',actor:'staff-a',evidenceReference:'evidence'}),/Approved work/);
});

test('customer acceptance is bound to the active bearer token and exact submission',async()=>{
  const {db,state}=dbFor({delivery:{submission_id:'submission-1',accepted_at:null}});
  const accepted=await acceptDelivery(db,{accountId:'account-1',jobId:'job-1',submissionId:'submission-1',portalToken:'valid-token'});
  assert.ok(accepted.acceptedAt);
  assert.equal(state.acceptedCount,1);
  await assert.rejects(()=>acceptDelivery(db,{accountId:'account-1',jobId:'job-1',submissionId:'other',portalToken:'valid-token'}),/submission unavailable/);
  const expired=dbFor({job:{id:'job-1',status:'review',secureTokenExpires:'2000-01-01T00:00:00.000Z'}});
  await assert.rejects(()=>acceptDelivery(expired.db,{accountId:'account-1',jobId:'job-1',submissionId:'submission-1',portalToken:'expired'}),/Invalid or expired/);
});

test('invoice draft approval requires customer acceptance, an unchanged fingerprint and a different approver',async()=>{
  const ctx=context();
  const fingerprint=invoiceDraftFingerprint(ctx);
  const {db,state}=dbFor({delivery:{submission_id:'submission-1',accepted_at:'2026-12-17T00:00:00.000Z'}});
  const prepared=await prepareInvoiceDraft(db,ctx,{actor:'staff-a'});
  assert.equal(prepared.fingerprint,fingerprint);
  await assert.rejects(()=>approveInvoiceDraft(db,ctx,{actor:'staff-a',fingerprint}),/different authorised team member/);
  const approved=await approveInvoiceDraft(db,ctx,{actor:'staff-b',fingerprint});
  assert.equal(approved.alreadyApproved,false);
  assert.ok(state.draft.approved_at);
  await assert.doesNotReject(()=>assertInvoiceApproved(db,ctx));
  const changed={...ctx,job:{...ctx.job,amount:126}};
  await assert.rejects(()=>assertInvoiceApproved(db,changed),/Approve the current invoice draft/);
});

test('invoice draft cannot be prepared before delivery acceptance',async()=>{
  const {db}=dbFor();
  await assert.rejects(()=>prepareInvoiceDraft(db,context(),{actor:'staff-a'}),/Customer delivery acceptance/);
});

test('outstanding finance review blocks invoice approval and issue',async()=>{
  const ctx=context();
  ctx.job.financereviewstatus='review_required';
  const {db}=dbFor({delivery:{submission_id:'submission-1',accepted_at:'2026-12-17T00:00:00.000Z'},
    draft:{fingerprint:invoiceDraftFingerprint(ctx),created_by:'staff-a',approved_at:null,approved_by:null}});
  await assert.rejects(()=>approveInvoiceDraft(db,ctx,{actor:'staff-b',fingerprint:invoiceDraftFingerprint(ctx)}),/finance review/);
  await assert.rejects(()=>assertInvoiceApproved(db,ctx),/finance review/);
});
