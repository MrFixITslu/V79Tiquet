import test from 'node:test';
import assert from 'node:assert/strict';
import {assertAdjustmentApprover} from '../server/financeOwner.js';

function fixture({identity=true,role='Staff',grant=true}={}){
 let calls=0;
 const tx={query:async(sql,params)=>{
  calls++;
  assert.deepEqual(params,['actor1','tenantA']);
  if(calls===1){assert.match(sql,/FOR SHARE OF u,a/);assert.match(sql,/u.account_id=\$2/);return {rows:identity?[{role,oauth_provider:'v79-hub',hub_user_id:'hub-user1',hub_organization_id:'org1',status:'active'}]:[]};}
  assert.match(sql,/FROM user_permissions p/);assert.match(sql,/FOR SHARE/);return {rows:grant?[{'?column?':1}]:[]};
 }};
 return {tx,get calls(){return calls;}};
}
test('delegated Hub approver needs explicit grant',async()=>{const f=fixture();await assert.doesNotReject(assertAdjustmentApprover(f.tx,'tenantA','actor1'));assert.equal(f.calls,2);});
test('missing grant denied after identity lock',async()=>{const f=fixture({grant:false});await assert.rejects(assertAdjustmentApprover(f.tx,'tenantA','actor1'),{code:'ADJUSTMENT_APPROVER_FORBIDDEN'});assert.equal(f.calls,2);});
test('missing or cross-tenant identity denied before grant query',async()=>{const f=fixture({identity:false});await assert.rejects(assertAdjustmentApprover(f.tx,'tenantA','actor1'),{code:'ADJUSTMENT_APPROVER_FORBIDDEN'});assert.equal(f.calls,1);});
test('Hub owner retains approval without delegated grant',async()=>{const f=fixture({role:'Admin',grant:false});await assert.doesNotReject(assertAdjustmentApprover(f.tx,'tenantA','actor1'));assert.equal(f.calls,1);});
