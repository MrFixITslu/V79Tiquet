import test from 'node:test';
import assert from 'node:assert/strict';
import {validatedPaymentPosition,paymentPosition,currencyFor} from '../server/paymentReconciliation.js';
import {commercialSnapshot} from '../server/jobCommercialSync.js';
import {sendTiquetPlanningClosure} from '../server/tiquetPlanningClosure.js';
const base={gross_minor:10000,refund_minor:0,credit_minor:0,adjustment_revision:0,agreed_minor:10000,ledger_currency:'XCD',currency_conflict:false};
test('only explicitly validated currency evidence can settle',async()=>{
 assert.equal(validatedPaymentPosition(base).status,'settled');
 for(const conflict of [true,null,undefined])assert.throws(()=>validatedPaymentPosition({...base,currency_conflict:conflict}),{code:'PAYMENT_CURRENCY_MISMATCH'});
 await assert.rejects(paymentPosition({query:async()=>({rows:[{...base,currency_conflict:true}]})},'a','j'),{code:'PAYMENT_CURRENCY_MISMATCH'});
});
test('currency must be pinned to approved commercial terms before a monetary write',async()=>{
 const call=async rows=>{const q=[];const result=await currencyFor({query:async(sql,params)=>{q.push(sql);return {rows:sql.includes('FOR SHARE')?[{id:'a'}]:rows}}},'a','j');assert.match(q[0],/FOR SHARE/);return result};
 assert.equal((await call([{currency:'XCD',commercial_snapshot:{currency:'XCD'}}])).currency,'XCD');
 for(const rows of [[{currency:'XCD',commercial_snapshot:null}],[{currency:'USD',commercial_snapshot:{currency:'XCD'}}],[{currency:'XCD',commercial_snapshot:{currency:'XCD'}},{currency:'XCD',commercial_snapshot:{currency:'XCD'}}]])await assert.rejects(call(rows),{code:'PAYMENT_CURRENCY_MISMATCH'});
});
test('mixed ledger cannot produce a paid commercial snapshot or close a project',async()=>{
 const row={...base,currency_conflict:true,commercial_snapshot:{currency:'XCD',agreedValueMinor:10000},amount:100,quoteApproved:1,status:'paid',depositPolicy:'waived',accepted_at:'fixture',invoiceSentAt:'fixture'};
 assert.equal(commercialSnapshot(row),null);
 const result=await sendTiquetPlanningClosure({db:{query:async()=>({rows:[{organizationId:'qa',status:'paid',amount:100,paid:100,acceptedAt:'fixture',invoiceSentAt:'fixture',currency_conflict:true}]})},row:{accountId:'a',jobId:'j',projectId:'p'},baseUrl:'https://example.invalid',secret:'x'.repeat(32),fetchImpl:async()=>{throw Error('must not send')}});
 assert.equal(result.kind,'retry');assert.match(result.reason,/currency/);
});
