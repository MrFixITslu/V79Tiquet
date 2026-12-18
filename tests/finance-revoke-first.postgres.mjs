import assert from 'node:assert/strict';
import pg from 'pg';
import {assertAdjustmentApprover} from '../server/financeOwner.js';
const url=process.env.DATABASE_URL;
if(!url?.includes('127.0.0.1:55439/financeqa'))throw Error('Disposable loopback financeqa required');
const setup=new pg.Client({connectionString:url}),approver=new pg.Client({connectionString:url}),revoker=new pg.Client({connectionString:url});
await Promise.all([setup.connect(),approver.connect(),revoker.connect()]);
const account='qa-revoke-first-20261218',user=account+'-user';
async function clean(){await setup.query('DELETE FROM user_permissions WHERE user_id=$1',[user]);await setup.query('DELETE FROM users WHERE id=$1',[user]);await setup.query('DELETE FROM accounts WHERE id=$1',[account]);}
try{
 await clean();
 await setup.query("INSERT INTO accounts(id,name,createdat,status,hub_organization_id) VALUES($1,'QA isolated',now()::text,'active',$2)",[account,account+'-hub']);
 await setup.query("INSERT INTO users(id,name,email,role,account_id,oauth_provider,hub_user_id) VALUES($1,'QA approver','qa@example.invalid','Staff',$2,'v79-hub',$3)",[user,account,user+'-hub']);
 await setup.query("INSERT INTO user_permissions(user_id,account_id,permission) VALUES($1,$2,'finance.adjustment.approve')",[user,account]);
 await revoker.query('BEGIN');
 await revoker.query('SELECT id FROM users WHERE id=$1 FOR UPDATE',[user]);
 await revoker.query('DELETE FROM user_permissions WHERE user_id=$1',[user]);
 await approver.query('BEGIN');
 const pending=assertAdjustmentApprover(approver,account,user).then(()=>({authorised:true}),e=>({authorised:false,code:e.code}));
 // Give the waiting SELECT time to reach the lock while revocation is uncommitted.
 await setup.query('SELECT pg_sleep(0.25)');
 const waiting=await setup.query("SELECT wait_event_type,wait_event FROM pg_stat_activity WHERE pid=$1",[approver.processID]);
 assert.equal(waiting.rows[0]?.wait_event_type,'Lock','Approval must be blocked by the revocation lock');
 await revoker.query('COMMIT');
 const result=await pending;
 console.log('REVOKE-FIRST RESULT',JSON.stringify(result));
 assert.equal(result.authorised,false,'Approval after revocation lock release must be denied');
 assert.equal(result.code,'ADJUSTMENT_APPROVER_FORBIDDEN');
 await approver.query('COMMIT');
 console.log('PASS real SQL: revoke-first blocks waiting approval');
}finally{
 await Promise.allSettled([approver.query('ROLLBACK'),revoker.query('ROLLBACK')]);
 await clean();
 await Promise.all([setup.end(),approver.end(),revoker.end()]);
}
