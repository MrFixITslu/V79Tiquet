import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {
  planningEventId,planningApprovalPayload,queueTiquetPlanningApproval,deliverPlanningApproval
} from '../server/tiquetPlanningOutbox.js';
import {sweepTiquetPlanning} from '../server/tiquetPlanningSweep.js';

test('Tiquet event ID is deterministic, unique per account and ticket',()=>{
  const a=planningEventId('acct-001','job-001');
  assert.match(a,/^tiquet-plan-[0-9a-f]{48}$/);
  assert.equal(a,planningEventId('acct-001','job-001'));
  assert.notEqual(a,planningEventId('acct-002','job-001'));
  assert.notEqual(a,planningEventId('acct-001','job-002'));
});

test('Approval outbox queues using transaction handle, never live CRM lead',async()=>{
  const q=[];
  const tx={query:async(sql,params)=>{
    q.push({sql,params});
    return {rows:sql.includes('FROM settings')?[{currency:'XCD'}]:sql.startsWith('SELECT')?[{amount:1000,depositPolicy:'twenty_percent'}]:[]};
  }};
  const id=await queueTiquetPlanningApproval(tx,{jobId:'j1',accountId:'a1',approvedAt:'2026-11-14T10:00:00.000Z'});
  assert.equal(q.length,3);
  assert.match(q[0].sql,/WHERE j.id=\$1 AND j.account_id=\$2 FOR UPDATE OF j/);
  assert.deepEqual(q[0].params,['j1','a1']);
  assert.match(q[1].sql,/FROM settings/);
   assert.match(q[2].sql,/ON CONFLICT\(account_id,job_id\) DO NOTHING/);
  assert.deepEqual(q[2].params.slice(0,4),['a1','j1',id,'2026-11-14T10:00:00.000Z']);
  assert.deepEqual(JSON.parse(q[2].params[4]),{currency:'XCD',agreedValueMinor:100000,budgetMinor:null,depositPolicy:'twenty_percent',depositMinor:20000});
});

test('Planning payload always requires a Hub organisation and client-approved quote',()=>{
  const row={eventId:'tiquet-plan-12345678',approvedAt:'2026-11-14T10:00:00.000Z'};
  const job={id:'123',title:'ICT rollout',client:'Saint Lucia SME'};
  assert.throws(()=>planningApprovalPayload(row,job,''),/organisation/);
  const p=planningApprovalPayload(row,job,'org-001');
  assert.equal(p.approval,'client-quote-approved');
  assert.equal(p.customerName,'Saint Lucia SME');
  assert.equal(p.ticketNumber,job.id);
});

test('Unprovisioned organisation retries without making an external request',async()=>{
  let called=0;
  const db={query:async(sql)=>{
    if(sql.includes('FROM jobs'))return {rows:[{id:'j1',title:'ICT',client:'Client',status:'request',quoteApproved:1,depositPolicy:'waived'}]};
    return {rows:[{hub_organization_id:null}]};
  }};
  const result=await deliverPlanningApproval({db,row:{accountId:'a1',jobId:'j1'},secret:'x'.repeat(40),
    baseUrl:'https://ffpro.example.test',fetchImpl:async()=>{called++;throw Error('must not send')}});
  assert.equal(result.kind,'retry');
  assert.equal(called,0);
});

test('Handoff sends only the configured service endpoint with separate secret',async()=>{
  let called;
  const db={query:async(sql)=>sql.includes('FROM jobs')
    ?{rows:[{id:'j1',title:'ICT',client:'SME',status:'request',quoteApproved:1,depositPolicy:'twenty_percent',depositPaid:1}]}
    :{rows:[{hub_organization_id:'org-verified'}]}};
  const result=await deliverPlanningApproval({db,
    row:{accountId:'a1',jobId:'j1',eventId:'tiquet-plan-123456789',approvedAt:new Date().toISOString()},
    secret:'x'.repeat(40),baseUrl:'https://ffpro.example.test',
    fetchImpl:async(url,options)=>{called={url,options};return {ok:true,status:201,json:async()=>({projectId:'p1'})}}});
  assert.equal(result.kind,'sent');assert.equal(result.projectId,'p1');
  assert.equal(called.url,'https://ffpro.example.test/api/gateway/webhooks/tiquet/planning/approved');
  assert.equal(called.options.headers['X-Tiquet-Planning-Secret'],'x'.repeat(40));
  assert.equal(JSON.parse(called.options.body).approval,'client-quote-approved');
});

test('Missing secret disables dispatch and does not invent successful delivery',async()=>{
  const result=await deliverPlanningApproval({db:null,baseUrl:'https://ffpro.example.test',secret:'x',row:{}});
  assert.equal(result.kind,'disabled');
});

test('Worker refuses to issue SQL when integration credentials are unset',async()=>{
  let calls=0;
  const result=await sweepTiquetPlanning({db:{query:()=>{calls++}},baseUrl:'',secret:''});
  assert.deepEqual(result,{disabled:true,processed:0});assert.equal(calls,0);
});


