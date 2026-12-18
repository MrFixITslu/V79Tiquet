import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {signTiquetFinanceReview,verifyTiquetFinanceReview,deliverTiquetFinanceReview} from '../server/tiquetFinanceReviewGateway.js';

const secret='isolated-finance-review-signing-secret-0123456789';
const row={accountId:'qa-account',jobId:'qa-job',projectId:'qa-project',organizationId:'qa-org',
 eventId:'tiquet-finance-12345678',revision:4,reviewStatus:'review_required',
 reason:'Synthetic deposit shortfall',occurredAt:new Date().toISOString()};

test('finance-review HMAC binds method, path, timestamp, event identity and exact body',()=>{
 const timestamp=String(Date.now()),body=JSON.stringify({status:'review_required'});
 const signature=signTiquetFinanceReview(secret,{timestamp,eventId:row.eventId,body});
 assert.equal(verifyTiquetFinanceReview(secret,{timestamp,eventId:row.eventId,body,signature}),true);
 assert.equal(verifyTiquetFinanceReview(secret,{timestamp,eventId:row.eventId,body:body+' ',signature}),false);
 assert.equal(verifyTiquetFinanceReview(secret,{timestamp,eventId:row.eventId,body,signature:'0'.repeat(64)}),false);
 assert.equal(verifyTiquetFinanceReview(secret,{timestamp:String(Date.now()-400000),eventId:row.eventId,body,signature}),false);
 assert.equal(verifyTiquetFinanceReview('short',{timestamp,eventId:row.eventId,body,signature}),false);
 assert.equal(verifyTiquetFinanceReview(secret,{timestamp,eventId:'bad',body,signature}),false);
});

test('sender posts to HTTPS with verifiable signature and requires matching acknowledgement',async()=>{
 const seen=[];
 const server=http.createServer((req,res)=>{
  let body='';req.setEncoding('utf8');req.on('data',x=>body+=x);req.on('end',()=>{
   const eventId=req.headers['x-tiquet-finance-event'];
   const valid=req.method==='POST'&&req.url==='/api/gateway/webhooks/tiquet/finance-review'&&
    verifyTiquetFinanceReview(secret,{timestamp:req.headers['x-tiquet-finance-timestamp'],eventId,body,
     signature:req.headers['x-tiquet-finance-signature']});
   seen.push({valid,body});
   res.writeHead(valid?200:401,{'content-type':'application/json'});
   res.end(JSON.stringify(valid?{ok:true,eventId,revision:JSON.parse(body).revision}:{ok:false}));
  });
 });
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 const port=server.address().port;
 try{
  const result=await deliverTiquetFinanceReview({db:{query:async()=>({rows:[{project_id:row.projectId}]})},
   baseUrl:'https://ffpro.example.test',secret,row,fetchImpl:async(url,options)=>{
    // Preserve HTTPS contract while routing to the local receiver fixture.
    assert.equal(url,'https://ffpro.example.test/api/gateway/webhooks/tiquet/finance-review');
    const response=await fetch('http://127.0.0.1:'+port+new URL(url).pathname,{method:options.method,headers:options.headers,body:options.body});
    return response;
   }});
  assert.deepEqual(result,{kind:'sent'});
  assert.equal(seen.length,1);assert.equal(seen[0].valid,true);
  assert.equal(JSON.parse(seen[0].body).projectId,row.projectId);
 }finally{await new Promise(resolve=>server.close(resolve));}
});

test('sender refuses disabled or untrusted destinations and retries missing FFPRO linkage',async()=>{
 assert.deepEqual(await deliverTiquetFinanceReview({db:{query:async()=>({rows:[]})},baseUrl:'http://ffpro.test',secret,row}),{kind:'disabled'});
 assert.deepEqual(await deliverTiquetFinanceReview({db:{query:async()=>({rows:[]})},baseUrl:'https://ffpro.test',secret:'short',row}),{kind:'disabled'});
 const waiting={...row,projectId:null};
 assert.deepEqual(await deliverTiquetFinanceReview({db:{query:async()=>({rows:[]})},baseUrl:'https://ffpro.test',secret,row:waiting}),{kind:'retry',reason:'FFPRO project handoff not yet confirmed'});
});

test('sender refuses an unconfirmed project ID even when outbox already contains one',async()=>{
 let sent=false;
 const result=await deliverTiquetFinanceReview({db:{query:async()=>({rows:[]})},
  baseUrl:'https://ffpro.example.test',secret,row,
  fetchImpl:async()=>{sent=true;throw Error('must not send');}});
 assert.equal(result.kind,'retry');
 assert.equal(sent,false);
});

test('sender does not mark event sent when FFPRO acknowledgement identity differs',async()=>{
 const result=await deliverTiquetFinanceReview({db:{query:async()=>({rows:[{project_id:row.projectId}]})},baseUrl:'https://ffpro.example.test',secret,row,
  fetchImpl:async()=>({ok:true,json:async()=>({ok:true,eventId:'different-event',revision:row.revision})})});
 assert.equal(result.kind,'retry');
 assert.match(result.reason,/identity mismatch/);
});
