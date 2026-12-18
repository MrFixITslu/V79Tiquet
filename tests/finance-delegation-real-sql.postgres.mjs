import assert from 'node:assert/strict';
import pg from 'pg';
import {assertAdjustmentApprover} from '../server/financeOwner.js';
const url=process.env.DATABASE_URL;
if(!url?.includes('127.0.0.1:55439/financeqa'))throw Error('Only disposable loopback financeqa allowed');
const admin=new pg.Client({connectionString:url}),approval=new pg.Client({connectionString:url}),revoke=new pg.Client({connectionString:url});
await Promise.all([admin.connect(),approval.connect(),revoke.connect()]);
const id='qa-delegation-concurrency-20261218',uid=id+'-user';
const clear=async()=>{await admin.query('DELETE FROM user_permissions WHERE user_id=$1',[uid]);await admin.query('DELETE FROM users WHERE id=$1',[uid]);await admin.query('DELETE FROM accounts WHERE id=$1',[id]);};
try{
 await clear();
 await admin.query("INSERT INTO accounts(id,name,createdat,status,hub_organization_id) VALUES($1,'Disposable QA',now()::text,'active',$2)",[id,id+'-org']);
 await admin.query("INSERT INTO users(id,name,email,role,account_id,oauth_provider,hub_user_id) VALUES($1,'QA delegate','qa-delegate@example.invalid','Staff',$2,'v79-hub',$3)",[uid,id,uid+'-hub']);
 await admin.query("INSERT INTO user_permissions(user_id,account_id,permission) VALUES($1,$2,'finance.adjustment.approve')",[uid,id]);
 await assertAdjustmentApprover(approval,id,uid);
 console.log('PASS real SQL: active delegated approver authorised');
 await admin.query('DELETE FROM user_permissions WHERE user_id=$1',[uid]);
 await assert.rejects(assertAdjustmentApprover(approval,id,uid),{code:'ADJUSTMENT_APPROVER_FORBIDDEN'});
 console.log('PASS real SQL: committed revocation denies approval');
 await admin.query("INSERT INTO user_permissions(user_id,account_id,permission) VALUES($1,$2,'finance.adjustment.approve')",[uid,id]);
 await approval.query('BEGIN');
 await approval.query('SELECT id FROM users WHERE id=$1 FOR SHARE',[uid]);
 const revokeStarted=revoke.query('BEGIN').then(()=>revoke.query('SELECT id FROM users WHERE id=$1 FOR UPDATE',[uid])).then(()=>revoke.query('DELETE FROM user_permissions WHERE user_id=$1',[uid])).then(()=>revoke.query('COMMIT'));
 await assertAdjustmentApprover(approval,id,uid);
 await approval.query('COMMIT');
 await revokeStarted;
 await assert.rejects(assertAdjustmentApprover(approval,id,uid),{code:'ADJUSTMENT_APPROVER_FORBIDDEN'});
 console.log('PASS real SQL: approval holding user lock finishes before revoke; subsequent approval denied');
}finally{
 await Promise.allSettled([approval.query('ROLLBACK'),revoke.query('ROLLBACK')]);
 await clear();
 await Promise.all([admin.end(),approval.end(),revoke.end()]);
}
