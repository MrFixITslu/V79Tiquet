import assert from 'node:assert/strict';
import {randomUUID,createHmac} from 'node:crypto';
if(process.env.V79_QA_DISPOSABLE!=='yes'||process.env.DB_HOST!=='127.0.0.1'||process.env.DB_NAME!=='supportnoticeqa'||process.env.DB_USER!=='supportnoticeqa'||process.env.DATABASE_URL||!/^\d+$/.test(process.env.DB_PORT||''))throw Error('Disposable supportnoticeqa database required');
const {default:db,ensureDbReady}=await import('../server/db.js');
const {acceptSupportNotice,listSupportNotices}=await import('../server/supportInboxNotice.mjs');
const a='synthetic-support-a',b='synthetic-support-b',inbox=randomUUID(),email=randomUUID(),thread=randomUUID(),key=Buffer.from('fixture-support-key-not-production'),now=Math.floor(Date.now()/1000)*1000;
const config={inboxId:inbox,accountId:a,secret:'whsec_'+key.toString('base64')};
function packet(data={}){
 const raw=Buffer.from(JSON.stringify({type:'inbox.email.received',data:{inbox_id:inbox,email_id:email,thread_id:thread,...data}})),id='fixture',t=String(now/1000);
 return [raw,{'svix-id':id,'svix-timestamp':t,'svix-signature':'v1,'+createHmac('sha256',key).update(id+'.'+t+'.').update(raw).digest('base64')}];
}
try{
 await ensureDbReady();
 assert.deepEqual(await db.prepare('SELECT current_database() AS db,current_user AS username').get(),{db:'supportnoticeqa',username:'supportnoticeqa'});
 for(const id of [a,b])await db.prepare('INSERT INTO accounts(id,name,createdAt) VALUES(?,?,?)').run(id,id,new Date(now).toISOString());
 const p=packet(),results=await Promise.all(Array.from({length:6},()=>acceptSupportNotice(db,config,...p,now)));
 assert.equal(results.filter(x=>x.state==='manual_review').length,1);
 assert.equal(results.filter(x=>x.state==='already_received').length,5);
 assert.equal((await acceptSupportNotice(db,config,...packet({thread_id:randomUUID()}),now)).status,409);
 assert.equal((await acceptSupportNotice(db,{...config,accountId:b},...p,now)).status,409);
 assert.equal(await listSupportNotices(db,config,b),null);
 const list=await listSupportNotices(db,config,a);
 assert.equal(list.length,1);assert.equal(list[0].email_id,email);assert.equal(list[0].state,'manual_review');
 assert.equal(Number((await db.prepare('SELECT COUNT(*) AS n FROM job_messages').get()).n),0);
 assert.equal(Number((await db.prepare('SELECT COUNT(*) AS n FROM jobs').get()).n),0);
 await db.prepare("UPDATE accounts SET status='suspended' WHERE id=?").run(a);
 assert.equal((await acceptSupportNotice(db,config,...packet({email_id:randomUUID()}),now)).status,503);
 console.log('SUPPORT_NOTICE_POSTGRES_PASS concurrent replay, conflict, tenant isolation, suspension, zero ticket writes');
}finally{await db.pool?.end();}
