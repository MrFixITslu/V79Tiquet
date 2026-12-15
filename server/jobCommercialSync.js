import {settlementPosition} from './paymentReconciliation.js';
import {createHash} from 'node:crypto';
const cents=v=>Number.isFinite(Number(v))&&v!==null?Math.round(Number(v)*100):null;
export function commercialSnapshot(row){
 const finance=row.commercial_snapshot;
 if(!finance||!['XCD','USD'].includes(finance.currency)||cents(row.amount)!==finance.agreedValueMinor||!row.quoteApproved)return null;
 const agreedValueMinor=finance.agreedValueMinor;
 let settlement=null;
 if(row.gross_minor!==undefined){
  if(row.currency_conflict!==false)return null;
  try{settlement=settlementPosition({grossMinor:Number(row.gross_minor),refundMinor:Number(row.refund_minor),creditMinor:Number(row.credit_minor),adjustmentRevision:Number(row.adjustment_revision),agreedValueMinor});}catch{return null}
 }
 const paidMinor=settlement?settlement.paidMinor:cents(row.paid);
 if(paidMinor===null||paidMinor<0||!Number.isSafeInteger(paidMinor)||row.status==='cancelled')return null;
 let stage;
 if(row.status==='paid'){
  if(!row.accepted_at||(settlement?settlement.status!=='settled'&&settlement.adjustmentRevision===0&&settlement.status!=='overpayment':paidMinor<agreedValueMinor)||(agreedValueMinor>0&&!row.invoiceSentAt))return null;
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
  acceptedAt:row.accepted_at||null,invoiceIssuedAt:row.invoiceSentAt||null,...(settlement?{settlement}: {})};
}
const stageRank=['Approved','In Progress','Awaiting Acceptance','Invoiced','Paid'];
export function canSupersedeCommercialSnapshot(prior,next){
 if(!prior)return true;
 if(!next||!stageRank.includes(prior.stage)||!stageRank.includes(next.stage)||stageRank.indexOf(next.stage)<stageRank.indexOf(prior.stage))return false;
 if(['organizationId','jobId','projectId','approvalId','currency','agreedValueMinor'].some(k=>prior[k]!==next[k]))return false;
 if(!Number.isSafeInteger(prior.paidMinor)||!Number.isSafeInteger(next.paidMinor))return false;
 if(next.settlement){
  const a=prior.settlement||{grossMinor:prior.paidMinor,refundMinor:0,creditMinor:0,adjustmentRevision:0},b=next.settlement;
  if(b.grossMinor<a.grossMinor||b.refundMinor<a.refundMinor||b.creditMinor<a.creditMinor||b.adjustmentRevision<a.adjustmentRevision)return false;
  if((b.refundMinor!==a.refundMinor||b.creditMinor!==a.creditMinor)&&b.adjustmentRevision<=a.adjustmentRevision)return false;
 }else if(prior.settlement||next.paidMinor<prior.paidMinor)return false;
 if(prior.acceptedAt&&prior.acceptedAt!==next.acceptedAt)return false;
 if(prior.invoiceIssuedAt&&prior.invoiceIssuedAt!==next.invoiceIssuedAt)return false;
 if(prior.depositPolicy!=='review_pending'&&(prior.depositPolicy!==next.depositPolicy||prior.depositMinor!==next.depositMinor))return false;
 return true;
}
export async function sweepCommercialStages({db,baseUrl,secret,fetchImpl=fetch}){
 if(!baseUrl||!/^https:\/\//.test(baseUrl)||!secret||secret.length<32)return {disabled:true};
 // The database-scoped transaction lock serialises snapshot generation
 // across workers; never hold it during external HTTP delivery.
 const generated=await db.transaction(async tx=>{
  const locked=(await tx.query("SELECT pg_try_advisory_xact_lock(hashtext('v79-commercial-snapshot-sweep')) AS locked")).rows[0]?.locked;
  if(locked!==true)return {busy:true,held:0};
  let held=0;
 const rows=(await tx.query("SELECT p.account_id,p.job_id,p.project_id,p.event_id,p.commercial_snapshot,a.hub_organization_id,j.status,j.quoteApproved,j.amount,j.depositPolicy,j.invoiceSentAt,d.accepted_at,m.gross_minor,m.refund_minor,m.credit_minor,m.adjustment_revision,m.currency_conflict FROM tiquet_planning_outbox p JOIN jobs j ON j.id=p.job_id AND j.account_id=p.account_id JOIN accounts a ON a.id=p.account_id JOIN job_payment_positions_v2 m ON m.account_id=j.account_id AND m.job_id=j.id LEFT JOIN job_delivery_acceptance d ON d.job_id=j.id AND d.account_id=j.account_id WHERE p.status='sent' AND p.project_id IS NOT NULL AND p.hub_organization_id=a.hub_organization_id")).rows;
 for(const row of rows){
  const payload=commercialSnapshot(row);if(!payload){held++;continue;}
  const prior=(await tx.query("SELECT payload FROM job_commercial_snapshots WHERE account_id=$1 AND job_id=$2 FOR UPDATE",[row.account_id,row.job_id])).rows[0]?.payload;
  if(!canSupersedeCommercialSnapshot(prior,payload)){held++;continue;}
  const fp=createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  await tx.query("INSERT INTO job_commercial_snapshots(account_id,job_id,project_id,payload,fingerprint) VALUES($1,$2,$3,$4::jsonb,$5) ON CONFLICT(account_id,job_id) DO UPDATE SET revision=job_commercial_snapshots.revision+1,payload=EXCLUDED.payload,fingerprint=EXCLUDED.fingerprint,updated_at=NOW() WHERE job_commercial_snapshots.project_id=EXCLUDED.project_id AND job_commercial_snapshots.fingerprint<>EXCLUDED.fingerprint",[row.account_id,row.job_id,row.project_id,JSON.stringify(payload),fp]);
 }
  return {busy:false,held};
 })();
 if(generated.busy)return {busy:true,delivered:0};
 const pending=(await db.query("SELECT s.account_id,s.job_id,s.project_id,s.revision,s.payload FROM job_commercial_snapshots s JOIN tiquet_planning_outbox p ON p.account_id=s.account_id AND p.job_id=s.job_id AND p.project_id=s.project_id JOIN accounts a ON a.id=s.account_id JOIN job_payment_positions_v2 m ON m.account_id=s.account_id AND m.job_id=s.job_id WHERE m.currency_conflict=false AND s.revision>s.delivered_revision AND p.hub_organization_id=a.hub_organization_id AND s.payload->>'organizationId'=p.hub_organization_id ORDER BY s.updated_at LIMIT 12")).rows;
 let delivered=0;
 for(const row of pending){
  const revision=Number(row.revision);if(!Number.isSafeInteger(revision))continue;
  try{
   const r=await fetchImpl(new URL('/api/gateway/webhooks/tiquet/planning/commercial-stage',baseUrl),{method:'POST',redirect:'error',signal:AbortSignal.timeout(15000),headers:{'Content-Type':'application/json','X-Tiquet-Planning-Secret':secret},body:JSON.stringify({...row.payload,revision})});
   if(r.ok){const result=await r.json();
    if(result.projectId===row.project_id&&result.revision===revision){
     const ack=await db.query("UPDATE job_commercial_snapshots SET delivered_revision=$3 WHERE account_id=$1 AND job_id=$2 AND revision=$3 AND delivered_revision<$3",[row.account_id,row.job_id,revision]);if(ack.rowCount===1)delivered++;
    }
   }
  }catch{/* retry only immutable snapshot revision */}
 }
 return {delivered,held:generated.held};
}
