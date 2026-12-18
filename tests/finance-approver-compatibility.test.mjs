import test from 'node:test';
import assert from 'node:assert/strict';
import {assertAdjustmentApprover} from '../server/financeOwner.js';

function fakeQuery({owner=false,delegated=false,active=true,hub=true,sameTenant=true}={}){
 return {query:async(sql,params)=>{
  assert.deepEqual(params,['actor1','tenantA']);
  if(sql.includes('FROM users u JOIN accounts a')){
   assert.match(sql,/FOR SHARE OF u,a/);
   return {rows:sameTenant?[{role:owner?'Admin':'Staff',oauth_provider:hub?'v79-hub':'local',hub_user_id:'hub1',hub_organization_id:'org1',status:active?'active':'suspended'}]:[]};
  }
  assert.match(sql,/FROM user_permissions p/);
  assert.match(sql,/p.account_id=\$2/);
  assert.match(sql,/FOR SHARE/);
  return {rows:delegated?[{one:1}]:[]};
 }};
}
async function check(options){return assertAdjustmentApprover(fakeQuery(options),'tenantA','actor1');}
test('existing Hub-linked owner retains approval authority without delegation',async()=>assert.doesNotReject(check({owner:true})));
test('Hub-linked delegated approver has approval authority',async()=>assert.doesNotReject(check({delegated:true})));
test('unprivileged Hub-linked user cannot approve',async()=>assert.rejects(check({}),{code:'ADJUSTMENT_APPROVER_FORBIDDEN'}));
test('revoked delegated approval permission fails closed',async()=>assert.rejects(check({delegated:false}),{code:'ADJUSTMENT_APPROVER_FORBIDDEN'}));
test('suspended account cannot approve even with grant',async()=>assert.rejects(check({delegated:true,active:false}),{code:'ADJUSTMENT_APPROVER_FORBIDDEN'}));
test('legacy identity cannot approve even with grant',async()=>assert.rejects(check({delegated:true,hub:false}),{code:'ADJUSTMENT_APPROVER_FORBIDDEN'}));
test('foreign tenant cannot approve even with grant',async()=>assert.rejects(check({delegated:true,sameTenant:false}),{code:'ADJUSTMENT_APPROVER_FORBIDDEN'}));
