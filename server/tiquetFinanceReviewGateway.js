import crypto from 'node:crypto';

export const TIQUET_FINANCE_REVIEW_PATH='/api/gateway/webhooks/tiquet/finance-review';
const safe=(v,n=500)=>typeof v==='string'&&v.trim()===v&&v.length>0&&v.length<=n&&!/[\x00-\x1f\x7f]/.test(v);
const ORG=/^[A-Za-z0-9._:-]{8,180}$/;
const EVENT=/^[A-Za-z0-9._:-]{12,180}$/;
const digest=value=>crypto.createHash('sha256').update(value).digest('hex');
function derivedKey(secret){
 if(typeof secret!=='string'||secret.length<32)throw new Error('Finance review gateway secret unavailable');
 return crypto.createHmac('sha256',secret).update('v79:tiquet-finance-review:v1').digest();
}
export function signTiquetFinanceReview(secret,{timestamp,eventId,body}){
 const canonical=['POST',TIQUET_FINANCE_REVIEW_PATH,String(timestamp),eventId,digest(body)].join('\n');
 return crypto.createHmac('sha256',derivedKey(secret)).update(canonical).digest('hex');
}
export function verifyTiquetFinanceReview(secret,{timestamp,eventId,body,signature,now=Date.now()}){
 if(!/^\d{13}$/.test(String(timestamp))||!Number.isSafeInteger(Number(timestamp))||
    Math.abs(now-Number(timestamp))>5*60*1000||!EVENT.test(String(eventId))||
    !/^[a-f0-9]{64}$/.test(String(signature))||typeof body!=='string')return false;
 let expected;
 try{expected=signTiquetFinanceReview(secret,{timestamp,eventId,body});}catch{return false;}
 const a=Buffer.from(expected,'hex'),b=Buffer.from(signature,'hex');
 return a.length===b.length&&crypto.timingSafeEqual(a,b);
}

// Called inside the caller's PostgreSQL transaction. Locking the job here
// serialises revisions even when invoked from more than one business path.
export async function queueTiquetFinanceReviewEvent(tx,{accountId,jobId,status,reason,actor,now=new Date().toISOString()}){
 if(!['review_required','resolved'].includes(status)||!safe(reason)||!safe(actor,180))
  throw Object.assign(Error('Invalid finance review event'),{statusCode:422,code:'INVALID_FINANCE_REVIEW_EVENT'});
 const job=(await tx.query(
  'SELECT COALESCE(financereviewstatus,\'clear\') AS "financeReviewStatus" FROM jobs WHERE id=$1 AND account_id=$2 FOR UPDATE',
  [jobId,accountId])).rows[0];
 if(!job)throw Object.assign(Error('Ticket unavailable'),{statusCode:404,code:'JOB_NOT_FOUND'});
 if(job.financeReviewStatus===status)return {duplicate:true,status};
 const row=(await tx.query(
  'SELECT a.hub_organization_id AS "organizationId",p.project_id AS "projectId",p.status AS "planningStatus" '+
  'FROM accounts a JOIN tiquet_planning_outbox p ON p.account_id=a.id '+
  'WHERE a.id=$1 AND p.job_id=$2',[accountId,jobId])).rows[0];
 if(!ORG.test(row?.organizationId||'')||!['sent','sending','retry'].includes(row?.planningStatus))
  throw Object.assign(Error('Linked FFPRO planning handoff unavailable or uncertain'),{statusCode:409,code:'FFPRO_PROJECT_NOT_LINKED'});
 const updated=(await tx.query(
  'UPDATE jobs SET financereviewrevision=COALESCE(financereviewrevision,0)+1,financereviewstatus=$3 '+
  'WHERE id=$1 AND account_id=$2 RETURNING financereviewrevision AS "revision"',
  [jobId,accountId,status])).rows[0];
 if(!updated)throw Object.assign(Error('Ticket unavailable'),{statusCode:404,code:'JOB_NOT_FOUND'});
 const eventId='tiquet-finance-'+crypto.randomUUID();
 await tx.query(
  'INSERT INTO tiquet_finance_review_outbox(account_id,job_id,organization_id,project_id,event_id,revision,review_status,delivery_status,reason,actor,occurred_at) '+
  "VALUES($1,$2,$3,$4,$5,$6,$7,'pending',$8,$9,$10)",
  [accountId,jobId,row.organizationId,row.projectId,eventId,updated.revision,status,reason,actor,now]);
 return {eventId,revision:Number(updated.revision),duplicate:false};
}

