import test from 'node:test';
import assert from 'node:assert/strict';
import {setFinanceAdjustmentApprover} from '../server/financeApprovalDelegation.js';
function setup({owner=true,target=true}={}){
 const writes=[];
 const tx={query:async(sql,args)=>{
  if(sql.includes('FROM users u JOIN accounts a')&&sql.includes('FOR SHARE'))return {rows:owner?[{role:'Admin',hub_user_id:'hub-owner',oauth_provider:'v79-hub',status:'active',hub_organization_id:'orgA'}]:[]};
  if(sql.includes('FOR UPDATE OF u'))return {rows:target?[{id:'delegate'}]:[]};
  writes.push({sql,args});return {rows:[]};
 }};
 return {db:{transaction:fn=>()=>fn(tx)},writes};
}
const req={accountId:'tenantA',actor:'owner',targetUserId:'delegate'};
test('owner grant is tenant-scoped and audited',async()=>{
 const f=setup();await setFinanceAdjustmentApprover(f.db,{...req,enabled:true});
 assert.equal(f.writes.filter(x=>x.sql.includes('INSERT INTO user_permissions')).length,1);
 assert.equal(f.writes.filter(x=>x.sql.includes('finance_permission_audit')).length,1);
 assert.equal(f.writes.find(x=>x.sql.includes('finance_permission_audit')).args[5],'grant');
});
test('owner revoke deletes grant and writes audit',async()=>{
 const f=setup();await setFinanceAdjustmentApprover(f.db,{...req,enabled:false});
 assert.equal(f.writes.filter(x=>x.sql.includes('INSERT INTO user_permissions')).length,0);
 assert.equal(f.writes.find(x=>x.sql.includes('finance_permission_audit')).args[5],'revoke');
});
test('non-owner cannot grant or revoke',async()=>{
 const f=setup({owner:false});await assert.rejects(setFinanceAdjustmentApprover(f.db,{...req,enabled:true}),{code:'FORBIDDEN'});
 assert.equal(f.writes.length,0);
});
test('foreign or unlinked target cannot receive grant',async()=>{
 const f=setup({target:false});await assert.rejects(setFinanceAdjustmentApprover(f.db,{...req,enabled:true}),{code:'FINANCE_DELEGATION_FORBIDDEN'});
 assert.equal(f.writes.length,0);
});
test('owner cannot delegate to own identity',async()=>{
 const f=setup();await assert.rejects(setFinanceAdjustmentApprover(f.db,{...req,targetUserId:'owner',enabled:true}),{code:'FINANCE_DELEGATION_FORBIDDEN'});
 assert.equal(f.writes.length,0);
});
