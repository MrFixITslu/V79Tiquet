import test from 'node:test';
import assert from 'node:assert/strict';
import {createHmac} from 'node:crypto';
import {acceptSupportNotice,listSupportNotices,supportInboxConfig,mountSupportInbox,SUPPORT_NOTICE_PATH,SUPPORT_REVIEW_PATH} from '../server/supportInboxNotice.mjs';
const inbox='00000000-0000-4000-8000-000000000001',thread='00000000-0000-4000-8000-000000000002',email='00000000-0000-4000-8000-000000000003',other='00000000-0000-4000-8000-000000000004';
const key=Buffer.from('synthetic-test-key-not-real-credentials'),secret='whsec_'+key.toString('base64'),now=1700000000000;
const config=supportInboxConfig({V79_SUPPORT_INTAKE_ENABLED:'1',V79_SUPPORT_INBOX_ID:inbox,V79_SUPPORT_ACCOUNT_ID:'tenant-a',V79_SUPPORT_WEBHOOK_SECRET:secret});
function signed(data={},type='inbox.email.received',stamp=now){
 const raw=Buffer.from(JSON.stringify({type,data:{inbox_id:inbox,thread_id:thread,email_id:email,...data}}));
 const t=String(stamp/1000),id='synthetic-event';
 return [raw,{'svix-timestamp':t,'svix-id':id,'svix-signature':'v1,'+createHmac('sha256',key).update(id+'.'+t+'.').update(raw).digest('base64')}];
}
function fixture({active=true}={}){
 const rows=new Map();let calls=0;
 const db={transaction:fn=>async()=>{calls++;return fn(db);},prepare(sql){
  return {async get(...p){
   if(sql.startsWith('SELECT id FROM accounts'))return active&&p[0]==='tenant-a'?{id:p[0]}:undefined;
   if(sql.includes('pg_advisory_xact_lock'))return {};
   if(sql.includes('FROM support_mail_notices'))return rows.get(p[0]+p[1]);
   throw Error('Unexpected SQL');
  },async run(...p){
   assert.match(sql,/^INSERT INTO support_mail_notices/);
   const [inbox_id,email_id,thread_id,account_id,fingerprint,received_at]=p;
   rows.set(inbox_id+email_id,{inbox_id,email_id,thread_id,account_id,fingerprint,received_at,state:'manual_review'});
  },async all(...p){
   assert.match(sql,/WHERE account_id=\? AND inbox_id=\?/);
   return [...rows.values()].filter(r=>r.account_id===p[0]&&r.inbox_id===p[1]).map(({inbox_id,email_id,thread_id,received_at,state})=>({inbox_id,email_id,thread_id,received_at,state}));
  }};
 }};
 return {db,rows,calls:()=>calls};
}
test('feature disabled and invalid configuration fail closed',async()=>{
 const f=fixture();
 assert.equal(supportInboxConfig({}),null);
 assert.throws(()=>supportInboxConfig({V79_SUPPORT_INTAKE_ENABLED:'1'}));
 assert.equal((await acceptSupportNotice(f.db,null,...signed(),now)).status,404);
 assert.equal(f.calls(),0);
});
test('tampered, expired, wrong inbox and outbound events never reach database',async()=>{
 const f=fixture(),[raw,headers]=signed();
 assert.equal((await acceptSupportNotice(f.db,config,Buffer.concat([raw,Buffer.from(' ')]),headers,now)).status,401);
 assert.equal((await acceptSupportNotice(f.db,config,...signed({},undefined,now-301000),now)).status,401);
 assert.equal((await acceptSupportNotice(f.db,config,...signed({inbox_id:other}),now)).state,'ignored');
 assert.equal((await acceptSupportNotice(f.db,config,...signed({},'inbox.email.sent'),now)).state,'ignored');
 assert.equal((await acceptSupportNotice(f.db,config,...signed({email_id:'invalid'}),now)).status,400);
 assert.equal(f.calls(),0);
});
test('signed intake persists only a review reference and deduplicates',async()=>{
 const f=fixture(),packet=signed({from:'unverified@example.test',text:'untrusted body'});
 assert.deepEqual(await acceptSupportNotice(f.db,config,...packet,now),{status:200,state:'manual_review'});
 assert.equal((await acceptSupportNotice(f.db,config,...packet,now)).state,'already_received');
 assert.equal(f.rows.size,1);
 assert.ok(!JSON.stringify([...f.rows.values()]).includes('untrusted'));
 assert.equal((await acceptSupportNotice(f.db,config,...signed({thread_id:other}),now)).status,409);
 assert.equal(f.rows.size,1);
});
test('inactive account denied and admin listing bound to configured tenant',async()=>{
 const f=fixture({active:false});
 assert.equal((await acceptSupportNotice(f.db,config,...signed(),now)).status,503);
 assert.equal(f.rows.size,0);
 const g=fixture();await acceptSupportNotice(g.db,config,...signed(),now);
 assert.equal(await listSupportNotices(g.db,config,'tenant-b'),null);
 assert.equal((await listSupportNotices(g.db,config,'tenant-a')).length,1);
});
test('read route has existing authentication and admin middleware, no mutating staff route',()=>{
 const routes=[],auth=()=>{},admin=()=>{};
 const app={post:(...a)=>routes.push(['POST',...a]),get:(...a)=>routes.push(['GET',...a])};
 mountSupportInbox(app,{db:fixture().db,config,authenticateToken:auth,requireAdmin:admin});
 assert.equal(routes.length,2);assert.equal(routes[0][1],SUPPORT_NOTICE_PATH);
 assert.deepEqual(routes[1].slice(0,4),['GET',SUPPORT_REVIEW_PATH,auth,admin]);
});