export async function deliverTiquetFinanceReview({db,baseUrl,secret,fetchImpl=fetch,row}){
 if(!baseUrl||!/^https:\/\//.test(baseUrl)||!secret||secret.length<32)return {kind:'disabled'};
 const linked=(await db.query(
  "SELECT project_id FROM tiquet_planning_outbox WHERE account_id=$1 AND job_id=$2 AND status='sent' AND project_id IS NOT NULL",
  [row.accountId,row.jobId])).rows[0];
 // A queued project ID is not evidence of a completed FFPRO handoff.
 // Never send finance events until the current planning record confirms delivery.
 const projectId=linked?.project_id;
 if(!projectId)return {kind:'retry',reason:'FFPRO project handoff not yet confirmed'};
 const payload={eventId:row.eventId,revision:Number(row.revision),organizationId:row.organizationId,
  jobId:row.jobId,projectId,status:row.reviewStatus,reason:row.reason,
  occurredAt:new Date(row.occurredAt).toISOString(),source:'tiquet'};
 const body=JSON.stringify(payload),timestamp=String(Date.now());
 const signature=signTiquetFinanceReview(secret,{timestamp,eventId:row.eventId,body});
 const response=await fetchImpl(baseUrl.replace(/\/$/,'')+TIQUET_FINANCE_REVIEW_PATH,{method:'POST',redirect:'error',
  headers:{'Content-Type':'application/json','X-Tiquet-Finance-Timestamp':timestamp,
   'X-Tiquet-Finance-Event':row.eventId,'X-Tiquet-Finance-Signature':signature},
  body,signal:AbortSignal.timeout(8500)});
 if(response.ok){
  let ack;try{ack=await response.json();}catch{return {kind:'retry',reason:'FFPRO acknowledgement was not valid JSON'};}
  if(ack?.ok!==true||ack?.eventId!==row.eventId||Number(ack?.revision)!==Number(row.revision))
   return {kind:'retry',reason:'FFPRO acknowledgement identity mismatch'};
  return {kind:'sent'};
 }
 if([400,401,403,409,422].includes(response.status))return {kind:'permanent',reason:'FFPRO rejected finance review event ('+response.status+')'};
 return {kind:'retry',reason:'FFPRO finance review endpoint unavailable ('+response.status+')'};
}

export async function sweepTiquetFinanceReview({db,baseUrl,secret,fetchImpl=fetch,limit=20}){
 if(!baseUrl||!secret||secret.length<32)return {disabled:true,processed:0};
 const rows=(await db.query(
  'SELECT e.account_id AS "accountId",e.job_id AS "jobId",e.organization_id AS "organizationId",e.project_id AS "projectId",'+
  'e.event_id AS "eventId",e.revision,e.review_status AS "reviewStatus",e.reason,e.occurred_at AS "occurredAt" '+
  'FROM tiquet_finance_review_outbox e WHERE ((e.delivery_status IN (\'pending\',\'retry\') AND (e.next_attempt_at IS NULL OR e.next_attempt_at<=NOW())) '+
  'OR (e.delivery_status=\'sending\' AND e.lease_until<NOW())) AND NOT EXISTS ('+
  'SELECT 1 FROM tiquet_finance_review_outbox p WHERE p.account_id=e.account_id AND p.job_id=e.job_id '+
  "AND p.revision<e.revision AND p.delivery_status<>'sent') ORDER BY e.occurred_at,e.revision LIMIT $1",[limit])).rows;
 let processed=0;
 for(const row of rows){
  const claim=(await db.query(
   "UPDATE tiquet_finance_review_outbox SET delivery_status='sending',attempts=attempts+1,lease_until=NOW()+INTERVAL '45 seconds' "+
   "WHERE event_id=$1 AND ((delivery_status IN ('pending','retry') AND (next_attempt_at IS NULL OR next_attempt_at<=NOW())) OR (delivery_status='sending' AND lease_until<NOW())) RETURNING attempts",
   [row.eventId])).rows[0];
  if(!claim)continue;
  processed++;let result;
  try{result=await deliverTiquetFinanceReview({db,baseUrl,secret,fetchImpl,row});}
  catch{result={kind:'retry',reason:'Finance review gateway unavailable'};}
  const status=result.kind==='sent'?'sent':result.kind==='permanent'?'permanent':'retry';
  await db.query("UPDATE tiquet_finance_review_outbox SET delivery_status=$2,lease_until=NULL,last_error=$3,next_attempt_at=CASE WHEN $2='retry' THEN NOW()+INTERVAL '5 minutes' ELSE NULL END,delivered_at=CASE WHEN $2='sent' THEN NOW() ELSE delivered_at END WHERE event_id=$1 AND delivery_status='sending' AND attempts=$4",
   [row.eventId,status,result.reason||null,claim.attempts]);
 }
 return {disabled:false,processed};
}