test('Approval without a scoped job or verified quote never inserts the outbox event',async()=>{
  for(const rows of [[],[{amount:null}],[{amount:100}]]){
    const calls=[];
    const tx={query:async(sql,params)=>{calls.push(sql);return {rows:sql.includes('FROM settings')?[]:rows};}};
    await assert.rejects(queueTiquetPlanningApproval(tx,{jobId:'j1',accountId:'a1',approvedAt:'fixture'}));
    assert.ok(calls.length===1||calls.length===2);assert.match(calls[0],/^SELECT/);
     assert.ok(calls.every(sql=>!sql.startsWith('INSERT')));
  }
});

test('Changed eligibility prevents queued FFPRO handoff without calling the gateway',async()=>{
 const valid={id:'j1',title:'ICT',client:'SME',status:'request',quoteApproved:1,depositPolicy:'twenty_percent',depositPaid:1};
 for(const changed of [{depositPaid:0},{quoteApproved:0},{financeReviewStatus:'review_required'},{status:'cancelled'}]){
  let called=0;
  const db={query:async(sql)=>({rows:sql.includes('FROM jobs')?[{...valid,...changed}]:[{hub_organization_id:'org-verified'}]})};
  const result=await deliverPlanningApproval({db,row:{accountId:'a1',jobId:'j1'},secret:'x'.repeat(40),
    baseUrl:'https://ffpro.example.test',fetchImpl:async()=>{called++;throw Error('must not send')}});
  assert.equal(result.kind,changed.status==='cancelled'?'permanent':'retry');
  assert.equal(called,0);
 }
});

test('successful FFPRO delivery advances lifecycle only after durable sent acknowledgement',async()=>{
  const calls=[];let outboxStatus='pending';let callbackObservedStatus='';let gatewayCalls=0;
  const item={accountId:'acct-1',jobId:'job-1',eventId:'event-1',approvedAt:new Date().toISOString(),commercialSnapshot:{currency:'XCD'}};
  const db={query:async(sql)=>{
    calls.push(sql);
    if(sql.includes('SELECT account_id AS'))return {rows:outboxStatus==='pending'?[item]:[]};
    if(sql.startsWith('UPDATE tiquet_planning_outbox SET status=\'sending\''))return {rows:[{event_id:'event-1'}]};
    if(sql.includes('FROM jobs'))return {rows:[{id:'job-1',title:'Synthetic',client:'Synthetic',status:'request',quoteApproved:1,depositPolicy:'waived'}]};
    if(sql.includes('FROM accounts'))return {rows:[{hub_organization_id:'org-1'}]};
    if(sql.startsWith('UPDATE tiquet_planning_outbox SET status=\'sent\'')){outboxStatus='sent';return {rows:[]};}
    if(sql.includes('FROM tiquet_planning_outbox p JOIN jobs'))return {rows:[]};
    return {rows:[]};
  }};
  const result=await sweepTiquetPlanning({db,baseUrl:'https://ffpro.example.test',secret:'x'.repeat(40),
    fetchImpl:async()=>{gatewayCalls++;return {ok:true,status:201,json:async()=>({projectId:'project-1'})};},
    onPlanningConfirmed:async()=>{callbackObservedStatus=outboxStatus;}});
  assert.equal(result.processed,1);assert.equal(gatewayCalls,1);
  assert.equal(callbackObservedStatus,'sent','canonical stage transition follows durable FFPRO acknowledgement');
  assert.equal(outboxStatus,'sent');
});

test('already-sent FFPRO event retries only lifecycle reconciliation and never resends project creation',async()=>{
  let gatewayCalls=0,callbackCalls=0;
  const item={accountId:'acct-1',jobId:'job-1',eventId:'event-1',approvedAt:new Date().toISOString()};
  const db={query:async(sql)=>{
    if(sql.includes('SELECT account_id AS'))return {rows:[]};
    if(sql.includes('FROM tiquet_planning_outbox p JOIN jobs'))return {rows:[item]};
    return {rows:[]};
  }};
  const result=await sweepTiquetPlanning({db,baseUrl:'https://ffpro.example.test',secret:'x'.repeat(40),
    fetchImpl:async()=>{gatewayCalls++;throw Error('sent project must not be recreated');},
    onPlanningConfirmed:async()=>{callbackCalls++;}});
  assert.equal(result.processed,0);assert.equal(gatewayCalls,0);assert.equal(callbackCalls,1);
});


test('production FFPRO confirmation callback uses the canonical stage lifecycle and automation audit identity',()=>{
  const server=readFileSync(new URL('../server/index.js',import.meta.url),'utf8');
  assert.ok(server.includes('onPlanningConfirmed: async ({accountId,jobId})=>{'));
  assert.ok(server.includes('await updateJobStage(jobId,"in-progress",accountId,"FFPRO planning confirmation");'),
    'FFPRO confirmation must use canonical timer, assignment, notification and audit lifecycle');
});
