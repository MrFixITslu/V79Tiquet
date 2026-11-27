import test from 'node:test';
import assert from 'node:assert/strict';
import {processVerifiedSupportReply} from '../server/supportReplyAdapter.mjs';
const inbox='00000000-0000-4000-8000-000000000001',email='00000000-0000-4000-8000-000000000002',customer='customer@example.invalid',support='support@example.invalid',reference='<invoice-qa@example.invalid>';
const binding={accountId:'qa-tenant',inboxId:inbox,recipientMailbox:support};
function input(){return {envelope:{inboxId:inbox,emailId:email},providerMessage:{id:email,inboxId:inbox,direction:'inbound',recipientMailbox:support,senderMailbox:customer,inReplyTo:reference,text:'Synthetic customer reply'},trustedSenderEvidence:{providerId:email,inboxId:inbox,authenticated:true,senderMailbox:customer,recipientMailbox:support}}}
function database({account='qa-tenant',match=true}={}){
 let prior=null,txCount=0,messages=0;
 const db={transaction:fn=>async()=>{txCount++;return fn({prepare(sql){return {
  get:async(...args)=>sql.includes('pg_advisory')?{}:prior,
  all:async(...args)=>{assert.equal(args.length,4);assert.equal(args[1],reference);assert.equal(args[2],customer);assert.equal(args[3],customer);return match&&args[0]===account?[{account_id:account,job_id:'qa-job'}]:[]},
  run:async(...args)=>{if(sql.includes('INSERT INTO job_messages')){messages++;assert.equal(args[5],account)}else{assert.equal(args[3],account);prior={fingerprint:args[1],account_id:account}}return {changes:1}}
 }}})}};
 return {db,get:()=>({txCount,messages})}
}
test('verified reply links once to its bound tenant; exact retry is idempotent',async()=>{
 const f=database();assert.deepEqual(await processVerifiedSupportReply(f.db,input(),binding),{state:'linked',jobId:'qa-job'});
 assert.equal((await processVerifiedSupportReply(f.db,input(),binding)).state,'already_linked');
 assert.equal(f.get().messages,1);
 const changed=input();changed.providerMessage.text='Changed body';
 await assert.rejects(processVerifiedSupportReply(f.db,changed,binding),/Conflicting mail receipt/);
});
test('unverified sender, wrong inbox, wrong recipient and missing binding never reach the database',async()=>{
 for(const mutate of [
  i=>{i.trustedSenderEvidence=null},
  i=>{i.providerMessage.inboxId='other'},
  i=>{i.providerMessage.recipientMailbox='other@example.invalid'}
 ]){
  const f=database(),i=input();mutate(i);assert.equal((await processVerifiedSupportReply(f.db,i,binding)).state,'manual_review');assert.equal(f.get().txCount,0);
 }
 const f=database();assert.equal((await processVerifiedSupportReply(f.db,input(),{...binding,accountId:null})).state,'manual_review');assert.equal(f.get().txCount,0);
});
test('another tenant or an unknown reference does not create a ticket or message',async()=>{
 for(const f of [database({account:'different-tenant'}),database({match:false})]){
  assert.equal((await processVerifiedSupportReply(f.db,input(),binding)).state,'manual_review');assert.equal(f.get().messages,0);
 }
 const f=database(),i=input();i.providerMessage.inReplyTo='arbitrary provider ID';assert.equal((await processVerifiedSupportReply(f.db,i,binding)).state,'manual_review');assert.equal(f.get().txCount,0);
});
