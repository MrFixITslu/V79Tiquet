// Dedicated authenticated Hub-to-Tiquet pricing channel. No browser or broad platform access.
import {createHmac,createHash,timingSafeEqual} from "node:crypto";
import {createInternalLabourRates} from "./internal-labour-rates.mjs";
import {issueLabourReceipt} from "./actual-labour-receipt.mjs";
const path="/api/platform/private-pricing/rates";
const id=v=>typeof v==="string"&&/^[A-Za-z0-9._:@-]{1,180}$/.test(v);
const uuid=v=>typeof v==="string"&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(v);
export function createPrivatePricingHandler({db,secret,ownerOrganizationId,ownerHubUserId,labourReceiptSecret="",now=()=>Date.now()}){
 const ready=typeof secret==="string"&&secret.length>=32&&id(ownerOrganizationId)&&id(ownerHubUserId);
 const service=ready?createInternalLabourRates({db,ownerOrganizationId,ownerHubUserId,now:()=>new Date(now())}):null;
 return async(req,res)=>{
  res.setHeader("Cache-Control","no-store");
  if(!service)return res.status(503).json({error:"Private pricing connection unavailable."});
  const time=req.get("x-v79-timestamp"),signature=req.get("x-v79-signature");
  if(req.method!=="POST"||req.originalUrl!==path||req.get("x-v79-service-id")!=="v79-hub-pricing"||!Buffer.isBuffer(req.rawBody)||req.rawBody.length>16384||!/^\d{13}$/.test(time||"")||Math.abs(now()-Number(time))>30000||!(/^[a-f0-9]{64}$/.test(signature||"")))return res.status(401).json({error:"Invalid pricing service request."});
  const canonical=["POST",path,time,createHash("sha256").update(req.rawBody).digest("hex")].join("\n");
  const expected=createHmac("sha256",secret).update(canonical).digest();
  if(!timingSafeEqual(expected,Buffer.from(signature,"hex")))return res.status(401).json({error:"Invalid pricing service signature."});
  try{
   const b=JSON.parse(req.rawBody.toString("utf8"));
   if(!b||Object.keys(b).sort().join("|")!=="action|input|organizationId|ownerHubUserId|requestId"||b.organizationId!==ownerOrganizationId||b.ownerHubUserId!==ownerHubUserId||!uuid(b.requestId)||!["read","append","actual-labour-preview"].includes(b.action)||(b.action==="read"&&b.input!==null)||(b.action==="append"&&b.input?.requestId!==b.requestId))return res.status(403).json({error:"Pricing request scope invalid."});
   const rows=(await db.query("SELECT a.id AS account_id,u.id AS local_user_id FROM accounts a JOIN users u ON u.account_id=a.id WHERE a.hub_organization_id=$1 AND a.status='active' AND u.hub_user_id=$2 AND u.oauth_provider='v79-hub' AND u.role='Admin' LIMIT 2",[ownerOrganizationId,ownerHubUserId])).rows;
   if(rows.length!==1)return res.status(403).json({error:"Pricing owner mapping unavailable."});
   const actor={accountId:rows[0].account_id,localUserId:rows[0].local_user_id,organizationId:ownerOrganizationId,hubUserId:ownerHubUserId};
   const result=b.action==="read"?await service.read(actor):b.action==="actual-labour-preview"?await service.previewActualLabour(actor,b.input):await service.append(actor,b.input);
   if(b.action==="actual-labour-preview"){const receipt=issueLabourReceipt(result,ownerHubUserId,labourReceiptSecret,now());if(receipt)result.reviewReceipt=receipt;}
   return res.json({requestId:b.requestId,organizationId:ownerOrganizationId,ownerHubUserId,result});
  }catch(e){return res.status([400,403,404,409].includes(e.status)?e.status:503).json({error:e.publicMessage||"Private pricing unavailable."});}
 };
}
