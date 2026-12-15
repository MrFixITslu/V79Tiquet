import test from 'node:test';
import assert from 'node:assert/strict';
import {validateMaterials} from '../server/jobMaterials.js';
import {commercialSnapshot,canSupersedeCommercialSnapshot,sweepCommercialStages} from '../server/jobCommercialSync.js';
import {sendTiquetPlanningClosure} from '../server/tiquetPlanningClosure.js';
import {invoiceDraftFingerprint} from '../server/jobCommercialLifecycle.js';
test('material plan distinguishes explicit no-stock from missing requirements',()=>{
 assert.deepEqual(validateMaterials([]),[]);
 assert.throws(()=>validateMaterials(undefined));
 const l={locationId:'qa-location',productVariantId:'qa-product',quantity:'1.2500'};
 assert.deepEqual(validateMaterials([l]),[l]);
 assert.throws(()=>validateMaterials([l,l]));
 for(const quantity of ['0','1.00001','-1','NaN'])assert.throws(()=>validateMaterials([{...l,quantity}]));
});
const row=()=>({commercial_snapshot:{currency:'XCD',agreedValueMinor:12500},amount:125,quoteApproved:1,paid:0,status:'in-progress',job_id:'qa-job',project_id:'qa-project',event_id:'qa-approval',hub_organization_id:'qa-org',depositPolicy:'review_pending',accepted_at:null,invoiceSentAt:null});
test('commercial snapshots use real recorded facts and hold inconsistent settlement',()=>{
 assert.equal(commercialSnapshot(row()).stage,'In Progress');
 assert.equal(commercialSnapshot({...row(),status:'review'}).stage,'Awaiting Acceptance');
 assert.equal(commercialSnapshot({...row(),amount:130}),null);
 assert.equal(commercialSnapshot({...row(),status:'paid',paid:125}),null);
 const r={...row(),status:'paid',paid:125,depositPolicy:'waived',accepted_at:'2026-11-24T10:00:00Z',invoiceSentAt:'2026-11-24T11:00:00Z'};
 assert.equal(commercialSnapshot(r).stage,'Paid');
 assert.equal(commercialSnapshot({...r,paid:124.99}),null);
});
test('closure does not issue a request until acceptance and payment evidence are present',async()=>{
 let calls=0;
 const data={currency_conflict:false,organizationId:'qa-org',status:'invoiced',amount:125,paid:125,acceptedAt:'2026-11-24T10:00:00Z',invoiceSentAt:'2026-11-24T11:00:00Z'};
 const args={db:{query:async()=>({rows:[data]}),prepare:sql=>({get:async()=>({lines:[],reviewed_at:'QA'}),all:async()=>[]})},row:{accountId:'qa-account',jobId:'qa-job',projectId:'qa-project'},baseUrl:'https://example.invalid',secret:'synthetic-qa-'.repeat(4),fetchImpl:async()=>{calls++;return new Response(JSON.stringify({ok:true,projectId:'qa-project',state:'closed'}),{status:200})}};
 assert.equal((await sendTiquetPlanningClosure(args)).kind,'retry');assert.equal(calls,0);
 data.status='paid';data.paid=124.99;
 assert.equal((await sendTiquetPlanningClosure(args)).kind,'retry');assert.equal(calls,0);
 data.paid=125;assert.equal((await sendTiquetPlanningClosure(args)).kind,'sent');assert.equal(calls,1);
});
test('material commercial changes invalidate the exact invoice draft',()=>{
 const context={job:{id:'qa-job',account_id:'qa-org',clientId:'qa-client',client:'QA',clientEmail:'qa@example.invalid',amount:125,title:'QA project'},settings:{currency:'XCD'},paidAmount:0};
 const fp=invoiceDraftFingerprint(context);
 assert.notEqual(fp,invoiceDraftFingerprint({...context,job:{...context.job,amount:126}}));
 assert.notEqual(fp,invoiceDraftFingerprint({...context,paidAmount:25}));
 assert.notEqual(fp,invoiceDraftFingerprint({...context,job:{...context.job,clientEmail:'other@example.invalid'}}));
});

test('commercial revisions refuse stage, scope, deposit and payment regression',()=>{
 const prior=commercialSnapshot({...row(),status:'in-progress',paid:10,depositPolicy:'twenty_percent'});
 const next=commercialSnapshot({...row(),status:'review',paid:20,depositPolicy:'twenty_percent'});
 assert.equal(canSupersedeCommercialSnapshot(prior,next),true);
 for(const changed of [{...next,stage:'Approved'},{...next,paidMinor:999},{...next,organizationId:'foreign'},{...next,depositPolicy:'waived',depositMinor:0}]){
  assert.equal(canSupersedeCommercialSnapshot(prior,changed),false);
 }
});
test('overlapping commercial snapshot worker exits without delivery',async()=>{
 let queries=0;
 const db={transaction:fn=>async()=>fn({query:async()=>{queries++;return {rows:[{locked:false}]}}}),query:async()=>{throw Error('busy sweep must not deliver')}};
 assert.deepEqual(await sweepCommercialStages({db,baseUrl:'https://stage.invalid',secret:'x'.repeat(32),fetchImpl:async()=>{throw Error('must not send')}}),{busy:true,delivered:0});
 assert.equal(queries,1);
});
