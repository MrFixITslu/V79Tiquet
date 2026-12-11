const safe=(s,n)=>typeof s==='string'&&s.trim()===s&&s.length>0&&s.length<=n&&!/[\x00-\x1f\x7f]/.test(s);
export async function assertLinkedFinanceOwner(tx,accountId,actor){
 // In Hub-linked workspaces only the owner maps to Admin; a legacy local
 // administrator or team manager is not a financial owner.
 const row=(await tx.query("SELECT u.role,u.hub_user_id,u.oauth_provider,a.status,a.hub_organization_id FROM users u JOIN accounts a ON a.id=u.account_id WHERE u.id=$1 AND u.account_id=$2 FOR SHARE OF u,a",[actor,accountId])).rows[0];
 if(!row||row.role!=='Admin'||row.oauth_provider!=='v79-hub'||!safe(row.hub_user_id,180)||!safe(row.hub_organization_id,180)||row.status!=='active')throw Object.assign(Error('Linked workspace finance owner required'),{status:403,statusCode:403,code:'FORBIDDEN'});
}
