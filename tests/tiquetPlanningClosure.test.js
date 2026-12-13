import test from 'node:test';
import assert from 'node:assert/strict';
import {
  queueTiquetPlanningClosure,sendTiquetPlanningClosure,sweepTiquetPlanningClosure
} from '../server/tiquetPlanningClosure.js';

test('Only approved FFPRO linked jobs are queued on invoicing with idempotency',async()=>{
  const queries=[];
  const tx={query:async(sql,params)=>{queries.push({sql,params});return {rows:[]}}};
  const a=await queueTiquetPlanningClosure(tx,{accountId:'acct-1',jobId:'job-123',
    invoicedAt:'2026-11-14T15:00:00.000Z'});
  const b=await queueTiquetPlanningClosure(tx,{accountId:'acct-1',jobId:'job-123',
    invoicedAt:'2026-11-14T15:01:00.000Z'});
  assert.equal(a,b);assert.match(a,/^tiquet-close-[a-f0-9]{48}$/);
  assert.match(queries[0].sql,/p.status='sent' AND p.project_id IS NOT NULL/);
  assert.match(queries[0].sql,/a.hub_organization_id=p.hub_organization_id/);
  assert.match(queries[0].sql,/ON CONFLICT\(account_id,job_id\) DO NOTHING/);
});
const row={accountId:'acct-1',jobId:'job-123',
  eventId:'tiquet-close-1234',projectId:'123e4567-e89b-42d3-a456-426614174000'};
test('Service closure endpoint uses authenticated org/job/project pairing',async()=>{
  const seen=[];
  const db={query:async()=>({rows:[{currency_conflict:false,organizationId:'org-caribbean-1234',status:'paid',amount:200,effective_due:180,paid:180,acceptedAt:'2026-11-14T15:00:00.000Z',invoiceSentAt:'2026-11-14T15:00:00.000Z'}]}),prepare:sql=>({get:async()=>({lines:[],reviewed_at:'2026-11-14T15:00:00.000Z'}),all:async()=>[]})};
  const r=await sendTiquetPlanningClosure({db,row,baseUrl:'https://ffpro.example.test',
    secret:'x'.repeat(40),fetchImpl:async(url,opts)=>{
      seen.push({url,opts});return new Response(JSON.stringify({ok:true,projectId:row.projectId,state:'closed',duplicate:false}),{status:200})
    }});
  assert.equal(r.kind,'sent');
  assert.equal(seen[0].url,'https://ffpro.example.test/api/gateway/webhooks/tiquet/planning/closed');
  assert.deepEqual(JSON.parse(seen[0].opts.body),{
    organizationId:'org-caribbean-1234',jobId:'job-123',projectId:row.projectId});
});
test('Only exact closed-project receipts acknowledge delivery',async()=>{
  const db={query:async()=>({rows:[{currency_conflict:false,organizationId:'org-caribbean-1234',status:'paid',amount:200,effective_due:180,paid:180,acceptedAt:'2026-11-14T15:00:00.000Z',invoiceSentAt:'2026-11-14T15:00:00.000Z'}]}),prepare:sql=>({get:async()=>({lines:[],reviewed_at:'2026-11-14T15:00:00.000Z'}),all:async()=>[]})};
  const exact={ok:true,projectId:row.projectId,state:'closed',duplicate:true};
  for(const [body,kind] of [
    [JSON.stringify(exact),'sent'],
    [JSON.stringify({...exact,projectId:'different-project'}),'retry'],
    [JSON.stringify({...exact,state:'review-ready'}),'retry'],
    [JSON.stringify({...exact,ok:false}),'retry'],
    ['{}','retry'],['not JSON','retry']
  ]){
    const result=await sendTiquetPlanningClosure({db,row,baseUrl:'https://ffpro.example.test',
      secret:'x'.repeat(40),fetchImpl:async()=>new Response(body,{status:200})});
    assert.equal(result.kind,kind);
  }
});
test('Never closes FFPRO project from ticket in the wrong stage',async()=>{
  const db={query:async()=>({rows:[{currency_conflict:false,organizationId:'org-caribbean-1234',status:'review'}]})};
  let calls=0;
  const r=await sendTiquetPlanningClosure({db,row,baseUrl:'https://ffpro.example.test',
    secret:'x'.repeat(40),fetchImpl:async()=>{calls++}});
  assert.equal(r.kind,'retry');assert.equal(calls,0);
});
test('Credential failures are terminal; review-not-ready retries',async()=>{
  const db={query:async()=>({rows:[{currency_conflict:false,organizationId:'org-caribbean-1234',status:'paid',amount:200,effective_due:180,paid:180,acceptedAt:'2026-11-14T15:00:00.000Z',invoiceSentAt:'2026-11-14T15:00:00.000Z'}]}),prepare:sql=>({get:async()=>({lines:[],reviewed_at:'2026-11-14T15:00:00.000Z'}),all:async()=>[]})};
  for(const [status,kind] of [[401,'permanent'],[403,'permanent'],
    [409,'retry'],[404,'retry'],[503,'retry']]){
    const r=await sendTiquetPlanningClosure({db,row,baseUrl:'https://ffpro.example.test',
      secret:'x'.repeat(40),fetchImpl:async()=>({ok:false,status})});
    assert.equal(r.kind,kind);
  }
});
test('No queue scans or external calls before credentials are configured',async()=>{
  let called=0;
  const db={query:async()=>{called++}};
  const r=await sweepTiquetPlanningClosure({db,baseUrl:'',secret:''});
  assert.deepEqual(r,{disabled:true,processed:0});assert.equal(called,0);
});

test('Closure requires explicit valid ledger currency before any delivery',async()=>{
 for(const currency_conflict of [true,null,undefined]){
  const db={query:async()=>({rows:[{currency_conflict,organizationId:'org-caribbean-1234',status:'paid',amount:200,paid:200,acceptedAt:'fixture',invoiceSentAt:'fixture'}]})};
  let calls=0;
  const result=await sendTiquetPlanningClosure({db,row,baseUrl:'https://ffpro.example.test',secret:'x'.repeat(40),fetchImpl:async()=>{calls++;throw Error('unexpected delivery')}});
  assert.equal(result.kind,'retry');assert.match(result.reason,/currency/);assert.equal(calls,0);
 }
});
