import test from 'node:test';
import assert from 'node:assert/strict';
import {createWebsiteAcknowledgementService} from '../server/websiteAckWorker.js';
import {readFileSync} from 'node:fs';
const id='11111111-1111-4111-8111-111111111111';
function fixture({status='queued',sendResult={success:true},throwSend=false,failReceipt=false,revoked=false,failAudit=false}={}){
 let time=Date.parse('2026-12-09T12:00:00Z'),calls=0;
 const job={id,account_id:'qa-a',intakeEventId:id,clientEmail:'synthetic@example.test',secureToken:'x'.repeat(40),secureTokenExpires:'2026-12-10T00:00:00Z',secureTokenRevokedAt:revoked?'2026-12-09T00:00:00Z':null,websiteAckStatus:status,websiteAckAttempts:0,websiteAckLeaseAt:status==='sending'?'2026-12-09T11:00:00Z':null};
 const other={...job,account_id:'qa-b'};
 const jobs=[job,other];
 const eligible=(j,a,n,now)=>j.account_id===a&&j.intakeEventId&&['queued','not_sent'].includes(j.websiteAckStatus)&&j.websiteAckAttempts<n&&(!j.websiteAckRetryAt||j.websiteAckRetryAt<=now);
 const db={prepare(sql){return {
 async get(now,i,a,n,cutoff){assert.match(sql,/websiteAckStatus IN \('queued','not_sent'\)/);assert.doesNotMatch(sql,/OR \(websiteAckStatus = 'sending'/);const j=jobs.find(j=>j.id===i&&eligible(j,a,n,cutoff));if(!j)return;j.websiteAckStatus='sending';j.websiteAckLeaseAt=now;j.websiteAckAttempts++;return {...j}},
 async all(a,n,now){assert.match(sql,/websiteAckStatus IN \('queued','not_sent'\)/);return jobs.filter(j=>eligible(j,a,n,now)).map(j=>({id:j.id}))},
 async run(...v){
  if(sql.startsWith('INSERT INTO activity_logs')){if(failAudit)throw Error('synthetic audit failure');return {changes:1}}
  if(sql.includes("SET websiteAckStatus = 'requires_review'")){const [error,a,stale]=v;let changes=0;for(const j of jobs){if(j.account_id===a&&(j.websiteAckStatus==='failed'||(j.websiteAckStatus==='sending'&&(!j.websiteAckLeaseAt||j.websiteAckLeaseAt<stale)))){j.websiteAckStatus='requires_review';j.websiteAckError=error;j.websiteAckLeaseAt=null;j.websiteAckRetryAt=null;changes++}}return {changes}}
  assert.match(sql,/account_id = \? AND websiteAckStatus = 'sending' AND websiteAckLeaseAt = \?/);
  if(sql.includes("SET websiteAckStatus = 'sent'")){if(failReceipt)throw Error('synthetic receipt failure');const [at,i,a,lease]=v;const j=jobs.find(j=>j.id===i&&j.account_id===a&&j.websiteAckStatus==='sending'&&j.websiteAckLeaseAt===lease);if(!j)return {changes:0};Object.assign(j,{websiteAckStatus:'sent',websiteAckSentAt:at,websiteAckLeaseAt:null});return {changes:1}}
  const [state,error,retry,i,a,lease]=v;const j=jobs.find(j=>j.id===i&&j.account_id===a&&j.websiteAckStatus==='sending'&&j.websiteAckLeaseAt===lease);if(!j)return {changes:0};Object.assign(j,{websiteAckStatus:state,websiteAckError:error,websiteAckRetryAt:retry,websiteAckLeaseAt:null});return {changes:1};
 }
 }}};
 const worker=createWebsiteAcknowledgementService({db,accountId:'qa-a',clock:()=>time,logger:{warn(){},error(){}},send:async()=>{calls++;if(throwSend)throw Error('synthetic lost SMTP response');return sendResult}});
 return {worker,job,other,calls:()=>calls,advance:()=>time+=3600000};
}
test('acknowledgement accepted once and receipt prevents repeated send',async()=>{const f=fixture();assert.equal((await f.worker.process(id)).accepted,true);f.advance();await f.worker.sweep();assert.equal(f.calls(),1);assert.equal(f.job.websiteAckStatus,'sent');assert.equal(f.other.websiteAckStatus,'queued')});
test('explicit configuration skip is the only provider outcome eligible for retry',async()=>{const f=fixture({sendResult:{success:true,skipped:true}});const r=await f.worker.process(id);assert.equal(r.retryScheduled,true);assert.equal(f.job.websiteAckStatus,'not_sent');await f.worker.sweep();assert.equal(f.calls(),1);f.advance();await f.worker.sweep();assert.equal(f.calls(),2)});
test('uncertain SMTP result held without automatic replay',async()=>{const f=fixture({sendResult:{success:false,error:'synthetic private provider detail'}});assert.equal((await f.worker.process(id)).requiresReview,true);assert.equal(f.job.websiteAckStatus,'requires_review');assert.doesNotMatch(f.job.websiteAckError,/private provider detail/);f.advance();await f.worker.sweep();assert.equal(f.calls(),1)});
test('lost SMTP response held without replay',async()=>{const f=fixture({throwSend:true});assert.equal((await f.worker.process(id)).requiresReview,true);f.advance();await f.worker.sweep();assert.equal(f.calls(),1)});
test('provider acceptance followed by receipt failure is never retried',async()=>{const f=fixture({failReceipt:true});assert.equal((await f.worker.process(id)).requiresReview,true);f.advance();await f.worker.sweep();assert.equal(f.calls(),1)});
test('audit failure after durable receipt cannot change sent state',async()=>{const f=fixture({failAudit:true});assert.equal((await f.worker.process(id)).accepted,true);await f.worker.sweep();assert.equal(f.calls(),1)});
test('stale sends and legacy ambiguous failed rows held without SMTP invocation',async()=>{for(const status of ['sending','failed']){const f=fixture({status});await f.worker.sweep();assert.equal(f.job.websiteAckStatus,'requires_review');assert.equal(f.calls(),0);assert.equal(f.other.websiteAckStatus,status)}});
test('revoked tracking link cannot be emailed',async()=>{const f=fixture({revoked:true});await f.worker.process(id);assert.equal(f.calls(),0);assert.equal(f.job.websiteAckStatus,'not_sent')});
test('manual retry route restricts state atomically and UI accurately describes uncertainty',()=>{const source=readFileSync(new URL('../server/index.js',import.meta.url),'utf8');const route=source.slice(source.indexOf('app.post("/api/jobs/:id/retry-acknowledgement"'),source.indexOf('// Delete job endpoint',source.indexOf('app.post("/api/jobs/:id/retry-acknowledgement"')));assert.match(route,/authenticateToken, requireAdmin/);assert.match(route,/account_id = \? AND websiteAckStatus IN \('queued','not_sent'\)/);assert.match(route,/reset.changes !== 1/);assert.match(route,/requiresReview: attempt.requiresReview === true/);const ui=readFileSync(new URL('../src/components/WebsiteEnquiryConfirmation.tsx',import.meta.url),'utf8');assert.match(ui,/Delivery review required/);assert.match(ui,/job.websiteAckStatus === "not_sent" && canConfirmCustomer/)});