test('actual Express HTTP boundary accepts signed notices and denies unauthorised review',async()=>{
 const express=(await import('express')).default,app=express(),f=fixture();
 app.use(express.json({verify:(req,res,buf)=>{req.rawBody=Buffer.from(buf)}}));
 // Synthetic HTTP identity middleware; production uses existing live Hub auth.
 const auth=(req,res,next)=>{
  if(req.get('x-fixture-role')!=='admin')return res.sendStatus(401);
  req.accountId=req.get('x-fixture-account');next();
 };
 const admin=(req,res,next)=>next();
 mountSupportInbox(app,{db:f.db,config,authenticateToken:auth,requireAdmin:admin});
 const server=await new Promise(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s))});
 try{
  const base='http://127.0.0.1:'+server.address().port;
  const [raw,headers]=signed({},undefined,Math.floor(Date.now()/1000)*1000);
  let r=await fetch(base+SUPPORT_NOTICE_PATH,{method:'POST',headers:{'content-type':'application/json'},body:raw});
  assert.equal(r.status,401);
  r=await fetch(base+SUPPORT_NOTICE_PATH,{method:'POST',headers:{...headers,'content-type':'application/json'},body:raw});
  assert.equal(r.status,200);assert.equal((await r.json()).state,'manual_review');
  r=await fetch(base+SUPPORT_NOTICE_PATH,{method:'POST',headers:{...headers,'content-type':'application/json'},body:raw});
  assert.equal((await r.json()).state,'already_received');
  r=await fetch(base+SUPPORT_REVIEW_PATH);assert.equal(r.status,401);
  r=await fetch(base+SUPPORT_REVIEW_PATH,{headers:{'x-fixture-role':'admin','x-fixture-account':'tenant-b'}});assert.equal(r.status,404);
  r=await fetch(base+SUPPORT_REVIEW_PATH,{headers:{'x-fixture-role':'admin','x-fixture-account':'tenant-a'}});assert.equal(r.status,200);
  const body=await r.json();assert.equal(body.notices.length,1);assert.equal(body.automaticLinking,false);
 }finally{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
});
