import assert from 'node:assert/strict';
import test from 'node:test';
import {applyOrganizationNameSync} from '../server/organizationNameSync.js';
const url=process.env.DATABASE_URL||'';
if(process.env.NODE_ENV!=='test'||process.env.V79_TIQ_NAME_QA!=='1'||!/^postgresql:\/\/tiq_name_qa:synthetic_name_qa@127\.0\.0\.1:[0-9]+\/tiq_name_qa$/.test(url)||!process.env.DATABASE_PATH?.endsWith('/no-sqlite-fixture.db')) throw Error('Disposable Tiquet database required');
const {default:db,ensureDbReady}=await import('../server/db.js');
await ensureDbReady();
const q=(sql,args=[])=>db.query(sql,args);
const base={eventId:'qa-name-event-1',organizationId:'qa-org-1',destination:'tiquet',name:'First name',nameRevision:1};
try {
 await q("INSERT INTO accounts (id,name,createdAt,status,hub_organization_id) VALUES ('qa-a','Old name','fixture','active','qa-org-1'),('qa-b','Other','fixture','active','qa-org-2'),('qa-c','Suspended','fixture','suspended','qa-org-3')");
 await q("INSERT INTO settings (id,name,account_id) VALUES ('qa-settings','Invoice identity','qa-a')");
 const account=async()=> (await q("SELECT name FROM accounts WHERE id='qa-a'")).rows[0].name;
 const revision=async()=>Number((await q("SELECT name_revision FROM hub_org_name_state WHERE account_id='qa-a'")).rows[0].name_revision);
 await test('real PostgreSQL: exact retry commits one receipt',async()=>{
  const results=await Promise.all([applyOrganizationNameSync(db,base),applyOrganizationNameSync(db,base)]);
  assert.equal(results.filter(x=>x.duplicate).length,1);
  assert.equal(await account(),'First name');assert.equal(await revision(),1);
  assert.equal(Number((await q("SELECT count(*) AS n FROM hub_org_name_receipts")).rows[0].n),1);
 });
 await test('real PostgreSQL: concurrent revisions converge on newest',async()=>{
  await Promise.all([applyOrganizationNameSync(db,{...base,eventId:'qa-name-2',name:'Second',nameRevision:2}),applyOrganizationNameSync(db,{...base,eventId:'qa-name-3',name:'Third',nameRevision:3})]);
  assert.equal(await account(),'Third');assert.equal(await revision(),3);
  assert.equal((await applyOrganizationNameSync(db,{...base,eventId:'qa-name-old',name:'Old',nameRevision:1})).obsolete,true);
  assert.equal(await account(),'Third');
 });
 await test('real PostgreSQL: reject conflict and inactive/foreign organisation',async()=>{
  for(const body of [{...base,name:'Changed'},{...base,eventId:'qa-name-conflict',nameRevision:3},{...base,eventId:'qa-name-inactive',organizationId:'qa-org-3'},{...base,eventId:'qa-name-missing',organizationId:'qa-absent'},{...base,organizationId:'qa-org-2'}])
   await assert.rejects(applyOrganizationNameSync(db,body),{name:'OrganizationNameConflict'});
  assert.equal((await q("SELECT name FROM accounts WHERE id='qa-b'")).rows[0].name,'Other');
 });
 await test('real PostgreSQL: failure rolls back account and revision',async()=>{
  await q("ALTER TABLE hub_org_name_receipts ADD CONSTRAINT qa_reject_receipt CHECK (event_id <> 'qa-rollback')");
  await assert.rejects(applyOrganizationNameSync(db,{...base,eventId:'qa-rollback',nameRevision:4,name:'Must roll back'}),{code:'23514'});
  assert.equal(await account(),'Third');assert.equal(await revision(),3);
  assert.equal((await q("SELECT name FROM settings WHERE id='qa-settings'")).rows[0].name,'Invoice identity');
  assert.equal(Number((await q("SELECT count(*) AS n FROM hub_org_name_receipts WHERE event_id='qa-rollback'")).rows[0].n),0);
 });
}finally{await db.pool.end();}
