import {createHash} from 'node:crypto';
const cents=v=>Number.isFinite(Number(v))&&v!==null?Math.round(Number(v)*100):null;
export function commercialSnapshot(row){
 const finance=row.commercial_snapshot;
 if(!finance||!['XCD','USD'].includes(finance.currency)||cents(row.amount)!==finance.agreedValueMinor||!row.quoteApproved)return null;
 const paidMinor=cents(row.paid),agreedValueMinor=finance.agreedValueMinor;
 if(paidMinor===null||paidMinor<0||!Number.isSafeInteger(paidMinor)||row.status==='cancelled')return null;
 let stage;
 if(row.status==='paid'){
  if(!row.accepted_at||paidMinor<agreedValueMinor||(agreedValueMinor>0&&!row.invoiceSentAt))return null;
  stage='Paid';
 }else if(row.invoiceSentAt&&row.accepted_at)stage='Invoiced';
 else if(['review','invoiced','completed'].includes(row.status))stage='Awaiting Acceptance';
 else if(row.status==='in-progress')stage='In Progress';
 else if(['request','estimation'].includes(row.status))stage='Approved';
 else return null;
 const depositPolicy=row.depositPolicy||'review_pending';
 if(!['review_pending','twenty_percent','waived'].includes(depositPolicy)||(['Invoiced','Paid'].includes(stage)&&depositPolicy==='review_pending'))return null;
 return {organizationId:row.hub_organization_id,jobId:row.job_id,projectId:row.project_id,approvalId:row.event_id,
  stage,currency:finance.currency,agreedValueMinor,paidMinor,depositPolicy,
  depositMinor:depositPolicy==='review_pending'?null:depositPolicy==='waived'?0:Math.round(agreedValueMinor/5),
  acceptedAt:row.accepted_at||null,invoiceIssuedAt:row.invoiceSentAt||null};
}
export async function sweepCommercialStages({db,baseUrl,secret,fetchImpl=fetch}){
 if(!baseUrl||!/^https:\/\//.test(baseUrl)||!secret||secret.length<32)return {disabled:true};
 const rows=(await db.query("SELECT p.account_id,p.job_id,p.project_id,p.event_id,p.commercial_snapshot,a.hub_organization_id,j.status,j.quoteApproved,j.amount,j.depositPolicy,j.invoiceSentAt,d.accepted_at,(SELECT COALESCE(SUM(x.amount),0) FROM payments x WHERE x.account_id=j.account_id AND x.jobId=j.id AND x.status='recorded') AS paid FROM tiquet_planning_outbox p JOIN jobs j ON j.id=p.job_id AND j.account_id=p.account_id JOIN accounts a ON a.id=p.account_id LEFT JOIN job_delivery_acceptance d ON d.job_id=j.id AND d.account_id=j.account_id WHERE p.status='sent' AND p.project_id IS NOT NULL AND a.hub_organization_id IS NOT NULL")).rows;
 for(const row of rows){
  const payload=commercialSnapshot(row);if(!payload)continue;
  const fp=createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  await db.query("INSERT INTO job_commercial_snapshots(account_id,job_id,project_id,payload,fingerprint) VALUES($1,$2,$3,$4::jsonb,$5) ON CONFLICT(account_id,job_id) DO UPDATE SET revision=job_commercial_snapshots.revision+1,payload=EXCLUDED.payload,fingerprint=EXCLUDED.fingerprint,updated_at=NOW() WHERE job_commercial_snapshots.project_id=EXCLUDED.project_id AND job_commercial_snapshots.fingerprint<>EXCLUDED.fingerprint",[row.account_id,row.job_id,row.project_id,JSON.stringify(payload),fp]);
 }
 const pending=(await db.query("SELECT account_id,job_id,project_id,revision,payload FROM job_commercial_snapshots WHERE revision>delivered_revision ORDER BY updated_at LIMIT 12")).rows;
 let delivered=0;
 for(const row of pending){
  const revision=Number(row.revision);if(!Number.isSafeInteger(revision))continue;
  try{
   const r=await fetchImpl(new URL('/api/gateway/webhooks/tiquet/planning/commercial-stage',baseUrl),{method:'POST',redirect:'error',signal:AbortSignal.timeout(15000),headers:{'Content-Type':'application/json','X-Tiquet-Planning-Secret':secret},body:JSON.stringify({...row.payload,revision})});
   if(r.ok){const result=await r.json();
    if(result.projectId===row.project_id&&result.revision===revision){
     await db.query("UPDATE job_commercial_snapshots SET delivered_revision=$3 WHERE account_id=$1 AND job_id=$2 AND revision=$3",[row.account_id,row.job_id,revision]);delivered++;
    }
   }
  }catch{/* retry only immutable snapshot revision */}
 }
 return {delivered};
}
