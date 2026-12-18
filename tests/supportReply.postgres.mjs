import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
if(process.env.V79_QA_DISPOSABLE!=='yes'||process.env.DB_HOST!=='127.0.0.1'||process.env.DB_NAME!=='supportreplyqa'||process.env.DB_USER!=='supportreplyqa'||process.env.DATABASE_URL||!/^\d+$/.test(process.env.DB_PORT||''))throw Error('Disposable supportreplyqa database required');
const {default:db,ensureDbReady}=await import('../server/db.js');
const {processVerifiedSupportReply}=await import('../server/supportReplyAdapter.mjs');
const {sweepCommercialStages}=await import('../server/jobCommercialSync.js');
const org='qa-support-tenant-a',other='qa-support-tenant-b',job=randomUUID(),otherJob=randomUUID(),inbox=randomUUID(),sender='qa-customer@example.invalid',recipient='qa-support@example.invalid',ref='<qa-invoice-a@example.invalid>',otherRef='<qa-invoice-b@example.invalid>',now=new Date().toISOString();
const binding={accountId:org,inboxId:inbox,recipientMailbox:recipient};
function message(id=randomUUID(),reference=ref,text='Synthetic invoice reply'){
 return {envelope:{inboxId:inbox,emailId:id},providerMessage:{id,inboxId:inbox,direction:'inbound',recipientMailbox:recipient,senderMailbox:sender,inReplyTo:reference,text},trustedSenderEvidence:{providerId:id,inboxId:inbox,authenticated:true,senderMailbox:sender,recipientMailbox:recipient}};
}
try{
 await ensureDbReady();
 const identity=await db.prepare('SELECT current_database() AS db,current_user AS username').get();
 assert.deepEqual(identity,{db:'supportreplyqa',username:'supportreplyqa'});
 for(const [tenant,id,reference] of [[org,job,ref],[other,otherJob,otherRef]]){
  await db.prepare('INSERT INTO accounts(id,name,createdAt) VALUES(?,?,?)').run(tenant,tenant,now);
  await db.prepare("INSERT INTO jobs(id,title,client,status,createdAt,priority,clientEmail,account_id) VALUES(?,?,?,'invoiced',?,'medium',?,?)").run(id,'Synthetic QA job','QA customer',now,sender,tenant);
  await db.prepare('INSERT INTO ticket_mail_outbound_refs(message_id,account_id,job_id,recipient,provider_receipt,recorded_at) VALUES(?,?,?,?,?,?)').run(reference,tenant,id,sender,'qa-provider-receipt',now);
 }
 const email=message();
 const results=await Promise.all(Array.from({length:6},()=>processVerifiedSupportReply(db,email,binding)));
 assert.equal(results.filter(r=>r.state==='linked').length,1);
 assert.equal(results.filter(r=>r.state==='already_linked').length,5);
 const count=async(account)=>Number((await db.prepare('SELECT COUNT(*) AS n FROM job_messages WHERE account_id=?').get(account)).n);
 assert.equal(await count(org),1);assert.equal(await count(other),0);
 const changed=structuredClone(email);changed.providerMessage.text='Conflicting synthetic reply';
 await assert.rejects(processVerifiedSupportReply(db,changed,binding),/Conflicting mail receipt/);
 assert.equal((await processVerifiedSupportReply(db,email,{...binding,accountId:other})).state,'manual_review');
 assert.equal((await processVerifiedSupportReply(db,message(randomUUID(),otherRef),binding)).state,'manual_review');
 assert.equal((await processVerifiedSupportReply(db,message(randomUUID(),'<unknown@example.invalid>'),binding)).state,'manual_review');
 const forged=message();forged.trustedSenderEvidence=null;
 assert.equal((await processVerifiedSupportReply(db,forged,binding)).state,'manual_review');
 await db.prepare("UPDATE jobs SET status='cancelled' WHERE id=? AND account_id=?").run(job,org);
 assert.equal((await processVerifiedSupportReply(db,message(),binding)).state,'manual_review');
 assert.equal(await count(org),1);assert.equal(await count(other),0);
 assert.equal(Number((await db.prepare('SELECT COUNT(*) AS n FROM ticket_mail_reply_receipts').get()).n),1);
 console.log('SUPPORT_REPLY_POSTGRES_PASS: six concurrent replays yield one message; exact tenant, receipt and reference; cancelled, unknown, spoofed and cross-tenant replies denied');
 // Real database snapshot generation and advisory-lock test; transport mocked.
 const commercialJob=randomUUID(),project=randomUUID(),approval=randomUUID();
 await db.prepare('UPDATE accounts SET hub_organization_id=? WHERE id=?').run('qa-hub-org',org);
 await db.prepare("INSERT INTO jobs(id,title,client,status,createdAt,priority,clientEmail,account_id,amount,quoteApproved,depositPolicy) VALUES(?,?,?,'request',?,'medium',?,?,125,1,'waived')").run(commercialJob,'Synthetic commercial job','QA customer',now,sender,org);
 await db.prepare("INSERT INTO tiquet_planning_outbox(account_id,job_id,event_id,approved_at,status,project_id,commercial_snapshot) VALUES(?,?,?,?,'sent',?,?::jsonb)").run(org,commercialJob,approval,now,project,JSON.stringify({currency:'XCD',agreedValueMinor:12500}));
 let sent=[];
 const opts={db,baseUrl:'https://stage.invalid',secret:'qa-only-synthetic-signing-value-0000000000',fetchImpl:async(_url,request)=>{const body=JSON.parse(request.body);sent.push(body);return {ok:true,json:async()=>({projectId:project,revision:body.revision})}}};
 await db.transaction(async tx=>{
  await tx.query("SELECT pg_advisory_xact_lock(hashtext('v79-commercial-snapshot-sweep'))");
  assert.deepEqual(await sweepCommercialStages(opts),{busy:true,delivered:0});
 })();
 assert.equal(sent.length,0);
 assert.deepEqual(await sweepCommercialStages(opts),{delivered:1,held:0});assert.equal(sent[0].stage,'Approved');
 await db.prepare("UPDATE jobs SET status='in-progress' WHERE id=? AND account_id=?").run(commercialJob,org);
 assert.deepEqual(await sweepCommercialStages(opts),{delivered:1,held:0});assert.equal(sent[1].stage,'In Progress');
 await db.prepare("UPDATE jobs SET status='request' WHERE id=? AND account_id=?").run(commercialJob,org);
 assert.deepEqual(await sweepCommercialStages(opts),{delivered:0,held:1});
 const snapshot=await db.prepare('SELECT revision,delivered_revision,payload FROM job_commercial_snapshots WHERE account_id=? AND job_id=?').get(org,commercialJob);
 assert.equal(Number(snapshot.revision),2);assert.equal(Number(snapshot.delivered_revision),2);assert.equal(snapshot.payload.stage,'In Progress');
 console.log('COMMERCIAL_SYNC_POSTGRES_PASS: advisory lock prevents concurrent regeneration; committed revisions advance once and regressions are held');

}finally{await db.pool?.end()}
