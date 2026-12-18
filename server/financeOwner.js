const safe=(s,n)=>typeof s==='string'&&s.trim()===s&&s.length>0&&s.length<=n&&!/[\x00-\x1f\x7f]/.test(s);
export async function assertLinkedFinanceOwner(tx,accountId,actor){
 // In Hub-linked workspaces only the owner maps to Admin; a legacy local
 // administrator or team manager is not a financial owner.
 const row=(await tx.query("SELECT u.role,u.hub_user_id,u.oauth_provider,a.status,a.hub_organization_id FROM users u JOIN accounts a ON a.id=u.account_id WHERE u.id=$1 AND u.account_id=$2 FOR SHARE OF u,a",[actor,accountId])).rows[0];
 if(!row||row.role!=='Admin'||row.oauth_provider!=='v79-hub'||!safe(row.hub_user_id,180)||!safe(row.hub_organization_id,180)||row.status!=='active')throw Object.assign(Error('Linked workspace finance owner required'),{status:403,statusCode:403,code:'FORBIDDEN'});
}

export async function assertAdjustmentApprover(tx,accountId,actor){
 const forbidden=()=>{throw Object.assign(Error('Linked finance owner or explicitly delegated adjustment approver required'),{status:403,statusCode:403,code:'ADJUSTMENT_APPROVER_FORBIDDEN'});};
 // Lock identity first, as delegation changes do, then use a fresh statement
 // snapshot for the permission check after a competing revocation commits.
 const identity=(await tx.query("SELECT u.role,u.hub_user_id,u.oauth_provider,a.status,a.hub_organization_id FROM users u JOIN accounts a ON a.id=u.account_id WHERE u.id=$1 AND u.account_id=$2 FOR SHARE OF u,a",[actor,accountId])).rows[0];
 if(!identity||identity.oauth_provider!=='v79-hub'||!safe(identity.hub_user_id,180)||!safe(identity.hub_organization_id,180)||identity.status!=='active')forbidden();
 if(identity.role==='Admin')return;
 const grant=(await tx.query("SELECT 1 FROM user_permissions p WHERE p.user_id=$1 AND p.account_id=$2 AND p.permission='finance.adjustment.approve' FOR SHARE",[actor,accountId])).rows[0];
 if(!grant)forbidden();
}
