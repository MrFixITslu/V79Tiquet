// A staff-entered reference is not proof of Marketing authority or consent.
const REF=/^cust-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export function manualMarketingReference(value){
 if(value===undefined||value===null||value==='')return null;
 if(typeof value!=='string'||!REF.test(value.trim()))throw Object.assign(Error('Enter the exact Marketing enquiry ID (cust-UUID).'),{statusCode:400});
 return value.trim().toLowerCase();
}
export async function claimMarketingHandoff(tx,{accountId,reference,jobId,clientId,userId,now}){
 if(!reference)return;
 if(!accountId||!jobId||!clientId||!userId||!now||manualMarketingReference(reference)!==reference)
  throw Object.assign(Error('A selected client and exact manual handoff are required.'),{statusCode:400});
 // Claim in the SAME transaction as job creation. No remote calls, no
 // customer merging, no new authority. Preserve claim if job is deleted.
 await tx.prepare('SELECT pg_advisory_xact_lock(hashtext(?))').get(JSON.stringify(['marketing-manual-v1',accountId,reference]));
 const prior=await tx.prepare('SELECT job_id FROM marketing_manual_handoffs WHERE account_id=? AND enquiry_reference=?').get(accountId,reference);
 if(prior)throw Object.assign(Error('Marketing reference already claimed in this workspace. Reconcile the existing job reference '+prior.job_id+' before retrying.'),{statusCode:409});
 await tx.prepare('INSERT INTO marketing_manual_handoffs (account_id,enquiry_reference,job_id,client_id,recorded_by,recorded_at) VALUES (?,?,?,?,?,?)').run(accountId,reference,jobId,clientId,userId,now);
}
