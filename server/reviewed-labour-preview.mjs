// Explicit founder-reviewed work duration, never elapsed ticket-stage time.
// This is a read-only cost draft. FFPRO remains the cost ledger.
import {createHash} from "node:crypto";
const fail=(status,publicMessage)=>{throw Object.assign(Error(publicMessage),{status,publicMessage});};
const id=v=>typeof v==="string"&&/^[A-Za-z0-9._:@-]{1,180}$/.test(v);
const uuid=v=>typeof v==="string"&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(v);
const day=v=>typeof v==="string"&&/^\d{4}-\d{2}-\d{2}$/.test(v)&&Number.isFinite(Date.parse(v))&&new Date(v).toISOString().slice(0,10)===v;
const staff=v=>v==="founder"||(typeof v==="string"&&v.startsWith("employee_")&&uuid(v.slice(9)));
const positiveMinor=v=>typeof v==="string"&&/^[1-9]\d{0,9}$/.test(v)||Number.isSafeInteger(v)&&v>0&&v<=9999999999;
export async function previewReviewedLabour(tx,{accountId,organizationId,input,now=new Date()}){
 const today=new Date(+now-4*3600000).toISOString().slice(0,10);
 if(!id(accountId)||!id(organizationId))fail(403,"Verified owner scope required.");
 if(!input||Object.keys(input).sort().join("|")!=="jobId|minutes|staffId|workDate|workReference"||!id(input.jobId)||!staff(input.staffId)||!day(input.workDate)||input.workDate>today||!Number.isInteger(input.minutes)||input.minutes<1||input.minutes>1440||!id(input.workReference))fail(400,"Enter a reviewed job, work date, actual minutes and unique work reference.");
 const links=(await tx.query("SELECT p.project_id,p.event_id,p.commercial_snapshot,j.status FROM tiquet_planning_outbox p JOIN jobs j ON j.id=p.job_id AND j.account_id=p.account_id WHERE p.account_id=$1 AND p.job_id=$2 AND p.hub_organization_id=$3 AND p.status='sent' AND j.quoteApproved=1 LIMIT 2",[accountId,input.jobId,organizationId])).rows;
 if(links.length!==1||!uuid(links[0].project_id)||!id(links[0].event_id)||links[0].status==="cancelled")fail(409,"Verified active project link required.");
 const link=links[0];
 if(link.commercial_snapshot?.currency!=="XCD")fail(409,"XCD project required; currency conversion needs verified evidence.");
 const rates=(await tx.query("SELECT rate_id,effective_from::text AS effective_from,rate_minor FROM internal_labour_rates WHERE account_id=$1 AND staff_id=$2 AND effective_from<=$3::date ORDER BY effective_from DESC LIMIT 2",[accountId,input.staffId,input.workDate])).rows;
 const rate=rates[0];
 if(!rate||!uuid(rate.rate_id)||!day(rate.effective_from)||rate.effective_from>input.workDate||!positiveMinor(rate.rate_minor)||(rates[1]&&rates[1].effective_from>=rate.effective_from))fail(409,"Exactly one valid historical rate is required.");
 // Round up to a cent, consistent with the commercial estimate engine.
 const amountMinor=Number((BigInt(rate.rate_minor)*BigInt(input.minutes)+59n)/60n);
 if(!Number.isSafeInteger(amountMinor)||amountMinor<=0)fail(409,"Labour cost outside supported range.");
 // Same source record retains the same reference even if the operator revises minutes.
 // Conflicting reuse must be rejected by the existing finance review ledger.
 const sourceId="tiquet-labour-"+createHash("sha256").update(JSON.stringify([organizationId,input.workReference])).digest("hex");
 return {status:"DRAFT_ONLY_NOT_RECORDED",organizationId,jobId:input.jobId,projectId:link.project_id,approvalId:link.event_id,staffId:input.staffId,workDate:input.workDate,minutes:input.minutes,workReference:input.workReference,rateId:rate.rate_id,rateEffectiveFrom:rate.effective_from,rateMinor:Number(rate.rate_minor),currency:"XCD",amountMinor,sourceId};
}
