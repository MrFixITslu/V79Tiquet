import test from 'node:test';
import assert from 'node:assert/strict';
import {approvePaymentAdjustment} from '../server/paymentReconciliation.js';

function fixture({permission=true,proposer='owner1',actor='approver2',kind='credit_note'}={}){
 const writes=[];
 const job={id:'job1',account_id:'tenantA',amount:100,invoiceSentAt:'2026-12-01',depositpolicy:'waived'};
 const adjustment={id:'adj1',proposed_by:proposer,fingerprint:'fp1',state:'pending',kind,amount_minor:1000,currency:'XCD',payment_id:'payment1'};
 const tx={
  prepare(sql){return {get:async()=>job,run:async(...args)=>{writes.push({sql,args});}};},
  async query(sql,args){
   if(sql.includes('FROM users u JOIN accounts a'))return {rows:[{role:'Staff',oauth_provider:'v79-hub',hub_user_id:'hub-approver',hub_organization_id:'orgA',status:'active'}]};
   if(sql.includes('FROM user_permissions p'))return {rows:permission?[{one:1}]:[]};
   if(sql.includes('FROM payment_adjustments WHERE id='))return {rows:[adjustment]};
   if(sql.includes('FROM accounts WHERE id='))return {rows:[{id:'tenantA'}]};
   if(sql.includes('LEFT JOIN settings'))return {rows:[{hub_organization_id:'orgA',currency:'XCD',commercial_snapshot:{currency:'XCD'}}]};
   if(sql.includes('FROM job_payment_positions_v2'))return {rows:[{gross_minor:10000,refund_minor:0,credit_minor:0,adjustment_revision:0,agreed_minor:10000,currency_conflict:false}]};
   if(sql.startsWith('UPDATE payment_adjustments')){writes.push({sql,args});return {rows:[]};}
   if(sql.includes('FROM payments WHERE id='))return {rows:[{amount:100,payment_currency:'XCD'}]};
   if(sql.includes('SUM(amount_minor)'))return {rows:[{amount:0}]};
   throw Error('Unexpected SQL: '+sql);
  }
 };
 return {db:{transaction:fn=>()=>fn(tx)},writes,actor};
}
const request={accountId:'tenantA',jobId:'job1',adjustmentId:'adj1',expectedFingerprint:'fp1'};
test('distinct delegated approver can approve a credit note and audit it',async()=>{
 const f=fixture();const result=await approvePaymentAdjustment(f.db,{...request,actor:f.actor});
 assert.equal(result.state,'approved');
 assert.ok(f.writes.some(x=>x.sql.includes('UPDATE payment_adjustments')&&x.args[1]==='approver2'));
 assert.ok(f.writes.some(x=>x.sql.includes('INSERT INTO activity_logs')));
});
test('distinct delegated approver can approve a bounded refund and audit it',async()=>{
 const f=fixture({kind:'refund'});const result=await approvePaymentAdjustment(f.db,{...request,actor:f.actor});
 assert.equal(result.state,'approved');
 assert.ok(f.writes.some(x=>x.sql.includes('UPDATE payment_adjustments')));
});
test('missing delegated permission cannot approve or write',async()=>{
 const f=fixture({permission:false});
 await assert.rejects(approvePaymentAdjustment(f.db,{...request,actor:f.actor}),{code:'ADJUSTMENT_APPROVER_FORBIDDEN'});
 assert.equal(f.writes.length,0);
});
