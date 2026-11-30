import test, {mock} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import pg from 'pg';
import {randomUUID} from 'node:crypto';
const kind=process.env.V79_EVENT_QA_KIND;
assert.ok(['tiquet','ffpro'].includes(kind));
assert.equal(process.env.PGHOST,'v79-org-pin-qa-db');
assert.equal(process.env.PGDATABASE,'eventqa');
assert.equal(process.env.NODE_ENV,'test');
const db=new pg.Client();
await db.connect();
const schema=kind+'qa';
const schemaSource=fs.readFileSync(new URL(kind==='tiquet'?'../server/schema.sql':'../server/db.js',import.meta.url),'utf8');
const migration='ALTER TABLE platform_event_outbox ADD COLUMN IF NOT EXISTS hub_organization_id TEXT;';
assert.ok(schemaSource.includes(migration));
test('real PostgreSQL outbox pins at queue time, holds historical/mismatched events and only delivers matching organisation',async t=>{
 t.after(async()=>{await db.end()});
 await db.query('CREATE SCHEMA '+schema);
 await db.query('SET search_path TO '+schema);
 const identity=kind==='tiquet'?'accounts':'users';
 const ownerColumn=kind==='tiquet'?'account_id':'user_id';
 const ownerType=kind==='tiquet'?'TEXT':'UUID';
 const rows=['match','missing','remap','historical'].map(name=>({name,id:randomUUID()}));
 const byName=Object.fromEntries(rows.map(r=>[r.name,r.id]));
 await db.query('CREATE TABLE '+identity+' (id '+ownerType+' PRIMARY KEY, hub_organization_id TEXT)');
 for(const r of rows)await db.query('INSERT INTO '+identity+' VALUES ($1,$2)',[r.id,r.name==='missing'?null:'qa-hub-org-a']);
 await db.query('CREATE TABLE platform_event_outbox (id TEXT PRIMARY KEY,'+ownerColumn+' '+ownerType+' NOT NULL,event_type TEXT NOT NULL,subject_id TEXT,correlation_id TEXT,occurred_at TEXT NOT NULL,payload_json TEXT NOT NULL,status TEXT NOT NULL DEFAULT \'pending\',attempts INTEGER NOT NULL DEFAULT 0,next_attempt_at TEXT,last_error TEXT,sent_at TEXT,created_at TEXT NOT NULL)');
 const stamp=new Date().toISOString();
 await db.query('INSERT INTO platform_event_outbox(id,'+ownerColumn+',event_type,occurred_at,payload_json,created_at) VALUES($1,$2,$3,$4,$5,$4)',['historical-event',byName.historical,'synthetic.event',stamp,'{}']);
 await db.query(migration);await db.query(migration);
 let old=await db.query('SELECT hub_organization_id FROM platform_event_outbox WHERE id=$1',['historical-event']);
 assert.equal(old.rows[0].hub_organization_id,null);
 if(kind==='tiquet'){
  const query=(sql,params)=>{let n=0;return db.query(sql.replace(/\?/g,()=>'$'+(++n)),params)};
  mock.module('../server/db.js',{defaultExport:{prepare(sql){return {run:(...params)=>query(sql,params),all:async(...params)=>(await query(sql,params)).rows}}}});
  mock.module('../server/logger.js',{namedExports:{logger:{warn(){}}}});
 }else mock.module('../server/db.js',{namedExports:{pool:db}});
 const w=await import('../server/platformEvents.js');
 delete process.env.V79_HUB_EVENT_URL;delete process.env.V79_HUB_EVENT_SECRET;
 const ids={};
 for(const name of ['match','missing','remap']){
  if(kind==='tiquet')ids[name]=await w.queuePlatformEvent({accountId:byName[name],type:'synthetic.event',payload:{fixture:true}});
  else ids[name]=await w.queueFinanceSnapshotEvent(db,byName[name],1,{transactions:[]});
 }
 await new Promise(setImmediate);
 for(const name of ['match','missing','remap']){
  const r=await db.query('SELECT hub_organization_id FROM platform_event_outbox WHERE id=$1',[ids[name]]);
  assert.equal(r.rows[0].hub_organization_id,name==='missing'?null:'qa-hub-org-a');
 }
 await db.query('UPDATE '+identity+' SET hub_organization_id=$1 WHERE id=$2',['qa-hub-org-b',byName.remap]);
 // A mapping added after enqueue must not make an older event eligible.
 await db.query('UPDATE '+identity+' SET hub_organization_id=$1 WHERE id=$2',['qa-hub-org-a',byName.missing]);
 let sent=[];
 const original=globalThis.fetch;
 t.after(()=>{globalThis.fetch=original});
 globalThis.fetch=async(url,init)=>{
  assert.equal(url,'http://synthetic-sink.invalid/api/platform/events');
  sent.push(JSON.parse(init.body));
  return new Response('{}',{status:201});
 };
 process.env.V79_HUB_EVENT_URL='http://synthetic-sink.invalid/api/platform/events';
 process.env.V79_HUB_EVENT_SECRET='synthetic-qa-only-secret-value-00000000000000';
 await w.flushPlatformEvents();
 assert.equal(sent.length,1);assert.equal(sent[0].id,ids.match);assert.equal(sent[0].organizationRef,'qa-hub-org-a');
 const result=await db.query('SELECT id,status,last_error,attempts FROM platform_event_outbox');
 const got=Object.fromEntries(result.rows.map(r=>[r.id,r]));
 assert.equal(got[ids.match].status,'sent');
 for(const id of [ids.missing,ids.remap,'historical-event']){
  assert.equal(got[id].status,'failed');
  assert.match(got[id].last_error,/manual review required/);
 }
 await w.flushPlatformEvents();assert.equal(sent.length,1);
 console.log(kind.toUpperCase()+'_REAL_POSTGRES_PIN_AND_DELIVERY=PASS');
});
