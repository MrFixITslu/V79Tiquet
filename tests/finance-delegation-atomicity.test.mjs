import test from 'node:test';
import assert from 'node:assert/strict';
import {setFinanceAdjustmentApprover} from '../server/financeApprovalDelegation.js';

function fixture({failAudit=false}={}){
 const persisted=[];let committed=0,rolledBack=0;
 const db={transaction:work=>async()=>{
  const pending=[];
  const tx={query:async(sql,args)=>{
   if(sql.includes('FOR SHARE OF u,a'))return {rows:[{role:'Admin',oauth_provider:'v79-hub',hub_user_id:'owner-hub',hub_organization_id:'org',status:'active'}]};
   if(sql.includes('FOR UPDATE OF u'))return {rows:[{id:'delegate'}]};
   if(failAudit&&sql.includes('INSERT INTO finance_permission_audit'))throw Error('audit unavailable');
   pending.push({sql,args});return {rows:[]};
  }};
  try{const result=await work(tx);persisted.push(...pending);committed++;return result;}
  catch(e){rolledBack++;throw e;}
 }};
 return {db,persisted,stats:()=>({committed,rolledBack})};
}
const base={accountId:'tenantA',actor:'owner',targetUserId:'delegate'};
test('audit failure rolls back grant and permission deletion',async()=>{
 const f=fixture({failAudit:true});
 await assert.rejects(setFinanceAdjustmentApprover(f.db,{...base,enabled:true}),/audit unavailable/);
 assert.deepEqual(f.persisted,[]);assert.deepEqual(f.stats(),{committed:0,rolledBack:1});
});
test('audit failure rolls back revocation',async()=>{
 const f=fixture({failAudit:true});
 await assert.rejects(setFinanceAdjustmentApprover(f.db,{...base,enabled:false}),/audit unavailable/);
 assert.deepEqual(f.persisted,[]);assert.deepEqual(f.stats(),{committed:0,rolledBack:1});
});
test('delegation locks target identity before modifying permissions',async()=>{
 const seen=[];const f=fixture();
 const txDb={transaction:work=>()=>work({query:async(sql,args)=>{
  seen.push(sql);
  if(sql.includes('FOR SHARE OF u,a'))return {rows:[{role:'Admin',oauth_provider:'v79-hub',hub_user_id:'x',hub_organization_id:'org',status:'active'}]};
  if(sql.includes('FOR UPDATE OF u'))return {rows:[{id:'delegate'}]};
  return {rows:[]};
 }})};
 await setFinanceAdjustmentApprover(txDb,{...base,enabled:false});
 assert.ok(seen.findIndex(x=>x.includes('FOR UPDATE OF u'))<seen.findIndex(x=>x.startsWith('DELETE FROM user_permissions')));
 assert.ok(seen.findIndex(x=>x.startsWith('DELETE FROM user_permissions'))<seen.findIndex(x=>x.includes('INSERT INTO finance_permission_audit')));
});
