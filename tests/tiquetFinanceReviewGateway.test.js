import test from 'node:test';
import assert from 'node:assert/strict';
import {signTiquetFinanceReview,verifyTiquetFinanceReview,deliverTiquetFinanceReview} from '../server/tiquetFinanceReviewGateway.js';
const secret='shared-planning-secret-for-test-only-0123456789';

test('Tiquet finance review signature rejects body tampering and expired timestamps',()=>{
 const timestamp=String(Date.now()),eventId='tiquet-finance-12345678',body=JSON.stringify({status:'review_required'});
 const signature=signTiquetFinanceReview(secret,{timestamp,eventId,body});
 assert.equal(verifyTiquetFinanceReview(secret,{timestamp,eventId,body,signature}),true);
 assert.equal(verifyTiquetFinanceReview(secret,{timestamp,eventId,body:body+' ',signature}),false);
 assert.equal(verifyTiquetFinanceReview(secret,{timestamp:String(Date.now()-400000),eventId,body,signature}),false);
 assert.equal(verifyTiquetFinanceReview('short',{timestamp,eventId,body,signature}),false);
});

test('Tiquet sender signs a fresh timestamp and stable event ID for each delivery attempt',async()=>{
 let request;
 const result=await deliverTiquetFinanceReview({db:{query:async()=>({rows:[{project_id:'project-1'}]})},
  baseUrl:'https://ffpro.example.test',secret,row:{accountId:'acct-1',jobId:'job-1',projectId:'project-1',
   organizationId:'org-1',eventId:'tiquet-finance-12345678',revision:4,reviewStatus:'review_required',
   reason:'Deposit shortfall',occurredAt:new Date().toISOString()},fetchImpl:async(url,options)=>{
    request={url,options};return {ok:true,status:200};
  }});
 assert.deepEqual(result,{kind:'sent'});assert.equal(request.url,'https://ffpro.example.test/api/gateway/webhooks/tiquet/finance-review');
 const body=JSON.parse(request.options.body),timestamp=request.options.headers['X-Tiquet-Finance-Timestamp'];
 assert.equal(body.eventId,'tiquet-finance-12345678');assert.equal(body.revision,4);
 assert.equal(verifyTiquetFinanceReview(secret,{timestamp,eventId:body.eventId,body:request.options.body,
  signature:request.options.headers['X-Tiquet-Finance-Signature']}),true);
});
