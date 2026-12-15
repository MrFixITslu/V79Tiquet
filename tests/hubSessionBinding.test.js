import test from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
import {createTiquetAuthentication} from '../server/hubAwareAuthentication.js';
import {createHubSessionStatusChecker} from '../server/hubSessionStatus.js';
import {createHash,createHmac} from 'node:crypto';
const jwtSecret='synthetic-tiquet-jwt-fixture';
const secret='synthetic-tiquet-service-fixture-0123456789';
const lineage='b'.repeat(64);
const identity={hubSessionId:lineage,organizationId:'org-qa',scopedUserId:'scoped-qa'};
const claims={id:'qa-user',account_id:'qa-account',hub_managed:true,hub_organization_id:'org-qa',hub_session_id:lineage};
const db={prepare(sql){return{async get(...args){
 if(sql.includes('FROM revoked_auth_tokens'))return null;
 if(sql.includes('FROM users'))return args[0]==='qa-user'&&args[1]==='qa-account'?{id:'qa-user',hub_user_id:'scoped-qa'}:null;
 if(sql.includes('FROM accounts'))return args[0]==='qa-account'?{status:'active',hub_organization_id:'org-qa'}:null;
 throw Error('Unexpected query');
}}}};
const sub=async()=>true;
function checkRequest(patch,checkHubSession,asCookie=false,checkHubSubscription=sub){
 const token=jwt.sign({...claims,...patch},jwtSecret,{expiresIn:'30m'});
 return new Promise(resolve=>{
  const req={headers:asCookie?{cookie:'tiquet_session='+token}:{authorization:'Bearer '+token}};
  let status=200;
  const res={status(n){status=n;return this},json(body){resolve({status,body})}};
  createTiquetAuthentication({jwt,jwtSecret,db,checkHubSubscription,checkHubSession})(req,res,()=>resolve({status,account:req.accountId}));
 });
}
test('actual JWT HTTP middleware checks exact signed session identity, denies missing lineage',async()=>{
 let calls=0;
 const check=async x=>{calls++;assert.deepEqual(x,identity);return true;};
 assert.equal((await checkRequest({},check)).status,200);
 assert.equal((await checkRequest({},check,true)).status,200);
 for(const value of [null,'','bad']) assert.equal((await checkRequest({hub_session_id:value},check)).status,401);
 assert.equal(calls,2);
 assert.equal((await checkRequest({},async()=>false)).body.code,'HUB_SESSION_EXPIRED');
 assert.equal((await checkRequest({},async()=>({active:true}))).status,401);
 assert.equal((await checkRequest({},async()=>{throw Error('offline')})).status,503);
 assert.equal((await checkRequest({},check,false,async()=>false)).status,403);
 assert.throws(()=>createTiquetAuthentication({jwt,jwtSecret,db,checkHubSession:check}),/requires entitlement/);
});
test('signed Hub status checks are uncached and fail closed after logout or transport failure',async()=>{
 let active=true,calls=0,offline=false;
 const check=createHubSessionStatusChecker({hubUrl:'http://hub.qa:3040',secret,transport:async(url,o)=>{
  calls++;assert.equal(new URL(url).pathname,'/api/platform/session/status');
  assert.equal(o.redirect,'error');
  assert.deepEqual(JSON.parse(o.body),{product:'tiquet',...identity});
  const h=createHash('sha256').update(o.body).digest('hex');
  const signed=createHmac('sha256',secret).update(['POST',url.pathname,o.headers['x-v79-timestamp'],h].join('\n')).digest('hex');
  assert.equal(o.headers['x-v79-signature'],signed);
  if(offline)throw Error('offline');
  return {ok:true,json:async()=>({active})};
 }});
 assert.equal(await check(identity),true);
 active=false;assert.equal(await check(identity),false);
 offline=true;assert.equal(await check(identity),false);
 assert.equal(await check({...identity,hubSessionId:'bad'}),false);
 assert.equal(calls,3);
});
