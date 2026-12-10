import test from 'node:test';
import assert from 'node:assert/strict';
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
    return {rows:sql.includes('FROM accounts')?[{hub_organization_id:'org-verified'}]:sql.startsWith('SELECT')?[{amount:1000,depositPolicy:'twenty_percent',currency:'XCD'}]:[]};
  }};
  const id=await queueTiquetPlanningApproval(tx,{jobId:'j1',accountId:'a1',approvedAt:'2026-11-14T10:00:00.000Z'});
  assert.equal(q.length,3);
  assert.match(q[0].sql,/WHERE j.id=\$1 AND j.account_id=\$2 FOR UPDATE OF j/);
  assert.deepEqual(q[0].params,['j1','a1']);
  assert.match(q[1].sql,/FROM accounts WHERE id=\$1 FOR SHARE/);
  assert.deepEqual(q[1].params,['a1']);
  assert.match(q[2].sql,/ON CONFLICT\(account_id,job_id\) DO NOTHING/);
  assert.deepEqual(q[2].params.slice(0,4),['a1','j1',id,'2026-11-14T10:00:00.000Z']);
  assert.deepEqual(JSON.parse(q[2].params[4]),{currency:'XCD',agreedValueMinor:100000,budgetMinor:null,depositPolicy:'twenty_percent',depositMinor:20000});
  assert.equal(q[2].params[5],'org-verified');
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

test('Unprovisioned organisation requires reconciliation without making an external request',async()=>{
  let called=0;
  const db={query:async(sql)=>{
    if(sql.includes('FROM jobs'))return {rows:[{id:'j1',title:'ICT',client:'Client'}]};
    return {rows:[{hub_organization_id:null}]};
  }};
  const result=await deliverPlanningApproval({db,row:{accountId:'a1',jobId:'j1'},secret:'x'.repeat(40),
    baseUrl:'https://ffpro.example.test',fetchImpl:async()=>{called++;throw Error('must not send')}});
  assert.equal(result.kind,'permanent');
  assert.match(result.reason,/reconciliation/);
  assert.equal(called,0);
});

test('Handoff sends only the configured service endpoint with separate secret',async()=>{
  let called;
  const db={query:async(sql)=>sql.includes('FROM jobs')
    ?{rows:[{id:'j1',title:'ICT',client:'SME'}]}
    :{rows:[{hub_organization_id:'org-verified'}]}};
  const result=await deliverPlanningApproval({db,
    row:{accountId:'a1',jobId:'j1',eventId:'tiquet-plan-123456789',pinnedOrganizationId:'org-verified',approvedAt:new Date().toISOString()},
    secret:'x'.repeat(40),baseUrl:'https://ffpro.example.test',
    fetchImpl:async(url,options)=>{called={url,options};return {ok:true,status:201,json:async()=>({ok:true,projectId:'123e4567-e89b-42d3-a456-426614174000'})}}});
  assert.equal(result.kind,'sent');assert.equal(result.projectId,'123e4567-e89b-42d3-a456-426614174000');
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
  for(const rows of [[],[{amount:null,currency:'XCD'}],[{amount:100,currency:null}]]){
    const calls=[];
    const tx={query:async(sql,params)=>{calls.push(sql);return {rows:sql.includes('FROM accounts')?[{hub_organization_id:'org-verified'}]:rows};}};
    await assert.rejects(queueTiquetPlanningApproval(tx,{jobId:'j1',accountId:'a1',approvedAt:'fixture'}));
    assert.equal(calls.length,rows.length?2:1);assert.ok(calls.every(sql=>sql.startsWith('SELECT')));
  }
});

