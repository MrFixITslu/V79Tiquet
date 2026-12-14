import {createHash} from 'node:crypto';
// A staff-entered reference is not proof of Marketing authority or consent.
const REF=/^cust-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export function manualMarketingReference(value){
 if(value===undefined||value===null||value==='')return null;
 if(typeof value!=='string'||!REF.test(value.trim()))throw Object.assign(Error('Enter the exact Marketing enquiry ID (cust-UUID).'),{statusCode:400});
 return value.trim().toLowerCase();
}
// Canonical JSON objects (array order preserved). Pin the complete request,
 // not mutable job fields or a caller-supplied hash.
export function manualHandoffFingerprint(body){
 const canonical=v=>Array.isArray(v)?v.map(canonical):v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(k=>[k,canonical(v[k])])):v;
 return createHash('sha256').update(JSON.stringify(canonical(body))).digest('hex');
}
export async function claimMarketingHandoff(tx,{accountId,reference,jobId,clientId,userId,now,fingerprint}){
 if(!reference)return {replay:false};
 if(!accountId||!jobId||!clientId||!userId||!now||! /^[a-f0-9]{64}$/.test(fingerprint||"")||manualMarketingReference(reference)!==reference)
  throw Object.assign(Error('A selected client and exact manual handoff are required.'),{statusCode:400});
 // Claim in the SAME transaction as job creation. No remote calls, no
 // customer merging, no new authority. Preserve claim if job is deleted.
 await tx.prepare('SELECT pg_advisory_xact_lock(hashtext(?))').get(JSON.stringify(['marketing-manual-v1',accountId,reference]));
 const prior=await tx.prepare('SELECT h.job_id,h.client_id,h.recorded_by,h.request_fingerprint,j.id AS existing_job_id FROM marketing_manual_handoffs h LEFT JOIN jobs j ON j.id=h.job_id AND j.account_id=h.account_id WHERE h.account_id=? AND h.enquiry_reference=?').get(accountId,reference);
 if(prior){
  if(prior.job_id===jobId&&prior.client_id===clientId&&prior.recorded_by===userId&&prior.request_fingerprint===fingerprint&&prior.existing_job_id===jobId)
   return {replay:true};
  throw Object.assign(Error('Marketing reference already claimed in this workspace. Reconcile the existing job reference '+prior.job_id+' before retrying.'),{statusCode:409});
 }
 await tx.prepare('INSERT INTO marketing_manual_handoffs (account_id,enquiry_reference,job_id,client_id,recorded_by,recorded_at,request_fingerprint) VALUES (?,?,?,?,?,?,?)').run(accountId,reference,jobId,clientId,userId,now,fingerprint);
 return {replay:false};
}
