// Tiquet authoritative internal delivery rates. No payroll writes.
import {randomUUID} from "node:crypto";
import {previewReviewedLabour} from "./reviewed-labour-preview.mjs";
const fail=(status,publicMessage)=>{throw Object.assign(Error(publicMessage),{status,publicMessage});};
const id=v=>typeof v==="string"&&/^[A-Za-z0-9._:@-]{1,180}$/.test(v);
const uuid=v=>typeof v==="string"&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
const day=v=>typeof v==="string"&&/^\d{4}-\d{2}-\d{2}$/.test(v)&&Number.isFinite(Date.parse(v))&&new Date(v).toISOString().slice(0,10)===v;
const dateString=v=>typeof v==="string"?v.slice(0,10):v.toISOString().slice(0,10);
const cents=v=>{if(typeof v!=="string"||!/^(?:0|[1-9][0-9]{0,7})(?:\.[0-9]{1,2})?$/.test(v))fail(400,"Enter an exact XCD hourly rate.");const [a,b=""]=v.split(".");const n=BigInt(a)*100n+BigInt(b.padEnd(2,"0"));if(n===0n)fail(400,"Rate must be positive.");return Number(n);};
const money=v=>{const n=BigInt(v);return String(n/100n)+"."+String(n%100n).padStart(2,"0");};
const staffKey=v=>v==="founder"||(typeof v==="string"&&v.startsWith("employee_")&&uuid(v.slice(9)));
export function createInternalLabourRates({db,ownerOrganizationId,ownerHubUserId,now=()=>new Date()}){
 if(!db||!id(ownerOrganizationId)||!id(ownerHubUserId))throw Error("Explicit pricing owner identity required.");
 async function scope(tx,actor,write){
  if(actor?.organizationId!==ownerOrganizationId||actor?.hubUserId!==ownerHubUserId||!id(actor.accountId))fail(403,"Pricing owner identity required.");
  // Resolve the live mapping, not a browser-supplied account, role or username.
  const rows=(await tx.query("SELECT a.id,u.id AS local_user_id FROM accounts a JOIN users u ON u.account_id=a.id WHERE a.id=$1 AND a.hub_organization_id=$2 AND a.status='active' AND u.hub_user_id=$3 AND u.oauth_provider='v79-hub' AND u.role='Admin' "+(write?"FOR UPDATE OF a FOR SHARE OF u":"FOR SHARE OF a,u"),[actor.accountId,ownerOrganizationId,ownerHubUserId])).rows;
  if(rows.length!==1||rows[0].local_user_id!==actor.localUserId)fail(403,"Pricing owner mapping unavailable.");
  return rows[0].id;
 }
 async function roster(tx,accountId){
  const rows=(await tx.query("SELECT id,name FROM employees WHERE account_id=$1 AND status='active' ORDER BY id LIMIT 101",[accountId])).rows;
  if(rows.length>100||rows.some(r=>!uuid(r.id)||typeof r.name!=="string"||!r.name.trim()||r.name.length>180))fail(409,"Staff roster exceeds supported bounds or contains invalid entries.");
  return [{staffId:"founder",name:"Founder"},...rows.map(r=>({staffId:"employee_"+r.id,name:r.name}))];
 }
 async function history(tx,accountId){
  const rows=(await tx.query("SELECT staff_id,rate_id,effective_from::text AS effective_from,rate_minor,staff_name_snapshot FROM internal_labour_rates WHERE account_id=$1 ORDER BY staff_id,effective_from LIMIT 1001",[accountId])).rows;
  if(rows.length>1000)fail(409,"Rate history exceeds supported bounds.");
  return rows.map((r,i)=>({staffId:r.staff_id,rateId:r.rate_id,effectiveFrom:dateString(r.effective_from),effectiveTo:rows[i+1]?.staff_id===r.staff_id?dateString(rows[i+1].effective_from):null,currency:"XCD",hourlyRateXcd:money(r.rate_minor),staffName:r.staff_name_snapshot}));
 }
 return {
  previewActualLabour(actor,input){return db.transaction(async tx=>{const accountId=await scope(tx,actor,false);return previewReviewedLabour(tx,{accountId,organizationId:ownerOrganizationId,input,now:now()});})();},
  read(actor){return db.transaction(async tx=>{const accountId=await scope(tx,actor,false);return {organizationId:ownerOrganizationId,ownerHubUserId,staff:await roster(tx,accountId),rates:await history(tx,accountId)};})();},
  append(actor,input){return db.transaction(async tx=>{
   const accountId=await scope(tx,actor,true);
   if(!input||Object.keys(input).sort().join("|")!=="effectiveFrom|hourlyRateXcd|requestId|staffId"||!staffKey(input.staffId)||!uuid(input.requestId)||!day(input.effectiveFrom))fail(400,"Invalid internal rate revision.");
   const minor=cents(input.hourlyRateXcd);
   const prior=(await tx.query("SELECT staff_id,rate_id,effective_from::text AS effective_from,rate_minor FROM internal_labour_rates WHERE account_id=$1 AND request_id=$2",[accountId,input.requestId])).rows[0];
   if(prior){if(prior.staff_id!==input.staffId||dateString(prior.effective_from)!==input.effectiveFrom||Number(prior.rate_minor)!==minor)fail(409,"Request identifier already used.");return {rateId:prior.rate_id,duplicate:true};}
   const today=new Date(+now()-4*3600000).toISOString().slice(0,10);
   if(input.effectiveFrom<today)fail(409,"Backdated rate changes require separate reconciliation.");
   const staff=(await roster(tx,accountId)).find(s=>s.staffId===input.staffId);
   if(!staff)fail(404,"Active staff member unavailable.");
   const latest=(await tx.query("SELECT effective_from::text AS effective_from FROM internal_labour_rates WHERE account_id=$1 AND staff_id=$2 ORDER BY effective_from DESC LIMIT 1",[accountId,input.staffId])).rows[0];
   if(latest&&input.effectiveFrom<=dateString(latest.effective_from))fail(409,"New rate must follow the latest effective date.");
   const count=(await tx.query("SELECT COUNT(*)::int AS count FROM internal_labour_rates WHERE account_id=$1",[accountId])).rows[0]?.count;
   if(!Number.isSafeInteger(count)||count>=1000)fail(409,"Rate history capacity reached.");
   const rateId=randomUUID();
   await tx.query("INSERT INTO internal_labour_rates(account_id,staff_id,rate_id,effective_from,rate_minor,staff_name_snapshot,actor_hub_user_id,request_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8)",[accountId,input.staffId,rateId,input.effectiveFrom,minor,staff.name,ownerHubUserId,input.requestId]);
   return {rateId,duplicate:false};
  })();}
 };
}
