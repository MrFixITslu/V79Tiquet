// Staging-only delegation service. The HTTP route requires authentication and
// live Admin authorisation; this service independently enforces Hub-linked
// finance ownership. No grants are automatic.
// The caller must supply actor and account exclusively from the session.
import {assertLinkedFinanceOwner} from './financeOwner.js';
import {randomUUID} from 'node:crypto';

const permission='finance.adjustment.approve';
const fail=()=>{throw Object.assign(Error('Finance approval delegation unavailable'),{code:'FINANCE_DELEGATION_FORBIDDEN',statusCode:403});};
export async function setFinanceAdjustmentApprover(db,{accountId,actor,targetUserId,enabled,now=new Date().toISOString()}){
 if(typeof accountId!=='string'||!accountId||typeof actor!=='string'||!actor||typeof targetUserId!=='string'||!targetUserId||typeof enabled!=='boolean')fail();
 if(actor===targetUserId)fail();
 return db.transaction(async tx=>{
  await assertLinkedFinanceOwner(tx,accountId,actor);
  const result=await tx.query("SELECT u.id FROM users u JOIN accounts a ON a.id=u.account_id WHERE u.id=$1 AND u.account_id=$2 AND u.oauth_provider='v79-hub' AND u.hub_user_id IS NOT NULL AND length(u.hub_user_id) BETWEEN 1 AND 180 AND u.hub_user_id=trim(u.hub_user_id) AND a.hub_organization_id IS NOT NULL AND length(a.hub_organization_id) BETWEEN 1 AND 180 AND a.hub_organization_id=trim(a.hub_organization_id) AND a.status='active' FOR UPDATE OF u",[targetUserId,accountId]);
  if(!result.rows[0])fail();
  await tx.query("DELETE FROM user_permissions WHERE user_id=$1 AND account_id=$2 AND permission=$3",[targetUserId,accountId,permission]);
  if(enabled)await tx.query("INSERT INTO user_permissions(user_id,account_id,permission) VALUES($1,$2,$3)",[targetUserId,accountId,permission]);
  await tx.query('INSERT INTO finance_permission_audit(id,account_id,actor_user_id,target_user_id,permission,action,created_at) VALUES($1,$2,$3,$4,$5,$6,$7)',[randomUUID(),accountId,actor,targetUserId,permission,enabled?'grant':'revoke',now]);
  return {targetUserId,permission,enabled};
 })();
}
