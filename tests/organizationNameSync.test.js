import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {validateOrganizationNameSync,applyOrganizationNameSync,createOrganizationNameSyncHandler} from '../server/organizationNameSync.js';
const base={eventId:'qa-event-1',organizationId:'qa-org-1',destination:'tiquet',name:'New Name',nameRevision:2};
function fixture(){
 let store={accounts:[{id:'a1',hub_organization_id:'qa-org-1',status:'active',name:'Original',invoiceName:'Invoice Name'},{id:'a2',hub_organization_id:'qa-org-2',status:'active',name:'Other'}],states:[],receipts:[]};
 let fail=false;
 const db={transaction(fn){return async()=>{
  const draft=structuredClone(store);
  const result=await fn({prepare(sql){return {
   async get(v){
    if(sql.includes('FROM accounts')){assert.match(sql,/FOR UPDATE/);return draft.accounts.find(a=>a.hub_organization_id===v);}
    if(sql.includes('FROM hub_org_name_receipts'))return draft.receipts.find(r=>r.event_id===v);
    if(sql.includes('FROM hub_org_name_state'))return draft.states.find(r=>r.account_id===v);
    throw Error('unexpected query');
   },
   async run(...v){
    if(sql.startsWith('UPDATE accounts')){
     const a=draft.accounts.find(a=>a.id===v[1]&&a.hub_organization_id===v[2]&&a.status===v[3]);
     if(a)a.name=v[0];return {changes:a?1:0};
    }
    if(sql.startsWith('INSERT INTO hub_org_name_state')){
     draft.states=draft.states.filter(r=>r.account_id!==v[0]);draft.states.push({account_id:v[0],name_revision:v[1],name:v[2]});return {changes:1};
    }
    if(sql.startsWith('INSERT INTO hub_org_name_receipts')){
     if(fail)throw Error('simulated receipt write failure');
     draft.receipts.push({event_id:v[0],account_id:v[1],name_revision:v[2],payload_hash:v[3]});return {changes:1};
    }
    throw Error('unexpected mutation');
   }
  };}});
  store=draft;return result;
 };}};
 return {db,get store(){return store;},fail(){fail=true;}};
}
test('validates exact Hub payload and rejects foreign destination or malformed fields',()=>{
 assert.deepEqual(validateOrganizationNameSync(base),base);
 for(const patch of [{destination:'pos'},{name:' bad'},{name:'x\n'},{name:''},{nameRevision:0},{nameRevision:1.1},{nameRevision:Infinity},{eventId:'x /'},{extra:true}]){
  assert.equal(validateOrganizationNameSync({...base,...patch}),null);
 }
});
test('applies once and preserves invoice name and other tenant',async()=>{
 const x=fixture();
 assert.deepEqual(await applyOrganizationNameSync(x.db,base),{duplicate:false,obsolete:false});
 assert.equal(x.store.accounts[0].name,base.name);
 assert.equal(x.store.accounts[0].invoiceName,'Invoice Name');
 assert.equal(x.store.accounts[1].name,'Other');
 assert.deepEqual(await applyOrganizationNameSync(x.db,base),{duplicate:true});
 assert.equal(x.store.receipts.length,1);
});
test('rejects reused event IDs, same-revision conflicts, missing or inactive tenant',async()=>{
 const x=fixture();await applyOrganizationNameSync(x.db,base);
 for(const change of [{name:'Different'},{organizationId:'qa-org-2'},{eventId:'qa-event-2'},{organizationId:'qa-absent'}])
  await assert.rejects(applyOrganizationNameSync(x.db,{...base,...change}),{name:'OrganizationNameConflict'});
 x.store.accounts[0].status='suspended';
 await assert.rejects(applyOrganizationNameSync(x.db,base),{name:'OrganizationNameConflict'});
 assert.equal(x.store.receipts.length,1);
});
test('older events receive durable receipt without replacing newer name',async()=>{
 const x=fixture();await applyOrganizationNameSync(x.db,base);
 assert.deepEqual(await applyOrganizationNameSync(x.db,{...base,eventId:'qa-event-old',nameRevision:1,name:'Old'}),{duplicate:false,obsolete:true});
 assert.equal(x.store.accounts[0].name,base.name);
 assert.equal(x.store.states[0].name_revision,2);assert.equal(x.store.receipts.length,2);
});
test('failed receipt write rolls back the name and revision in the transaction adapter',async()=>{
 const x=fixture();x.fail();
 await assert.rejects(applyOrganizationNameSync(x.db,base),/receipt write failure/);
 assert.equal(x.store.accounts[0].name,'Original');assert.equal(x.store.states.length,0);assert.equal(x.store.receipts.length,0);
});
test('handler acknowledges exact Hub delivery and fails closed',async()=>{
 const x=fixture();
 let code=200,body;
 const res={setHeader(k,v){assert.equal(k,'Cache-Control');assert.equal(v,'no-store');},status(n){code=n;return this;},json(v){body=v;return this;}};
 await createOrganizationNameSyncHandler(x.db)({body:base},res);
 assert.equal(code,200);assert.deepEqual(body,{accepted:true,...base,duplicate:false,obsolete:false});
 await createOrganizationNameSyncHandler(x.db)({body:{...base,name:'Conflict'}},res);
 assert.equal(code,409);
 await createOrganizationNameSyncHandler(x.db)({body:{...base,destination:'pos'}},res);
 assert.equal(code,400);
});
test('production wiring requires a dedicated key and preserves canonical display on provisioning',()=>{
 const read=p=>readFileSync(new URL('../'+p,import.meta.url),'utf8');
 const platform=read('server/platform.js');
 const start=platform.indexOf('router.post("/organization/name/sync"');
 const end=platform.indexOf('createOrganizationNameSyncHandler(db));',start);
 assert.ok(start>=0&&end>start,'dedicated rename route must be mounted');
 const route=platform.slice(start,end+'createOrganizationNameSyncHandler(db));'.length);
 assert.match(route,/V79_ORG_NAME_TIQ_SECRET/);
 assert.doesNotMatch(route,/V79_PLATFORM_SHARED_SECRET|V79_TIQUET_LAUNCH_SECRET/);
 assert.match(route,/Buffer.isBuffer\(req.rawBody\)/);
 assert.match(read('server/hubProvisioning.js'),/CASE WHEN EXISTS \(SELECT 1 FROM hub_org_name_state/);
 assert.match(read('src/App.tsx'),/activeBusiness!\.hubManaged \? activeBusiness!\.name/);
});
