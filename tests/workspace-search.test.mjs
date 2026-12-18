import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash,createHmac } from 'node:crypto';
import { createWorkspaceSearch } from '../server/workspace-search.mjs';
const secret='synthetic-search-fixture-key-not-for-production';
const now=()=>1796920000000;
const path='/api/platform/workspace-search';
const body={organizationId:'org-a',scopedUserId:'user-a',hubSessionId:'a'.repeat(64),query:'fixture',requestId:'req-a'};
function request(payload=body,signatureOverride){
  const rawBody=Buffer.from(JSON.stringify(payload)),time=String(now());
  const canonical=['POST',path,time,createHash('sha256').update(rawBody).digest('hex')].join('\n');
  const headers={'x-v79-timestamp':time,'x-v79-service-id':'v79-hub-search','x-v79-signature':signatureOverride??createHmac('sha256',secret).update(canonical).digest('hex')};
  return {method:'POST',originalUrl:path,rawBody,get:name=>headers[name]};
}
async function invoke({req=request(),role='Staff',permissions=['jobs'],entitled=true,active=true,changeRole=false,configured=true}={}){
  let lookups=0,queried=0;const response={code:200,setHeader(){},status(code){this.code=code;return this;},json(value){this.value=value;return this;}};
  const db={async query(sql,args){
    if(sql.startsWith('SELECT a.id')){
      lookups++;assert.deepEqual(args,['org-a','user-a']);
      return {rows:[{account_id:'account-a',id:'local-a',role,permissions:changeRole&&lookups>1?[]:permissions}]};
    }
    queried++;
    if(sql.startsWith('SELECT j.id')){
      assert.deepEqual(args,['account-a','org-a','local-a','user-a',role,JSON.stringify(permissions),'fixture']);
      assert.match(sql,/u.permissions IS NOT DISTINCT FROM \$6/);
    }else{
      assert.deepEqual(args,['account-a','fixture']);assert.match(sql,/WHERE account_id=\$1/);
    }
    assert.match(sql,/LIMIT 10/);
    return {rows:[{id:'job-a',title:'fixture job'}]};
  }};
  await createWorkspaceSearch({db,secret:configured?secret:'',now,checkSession:async()=>active,checkEntitlement:async()=>entitled})(req,response);
  return {response,queried};
}
test('authorised job projection is bounded and identity-bound',async()=>{
  const {response,queried}=await invoke();
  assert.equal(response.code,200);assert.equal(queried,2);
  assert.deepEqual(response.value,{requestId:'req-a',tenantId:'org-a',scopedUserId:'user-a',results:[{type:'job',id:'job-a',label:'fixture job',reference:'job-a'}]});
});
test('denied identity, missing job permission, bad signature and unset secret disclose no jobs',async()=>{
  for(const options of [{entitled:false},{active:false},{permissions:['dashboard']},{req:request(body,'b'.repeat(64))},{configured:false}]){
    const {response,queried}=await invoke(options);assert.notEqual(response.code,200);assert.equal(queried,0);assert.equal(response.value.results,undefined);
  }
});
test('role revoked during query prevents result disclosure',async()=>{
  const {response}=await invoke({changeRole:true});assert.equal(response.code,403);assert.equal(response.value.results,undefined);
});