test('Changed or absent approval organisation never dispatches a workflow event',async()=>{
 for(const pinnedOrganizationId of [undefined,'org-original']){
  const db={query:async sql=>sql.includes('FROM jobs')?{rows:[{id:'j1',title:'ICT',client:'Synthetic client'}]}:{rows:[{hub_organization_id:'org-different'}]}};
  let calls=0;
  const result=await deliverPlanningApproval({db,row:{accountId:'a1',jobId:'j1',pinnedOrganizationId},secret:'x'.repeat(40),baseUrl:'https://ffpro.example.test',fetchImpl:async()=>{calls++;throw Error('unexpected')}});
  assert.equal(result.kind,'permanent');assert.equal(calls,0);
 }
});
test('Approval without an organisation binding does not create an event',async()=>{
 const queries=[];
 const tx={query:async sql=>{queries.push(sql);return {rows:sql.includes('FROM accounts')?[{hub_organization_id:null}]:[{amount:100,currency:'XCD'}]};}};
 await assert.rejects(queueTiquetPlanningApproval(tx,{jobId:'j1',accountId:'a1',approvedAt:'fixture'}),{statusCode:409});
 assert.equal(queries.length,2);assert.ok(queries.every(sql=>sql.startsWith('SELECT')));
});
test('Malformed success acknowledgement remains pending retry',async()=>{
 const db={query:async sql=>sql.includes('FROM jobs')?{rows:[{id:'j1',title:'ICT',client:'Synthetic client'}]}:{rows:[{hub_organization_id:'org-verified'}]}};
 for(const ack of [{projectId:'p1'},{ok:false,projectId:'123e4567-e89b-42d3-a456-426614174000'},{ok:true,projectId:'p1'}]){
  const result=await deliverPlanningApproval({db,row:{accountId:'a1',jobId:'j1',pinnedOrganizationId:'org-verified'},secret:'x'.repeat(40),baseUrl:'https://ffpro.example.test',fetchImpl:async()=>({ok:true,status:200,json:async()=>ack})});
  assert.equal(result.kind,'retry');
 }
});

test('CRM planning never falls back to v2 when receipt is missing or commitment incomplete',async()=>{
 const eventId='v79-crm-123e4567-e89b-42d3-a456-426614174000';
 for(const receipts of [[],[{event_id:eventId,commitment_digest:'a'.repeat(64),commitment_id:null}]]){
  const calls=[],tx={query:async(sql)=>{
   calls.push(sql);
   if(sql.includes('FROM jobs'))return {rows:[{amount:100,currency:'XCD',intakeEventId:eventId}]};
   if(sql.includes('FROM accounts'))return {rows:[{hub_organization_id:'org-verified'}]};
   if(sql.includes('FROM website_conversion_receipts'))return {rows:receipts};
   throw Error('Unexpected write');
  }};
  await assert.rejects(queueTiquetPlanningApproval(tx,{jobId:'j1',accountId:'a1',approvedAt:'fixture'}),{statusCode:409});
  assert.equal(calls.length,3);assert.ok(calls.every(sql=>sql.startsWith('SELECT')));
 }
});
test('exact committed CRM value is preserved in v3 planning snapshot',async()=>{
 const commitmentId='123e4567-e89b-42d3-a456-426614174000',eventId='v79-crm-'+commitmentId,commitmentDigest='a'.repeat(64);
 let inserted;
 const tx={query:async(sql,params)=>{
  if(sql.includes('FROM jobs'))return {rows:[{amount:100,currency:'XCD',intakeEventId:eventId}]};
  if(sql.includes('FROM accounts'))return {rows:[{hub_organization_id:'org-verified'}]};
  if(sql.includes('FROM website_conversion_receipts'))return {rows:[{commitment_id:commitmentId,commitment_digest:commitmentDigest,customer_organization_id:'org-customer',event_id:eventId,commitment_value_minor:'10000'}]};
  inserted=JSON.parse(params[4]);return {rows:[]};
 }};
 await queueTiquetPlanningApproval(tx,{jobId:'j1',accountId:'a1',approvedAt:'fixture'});
 const payload=planningApprovalPayload({eventId:'tiquet-plan-fixture',approvedAt:'fixture',commercialSnapshot:inserted},{id:'j1',title:'Project',client:'Synthetic client'},'org-verified');
 assert.equal(payload.version,3);assert.equal(payload.finance.agreedValueMinor,10000);
 assert.deepEqual(payload.commitment,{commitmentId,commitmentDigest,customerOrganizationId:'org-customer',eventId});
});
