import assert from 'node:assert/strict';
import pg from 'pg';
import {setFinanceAdjustmentApprover} from '../server/financeApprovalDelegation.js';
const url=process.env.DATABASE_URL;
if(!url?.includes('127.0.0.1:55439/financeqa'))throw Error('Disposable QA loopback database required');
const pool=new pg.Pool({connectionString:url,max:3});
const account='qa-delegation-audit-20261218',owner=account+'-owner',delegate=account+'-delegate';
const q=(sql,args)=>pool.query(sql,args);
const db={transaction(fn){return async()=>{const c=await pool.connect();try{await c.query('BEGIN');const result=await fn({query:(sql,args)=>c.query(sql,args)});await c.query('COMMIT');return result;}catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}};}};
async function cleanup(){
 await q('DELETE FROM finance_permission_audit WHERE account_id=$1',[account]);
 await q('DELETE FROM user_permissions WHERE account_id=$1',[account]);
 await q('DELETE FROM users WHERE account_id=$1',[account]);
 await q('DELETE FROM accounts WHERE id=$1',[account]);
}
const count=async(table)=>Number((await q('SELECT count(*) AS n FROM '+table+' WHERE account_id=$1',[account])).rows[0].n);
try{
 await cleanup();
 await q("INSERT INTO accounts(id,name,createdat,status,hub_organization_id) VALUES($1,'Synthetic finance audit',now()::text,'active',$2)",[account,account+'-org']);
 await q("INSERT INTO users(id,name,email,role,account_id,oauth_provider,hub_user_id) VALUES($1,'Owner','owner-qa@example.invalid','Admin',$3,'v79-hub',$2),($4,'Delegate','delegate-qa@example.invalid','Staff',$3,'v79-hub',$5)",[owner,owner+'-hub',account,delegate,delegate+'-hub']);
 const args={accountId:account,actor:owner,targetUserId:delegate};
 await setFinanceAdjustmentApprover(db,{...args,enabled:true});
 assert.equal(await count('user_permissions'),1);assert.equal(await count('finance_permission_audit'),1);
 await setFinanceAdjustmentApprover(db,{...args,enabled:false});
 assert.equal(await count('user_permissions'),0);assert.equal(await count('finance_permission_audit'),2);
 console.log('PASS real PostgreSQL grant/revoke with persisted audit');
 // Force an audit insert failure by using an invalid timestamp value, with
 // a disposable QA-only CHECK constraint inside the same outer transaction?
 // Instead trigger a duplicate audit id by replacing UUID generation is not safe;
 // use a transaction-scoped temporary trigger that rejects audit insert for this account.
 const c=await pool.connect();
 try{
  await c.query('BEGIN');
  await c.query("CREATE TEMP TABLE qa_reject_audit (reject boolean) ON COMMIT DROP");
  await c.query('ROLLBACK');
 }finally{c.release();}
 // Test rollback using an invalid timestamp value if the audit table has no constraint:
 // direct application function is validated with a temporary transaction wrapper that
 // throws on audit insertion, exercising actual PostgreSQL rollback.
 const failing={transaction(fn){return async()=>{const c=await pool.connect();try{await c.query('BEGIN');await fn({query:(sql,args)=>sql.startsWith('INSERT INTO finance_permission_audit')?Promise.reject(Error('synthetic audit write failure')):c.query(sql,args)});await c.query('COMMIT');}catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}};}};
 await assert.rejects(setFinanceAdjustmentApprover(failing,{...args,enabled:true}),/synthetic audit write failure/);
 assert.equal(await count('user_permissions'),0);assert.equal(await count('finance_permission_audit'),2);
 console.log('PASS PostgreSQL rollback when audit insert fails');
}finally{await cleanup();await pool.end();}
