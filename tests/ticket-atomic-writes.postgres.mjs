// Run only in a disposable PostgreSQL fixture. Never use an operational DB.
import test,{before,after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
assert.equal(process.env.V79_TICKET_TXN_FIXTURE,'disposable-only');
assert.equal(process.env.DB_HOST,'127.0.0.1');
assert.equal(process.env.DB_NAME,'workflowqa');
assert.ok(Number(process.env.DB_PORT)>1024);
assert.equal(process.env.DATABASE_URL,undefined);
assert.ok(process.cwd().includes('/r4-tiquet-atomic-writes-20261205/'));
const {default:db,ensureDbReady}=await import('../server/db.js');
const {createScopedJobRelations}=await import('../server/scopedJobRelations.mjs');
const {financialEventReview}=await import('../server/platformEventCurrency.js');
const {assertDeliveryAccepted}=await import('../server/jobCommercialLifecycle.js');
const {assertMaterialsResolved}=await import('../server/jobMaterials.js');
const {paymentPosition}=await import('../server/paymentReconciliation.js');
const {queueTiquetPlanningClosure}=await import('../server/tiquetPlanningClosure.js');
const base=process.env.V79_TXN_SOURCE_DIR;
const index=base?fs.readFileSync(path.join(base,process.env.V79_TXN_VARIANT+'-index.js'),'utf8'):fs.readFileSync(new URL('../server/index.js',import.meta.url),'utf8');
const events=base?fs.readFileSync(path.join(base,process.env.V79_TXN_VARIANT+'-platformEvents.js'),'utf8'):fs.readFileSync(new URL('../server/platformEvents.js',import.meta.url),'utf8');
const queueSource=events.slice(events.indexOf('export async function queuePlatformEvent'),events.indexOf('export async function flushPlatformEvents')).replace('export async function','async function');
const queuePlatformEvent=new Function('db','uuidv4','financialEventReview','setImmediate','flushPlatformEvents','logger',queueSource+'return queuePlatformEvent;')(db,randomUUID,financialEventReview,()=>{},async()=>{}, {warn(){}});
const stageStart=index.indexOf('const updateJobStageInTransaction =')>=0?index.indexOf('const updateJobStageInTransaction ='):index.indexOf('const updateJobStage =');
const stage=index.slice(stageStart,index.indexOf('// Delivers (or re-delivers)',stageStart));
const create=index.slice(index.indexOf('app.post("/api/jobs",'),index.indexOf('// Update a job',index.indexOf('app.post("/api/jobs",')));
const edit=index.slice(index.indexOf('app.put("/api/jobs/:id",'),index.indexOf('// Change only the due date',index.indexOf('app.put("/api/jobs/:id",')));
const lifecycle=index.slice(index.indexOf('// Cancellation is a distinct'),index.indexOf('async function loadInvoiceContext',index.indexOf('// Cancellation is a distinct')));
const handlers={};
let notifications=0,folders=0;
const deps={app:{post(route,...args){handlers[route.endsWith('/cancel')?'cancel':route.endsWith('/reopen')?'reopen':'create']=args.at(-1)},put(_path,...args){handlers.edit=args.at(-1)}},
 authenticateToken:()=>{},requireAnyPagePermission:()=>()=>{},db,uuidv4:randomUUID,createScopedJobRelations,
 ...createScopedJobRelations(db),JOB_STATUSES:new Set(['request','estimation','in-progress','review','invoiced','completed','paid','cancelled']),
 createPortalCredential:()=>({token:randomUUID(),expiresAt:'2027-01-01T00:00:00Z'}),
 createNotification:async()=>{notifications++},ensureJobFolder:()=>{folders++;return '/synthetic'},appendProjectLog:()=>{},fs:{writeFileSync(){}},path,
 queuePlatformEvent,safeQueuePlatformEvent:async event=>queuePlatformEvent(event),
 assertDeliveryAccepted,assertMaterialsResolved,paymentPosition,queueTiquetPlanningClosure,isProduction:false,
 logger:{audit(){}},badRequest:(res,message)=>res.status(400).json({error:message})};
new Function(...Object.keys(deps),stage+create+edit+lifecycle)(...Object.values(deps));
const account='fixture-'+randomUUID();
const other='fixture-'+randomUUID();
const timestamp='2026-12-05T00:00:00Z';
const badLog=()=>({id:randomUUID(),action:null,timestamp,user:'fixture'});
const goodLog=()=>({id:randomUUID(),action:'synthetic action',timestamp,user:'fixture'});
async function call(kind,id,body,accountId=account,actor='fixture@example.invalid'){
 const result={code:200};
 const res={status(n){result.code=n;return this},json(b){result.body=b;return this}};
 await handlers[kind]({params:{id},body,accountId,user:{id:'fixture-user',email:actor}},res);
 return result;
}
const row=(id)=>db.prepare('SELECT * FROM jobs WHERE id=? AND account_id=?').get(id,account);
const count=async(table,column,id,scope=account)=>Number((await db.prepare('SELECT count(*) AS n FROM '+table+' WHERE '+column+'=? AND account_id=?').get(id,scope)).n);
before(async()=>{
 await ensureDbReady();
 await db.exec(`ALTER TABLE jobs ADD CONSTRAINT fixture_cancel_fault CHECK (cancellationreason IS DISTINCT FROM 'Synthetic cancellation failure');
 ALTER TABLE activity_logs ADD CONSTRAINT fixture_reopen_fault CHECK (NOT ("user"='fixture-fail-reopen@example.invalid' AND action='Cancelled ticket reopened as Request'));`);
 for(const a of [account,other])await db.prepare('INSERT INTO accounts(id,name,createdAt) VALUES(?,?,?)').run(a,a,timestamp);
});
after(async()=>{await db.pool?.end()});
test('creation fault rolls back parent, tags, client and durable event',async()=>{
 const id=randomUUID(),client='fixture-'+randomUUID(),priorFolders=folders;
 const res=await call('create',id,{id,title:'Synthetic',client,tags:['one'],activityLog:[badLog()]});
 assert.equal(res.code,500);
 assert.equal(await row(id),undefined);
 assert.equal(await count('job_tags','job_id',id),0);
 assert.equal(await count('clients','name',client),0);
 assert.equal(await count('platform_event_outbox','subject_id',id),0);
 assert.equal(folders,priorFolders);
});
test('edit failure rolls back stage, fields, tags, audit and durable event',async()=>{
 const id=randomUUID();
 assert.equal((await call('create',id,{id,title:'Original',client:'QA',tags:['original']})).code,201);
 const prior=await row(id);
 const priorEvents=await count('platform_event_outbox','subject_id',id);
 const priorAudit=await count('activity_logs','job_id',id);
 const priorNotify=notifications;
 const res=await call('edit',id,{title:'Changed',status:'estimation',tags:['changed'],activityLog:[badLog()]});
 assert.equal(res.code,500);
 const after=await row(id);
 assert.equal(after.status,prior.status);
 assert.equal(after.title,prior.title);
 assert.equal(after.timeLogs,prior.timeLogs);
 assert.deepEqual(await deps.getJobTags(id,account),['original']);
 assert.equal(await count('platform_event_outbox','subject_id',id),priorEvents);
 assert.equal(await count('activity_logs','job_id',id),priorAudit);
 assert.equal(notifications,priorNotify);
});
test('normal create and stage edit commit once with scoped audit and event',async()=>{
 const id=randomUUID();
 const created=await call('create',id,{id,title:'Original',client:'QA',tags:['one'],activityLog:[goodLog()]});
 assert.equal(created.code,201);
 assert.ok(created.body.clientId);
 assert.equal(await count('platform_event_outbox','subject_id',id),1);
 const changed=await call('edit',id,{title:'Changed',status:'estimation',tags:['two'],activityLog:[goodLog()]});
 assert.equal(changed.code,200);
 assert.equal(changed.body.status,'estimation');
 assert.equal(changed.body.title,'Changed');
 assert.deepEqual(changed.body.tags,['two']);
 assert.equal(await count('platform_event_outbox','subject_id',id),2);
 assert.equal(await count('activity_logs','job_id',id),3);
 const denied=await call('edit',id,{title:'Wrong account'},other);
 assert.equal(denied.code,404);
 assert.equal((await row(id)).title,'Changed');
});
test('delivery gate still blocks completing an unaccepted ticket',async()=>{
 const id=randomUUID();
 assert.equal((await call('create',id,{id,title:'QA',client:'QA',amount:100})).code,201);
 const res=await call('edit',id,{status:'completed'});
 assert.equal(res.code,409);
 assert.equal((await row(id)).status,'request');
 assert.equal(await count('platform_event_outbox','subject_id',id),1);
});
test('concurrent matching stage edits emit one transition event',async()=>{
 const id=randomUUID();
 assert.equal((await call('create',id,{id,title:'QA',client:'QA',tags:['one']})).code,201);
 const results=await Promise.all([
   call('edit',id,{status:'estimation',title:'A',tags:['a']}),
   call('edit',id,{status:'estimation',title:'B',tags:['b']}),
 ]);
 assert.ok(results.every(r=>r.code===200));
 assert.equal((await row(id)).status,'estimation');
 assert.equal(await count('platform_event_outbox','subject_id',id),2);
 assert.equal(await count('activity_logs','job_id',id),1);
 const saved=await row(id);
 assert.deepEqual(await deps.getJobTags(id,account),[saved.title.toLowerCase()]);
});

test('cancellation metadata failure leaves stage, portal credential and audit unchanged',async()=>{
 const id=randomUUID();
 assert.equal((await call('create',id,{id,title:'QA',client:'QA'})).code,201);
 const res=await call('cancel',id,{reason:'Synthetic cancellation failure'});
 assert.equal(res.code,500);
 const saved=await row(id);
 assert.equal(saved.status,'request');
 assert.equal(saved.secureTokenRevokedAt,null);
 assert.equal(saved.cancellationReason,null);
 assert.equal(await count('activity_logs','job_id',id),0);
 assert.equal(await count('platform_event_outbox','subject_id',id),1);
});
test('reopening audit failure leaves cancelled state and original revoked credential intact',async()=>{
 const id=randomUUID();
 assert.equal((await call('create',id,{id,title:'QA',client:'QA'})).code,201);
 assert.equal((await call('cancel',id,{reason:'Synthetic reason'})).code,200);
 const prior=await row(id);
 const res=await call('reopen',id,{},account,'fixture-fail-reopen@example.invalid');
 assert.equal(res.code,500);
 const saved=await row(id);
 assert.equal(saved.status,'cancelled');
 assert.equal(saved.secureTokenRevokedAt,prior.secureTokenRevokedAt);
 assert.equal(saved.cancellationReason,prior.cancellationReason);
 assert.equal(await count('activity_logs','job_id',id),2);
 assert.equal(await count('platform_event_outbox','subject_id',id),2);
});
test('concurrent cancellations and reopenings create one transition each',async()=>{
 const id=randomUUID();
 assert.equal((await call('create',id,{id,title:'QA',client:'QA'})).code,201);
 const cancel=await Promise.all([call('cancel',id,{reason:'Synthetic first reason'}),call('cancel',id,{reason:'Synthetic second reason'})]);
 assert.deepEqual(cancel.map(r=>r.code).sort(),[200,409]);
 const prior=await row(id);
 assert.ok(prior.secureTokenRevokedAt);
 const reopen=await Promise.all([call('reopen',id,{}),call('reopen',id,{})]);
 assert.deepEqual(reopen.map(r=>r.code).sort(),[200,409]);
 const saved=await row(id);
 assert.equal(saved.status,'request');
 assert.equal(saved.secureTokenRevokedAt,prior.secureTokenRevokedAt);
 assert.equal(saved.cancellationReason,prior.cancellationReason);
 assert.equal(await count('activity_logs','job_id',id),3);
 assert.equal(await count('platform_event_outbox','subject_id',id),3);
});
test('issued invoice outside terminal stage remains protected from cancellation',async()=>{
 const id=randomUUID();
 assert.equal((await call('create',id,{id,title:'QA',client:'QA',amount:100})).code,201);
 await db.prepare('UPDATE jobs SET invoiceSentAt=? WHERE id=? AND account_id=?').run(timestamp,id,account);
 assert.equal((await call('cancel',id,{reason:'Synthetic reason'})).code,409);
 assert.equal((await row(id)).status,'request');
});
