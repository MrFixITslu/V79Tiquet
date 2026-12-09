// Versioned, purpose-bound, short-lived receipt for explicit FFPRO finance review.
// Dedicated key only. Never reuse a login, launch or broad gateway secret.
import {createHmac,createHash,timingSafeEqual} from "node:crypto";
const domain="v79-reviewed-actual-labour-v1";
const keys=["organizationId","ownerHubUserId","jobId","projectId","approvalId","staffId","workDate","minutes","workReference","rateId","rateEffectiveFrom","rateMinor","currency","amountMinor","sourceId","issuedAt","expiresAt"];
const id=v=>typeof v==="string"&&/^[A-Za-z0-9._:@-]{1,180}$/.test(v);
const uuid=v=>typeof v==="string"&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(v);
const day=v=>typeof v==="string"&&/^\d{4}-\d{2}-\d{2}$/.test(v)&&Number.isFinite(Date.parse(v))&&new Date(v).toISOString().slice(0,10)===v;
const positive=v=>Number.isSafeInteger(v)&&v>0;
const invalid=()=>{throw Error("Invalid or expired linked labour receipt.");};
function check(p){
 if(!p||Object.keys(p).sort().join("|")!==keys.slice().sort().join("|")||![p.organizationId,p.ownerHubUserId,p.jobId,p.approvalId,p.workReference].every(id)||!uuid(p.projectId)||!uuid(p.rateId)||!(p.staffId==="founder"||(typeof p.staffId==="string"&&p.staffId.startsWith("employee_")&&uuid(p.staffId.slice(9))))||!day(p.workDate)||!day(p.rateEffectiveFrom)||p.rateEffectiveFrom>p.workDate||!positive(p.minutes)||p.minutes>1440||!positive(p.rateMinor)||p.rateMinor>9999999999||p.currency!=="XCD"||!positive(p.amountMinor)||p.amountMinor!==Number((BigInt(p.rateMinor)*BigInt(p.minutes)+59n)/60n)||!positive(p.issuedAt)||p.expiresAt!==p.issuedAt+600000||p.sourceId!=="tiquet-labour-"+createHash("sha256").update(JSON.stringify([p.organizationId,p.workReference])).digest("hex"))invalid();
 return p;
}
const mac=(encoded,key)=>createHmac("sha256",key).update(domain+"."+encoded).digest();
const keyReady=key=>typeof key==="string"&&key.length>=48;
export function issueLabourReceipt(draft,ownerHubUserId,key,now=Date.now()){
 if(!keyReady(key))return null;
 if(draft?.status!=="DRAFT_ONLY_NOT_RECORDED")invalid();
 const p=check(Object.fromEntries(keys.map(k=>[k,k==="ownerHubUserId"?ownerHubUserId:k==="issuedAt"?now:k==="expiresAt"?now+600000:draft[k]])));
 const encoded=Buffer.from(JSON.stringify(p)).toString("base64url");
 return encoded+"."+mac(encoded,key).toString("hex");
}
export function verifyLabourReceipt(receipt,key,now=Date.now()){
 if(!keyReady(key)||typeof receipt!=="string"||receipt.length>4096||!/^([A-Za-z0-9_-]+)\.([a-f0-9]{64})$/.test(receipt))invalid();
 const [encoded,signature]=receipt.split(".");
 if(!timingSafeEqual(mac(encoded,key),Buffer.from(signature,"hex")))invalid();
 let p;try{p=check(JSON.parse(Buffer.from(encoded,"base64url").toString("utf8")));}catch{invalid();}
 if(p.issuedAt>now+30000||p.expiresAt<now)invalid();
 // Exclude transient issuance fields to make an identical reissued draft idempotent.
 const snapshot=Object.fromEntries(keys.filter(k=>k!=="issuedAt"&&k!=="expiresAt").map(k=>[k,p[k]]));
 return snapshot;
}
