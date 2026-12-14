import {createHash,createHmac,randomUUID} from 'node:crypto';
const ID=/^[A-Za-z0-9:_-]{1,180}$/;
const Q=/^\d{1,10}(\.\d{1,4})?$/;
const path='/api/internal/tiquet/job-stock';
const fail=(message,statusCode=409)=>{throw Object.assign(Error(message),{statusCode})};
function quantity(v){if(typeof v!=='string'||!Q.test(v)||Number(v)<=0)fail('Invalid material quantity',422);return v;}
function validId(v){return typeof v==='string'&&ID.test(v);}
export function validateMaterials(lines){
 if(!Array.isArray(lines)||lines.length>50)fail('Provide up to 50 material lines, or explicitly confirm none',422);
 const seen=new Set();
 return lines.map(l=>{
  if(!l||!validId(l.locationId)||!validId(l.productVariantId))fail('Select a valid material and stock location',422);
  const k=JSON.stringify([l.locationId,l.productVariantId]);if(seen.has(k))fail('Duplicate material line',422);seen.add(k);
  return {locationId:l.locationId,productVariantId:l.productVariantId,quantity:quantity(l.quantity)};
 });
}
export async function saveMaterialPlan(db,{accountId,jobId,actor,lines}){
 const clean=validateMaterials(lines);if(!actor)fail('Authorised reviewer required',403);
 return db.transaction(async tx=>{
  const j=await tx.prepare("SELECT id,status,quoteApproved FROM jobs WHERE id=? AND account_id=? FOR UPDATE").get(jobId,accountId);
  if(!j)fail('Job not found',404);
  if(j.quoteApproved||!['request','estimation'].includes(j.status))fail('Approved material plan cannot be edited without a new scope approval');
  await tx.prepare(`INSERT INTO job_material_plans(account_id,job_id,lines,reviewed_by,reviewed_at) VALUES(?,?,?::jsonb,?,?)
   ON CONFLICT(account_id,job_id) DO UPDATE SET lines=EXCLUDED.lines,reviewed_by=EXCLUDED.reviewed_by,reviewed_at=EXCLUDED.reviewed_at`).run(accountId,jobId,JSON.stringify(clean),actor,new Date().toISOString());
  return {lines:clean};
 })();
}
export async function queueApprovedMaterialPlan(tx,{accountId,jobId,approvalId}){
 const plan=await tx.prepare("SELECT lines,reviewed_by FROM job_material_plans WHERE account_id=? AND job_id=?").get(accountId,jobId);
 if(!plan)fail('Record the required materials, or explicitly confirm no materials, before quote approval');
 for(const line of validateMaterials(plan.lines)){
  const operationId='stock-'+createHash('sha256').update(JSON.stringify([accountId,jobId,approvalId,line.locationId,line.productVariantId])).digest('hex');
  const command={action:'reserve',operationId,jobId,approvalId,...line};
  await tx.prepare("INSERT INTO job_stock_operations(operation_id,account_id,job_id,approval_id,command,actor) VALUES(?,?,?,?,?::jsonb,?) ON CONFLICT(operation_id) DO NOTHING")
   .run(operationId,accountId,jobId,approvalId,JSON.stringify(command),plan.reviewed_by);
 }
}
export async function materialStatus(db,accountId,jobId){
 const plan=await db.prepare("SELECT lines,reviewed_at FROM job_material_plans WHERE account_id=? AND job_id=?").get(accountId,jobId);
 const operations=await db.prepare("SELECT operation_id,command,status,receipt,finance_status FROM job_stock_operations WHERE account_id=? AND job_id=? ORDER BY created_at,operation_id").all(accountId,jobId);
 return {plan:plan?{lines:plan.lines,reviewedAt:plan.reviewed_at}:null,operations};
}
const exactQty=(value,allowZero=false)=>{
 const text=String(value);
 if(!Q.test(text))fail('Invalid material receipt quantity');
 const [whole,fraction='']=text.split('.');
 const n=BigInt(whole)*10000n+BigInt(fraction.padEnd(4,'0'));
 if(n===0n&&!allowZero)fail('Material quantity must be positive');
 return n;
};
export function reconcileResolvedMaterials(state){
 if(!state?.plan)fail('Material plan requires review');
 const expected=new Map(validateMaterials(state.plan.lines).map(l=>[JSON.stringify([l.locationId,l.productVariantId]),exactQty(l.quantity)]));
 const reservations=new Map(),seen=new Set();
 if(!Array.isArray(state.operations))fail('Material operation evidence unavailable');
 for(const x of state.operations){
  if(x.status!=='sent')fail('Resolve pending or blocked stock operations first');
  const c=x.command,p=x.receipt;
  if(!c||!p||!validId(p.reservationId)||p.action!==c.action||!validId(x.operation_id)||seen.has(x.operation_id)||c.operationId!==x.operation_id||!['reserve','consume','release'].includes(c.action)||!['XCD','USD'].includes(p.currency)||exactQty(p.quantity)!==exactQty(c.quantity))fail('Stock receipt identity or quantity requires reconciliation');
  seen.add(x.operation_id);
  if(c.action==='reserve'){
   const k=JSON.stringify([c.locationId,c.productVariantId]),q=exactQty(c.quantity);
   if(!expected.has(k)||expected.get(k)!==q||reservations.has(p.reservationId)||exactQty(p.remaining,true)!==q)fail('Stock reservation does not match the approved material plan');
   expected.delete(k);reservations.set(p.reservationId,{reserved:q,resolved:0n,steps:[],currency:p.currency});
  }
 }
 for(const x of state.operations){
  const c=x.command,p=x.receipt;
  if(c.action==='reserve')continue;
  const reservation=reservations.get(c.reservationId);
  if(!reservation||p.reservationId!==c.reservationId||reservation.currency!==p.currency)fail('Unmatched stock reservation');
  if(c.action==='consume'&&(x.finance_status!=='recorded'||!Number.isSafeInteger(p.costMinor)||p.costMinor<0||typeof p.materialEventRaw!=='string'||! /^[a-f0-9]{64}$/i.test(p.materialSignature||'')))fail('Reconcile signed consumed material costs with FFPRO before closure');
  const qty=exactQty(c.quantity),remaining=exactQty(p.remaining,true);
  reservation.resolved+=qty;
  reservation.steps.push({qty,remaining});
 }
 if(expected.size)fail('All approved materials must be reserved');
 for(const r of reservations.values()){
  if(r.resolved!==r.reserved)fail('Consume or release all reserved materials before closure');
  // Verify the receipt chain independently of timestamp ordering.
  let remaining=r.reserved;
  for(const step of r.steps.sort((a,b)=>a.remaining>b.remaining?-1:a.remaining<b.remaining?1:0)){
   if(step.remaining!==remaining-step.qty)fail('Reservation receipt chain does not reconcile');
   remaining=step.remaining;
  }
  if(remaining!==0n)fail('Reservation is not resolved');
 }
 return true;
}
export async function assertMaterialsResolved(db,accountId,jobId){
 return reconcileResolvedMaterials(await materialStatus(db,accountId,jobId));
}
export function validateTrackedAllocations(input){
 if(input===undefined)return undefined;
 if(!input||!Array.isArray(input.serialIds)||!Array.isArray(input.lots)||input.serialIds.length>100||input.lots.length>100||
   input.serialIds.some(x=>!validId(x))||new Set(input.serialIds).size!==input.serialIds.length||
   input.lots.some(x=>!x||!validId(x.lotId))||new Set(input.lots.map(x=>x.lotId)).size!==input.lots.length)fail('Invalid tracked material allocation',422);
 return {serialIds:input.serialIds.slice().sort(),lots:input.lots.map(l=>({lotId:l.lotId,quantity:quantity(l.quantity)})).sort((a,b)=>a.lotId.localeCompare(b.lotId))};
}
export async function queueMaterialAction(db,{accountId,jobId,actor,requestId,action,reservationId,qty,allocations}){
 const allocation=validateTrackedAllocations(allocations);
 if(action!=='consume'&&allocation)fail('Allocation is only used when consuming stock',422);

 if(!actor||!validId(requestId)||!validId(reservationId)||!['consume','release'].includes(action))fail('Invalid material action',422);
 quantity(qty);
 return db.transaction(async tx=>{
  const job=await tx.prepare("SELECT id,status,quoteApproved FROM jobs WHERE id=? AND account_id=? FOR UPDATE").get(jobId,accountId);
  if(!job||!job.quoteApproved)fail('Approved job required');

  const operationId='stock-'+createHash('sha256').update(JSON.stringify([accountId,jobId,requestId])).digest('hex');
  const existing=await tx.prepare("SELECT command,status FROM job_stock_operations WHERE operation_id=? AND account_id=? AND job_id=?").get(operationId,accountId,jobId);
  if(existing){if(existing.command.action!==action||existing.command.reservationId!==reservationId||existing.command.quantity!==qty||JSON.stringify(validateTrackedAllocations(existing.command.allocations)||null)!==JSON.stringify(allocation||null))fail('Operation replay conflict');return {operationId,status:existing.status};}
  if(['paid','completed','invoiced'].includes(job.status)||(action==='consume'&&job.status==='cancelled'))fail('Cannot add stock operations on a finished job');
  const reserve=await tx.prepare("SELECT approval_id FROM job_stock_operations WHERE account_id=? AND job_id=? AND command->>'action'='reserve' AND receipt->>'reservationId'=? AND status='sent'").get(accountId,jobId,reservationId);
  if(!reserve)fail('Matching reservation required');
  const pending=await tx.prepare("SELECT operation_id FROM job_stock_operations WHERE account_id=? AND job_id=? AND command->>'reservationId'=? AND status<>'sent'").get(accountId,jobId,reservationId);
  if(pending)fail('Resolve the previous stock operation first');
  const command={action,operationId,jobId,approvalId:reserve.approval_id,reservationId,quantity:qty,...(allocation?{allocations:allocation}:{})};
  await tx.prepare("INSERT INTO job_stock_operations(operation_id,account_id,job_id,approval_id,command,actor) VALUES(?,?,?,?,?::jsonb,?)").run(operationId,accountId,jobId,reserve.approval_id,JSON.stringify(command),actor);
  return {operationId,status:'pending'};
 })();
}
export async function posJobRequest({baseUrl,secret,organizationId,payload,fetchImpl=fetch}){
 if(!baseUrl||!/^https:\/\//.test(baseUrl)||!secret||secret.length<32||!organizationId)fail('Job stock connection unavailable',503);
 const body=JSON.stringify({...payload,organizationId}),timestamp=String(Date.now());
 const signature=createHmac('sha256',secret).update(['POST',path,timestamp,createHash('sha256').update(body).digest('hex')].join('\n')).digest('hex');
 return fetchImpl(new URL(path,baseUrl),{method:'POST',redirect:'error',signal:AbortSignal.timeout(15000),
  headers:{'content-type':'application/json','x-v79-service-id':'v79-tiquet','x-v79-timestamp':timestamp,'x-v79-signature':signature},body});
}
export async function sweepJobStock({db,baseUrl,secret,enabled,organizationId,fetchImpl=fetch}){
 if(!enabled||!baseUrl||!secret||!organizationId)return {disabled:true};
 const rows=(await db.query("SELECT o.operation_id,o.account_id,o.job_id,o.command,o.approval_id FROM job_stock_operations o JOIN accounts a ON a.id=o.account_id JOIN jobs j ON j.id=o.job_id AND j.account_id=o.account_id JOIN tiquet_planning_outbox p ON p.account_id=o.account_id AND p.job_id=o.job_id AND p.event_id=o.approval_id WHERE a.hub_organization_id=$1 AND p.hub_organization_id=a.hub_organization_id AND j.quoteApproved=1 AND ((o.status IN ('pending','retry') AND (o.next_attempt_at IS NULL OR o.next_attempt_at<=NOW())) OR (o.status='sending' AND o.lease_until<NOW())) ORDER BY o.created_at LIMIT 8",[organizationId])).rows;
 let processed=0;
 for(const row of rows){
  const claim=(await db.query("UPDATE job_stock_operations SET status='sending',attempts=attempts+1,lease_until=NOW()+INTERVAL '90 seconds' WHERE operation_id=$1 AND ((status IN ('pending','retry') AND (next_attempt_at IS NULL OR next_attempt_at<=NOW())) OR (status='sending' AND lease_until<NOW())) RETURNING operation_id,attempts",[row.operation_id])).rows[0];
  if(!claim)continue;
  let state='retry',receipt=null;
  try{
   const r=await posJobRequest({baseUrl,secret,organizationId,payload:{kind:'command',command:row.command},fetchImpl});
   if(r.ok){
    const v=await r.json(),p=v.receipt;
    if(v.organizationId!==organizationId||v.jobId!==row.job_id||v.approvalId!==row.approval_id||v.operationId!==row.operation_id||
       !p||!validId(p.reservationId)||p.action!==row.command.action||Number(p.quantity)!==Number(row.command.quantity)||!['XCD','USD'].includes(p.currency)||
       !Q.test(String(p.remaining))||Number(p.remaining)<0||(p.action==='consume'&&(!Number.isSafeInteger(p.costMinor)||p.costMinor<0||typeof p.materialEventRaw!=='string'||! /^[a-f0-9]{64}$/i.test(p.materialSignature||''))))throw Error('Invalid POS receipt');
    receipt=p;state='sent';
   }else if(r.status>=400&&r.status<500&&![408,429].includes(r.status))state='blocked';
  }catch{/* same immutable operation is safe to retry */}
  await db.query("UPDATE job_stock_operations SET status=$2,receipt=$3::jsonb,lease_until=NULL,next_attempt_at=CASE WHEN $2='retry' THEN NOW()+INTERVAL '5 minutes' ELSE NULL END,updated_at=NOW() WHERE operation_id=$1 AND status='sending' AND attempts=$4",[row.operation_id,state,receipt?JSON.stringify(receipt):null,claim.attempts]);
  processed++;
 }
 return {processed};
}

export async function sweepMaterialCosts({db,baseUrl,secret,fetchImpl=fetch}){
 if(!baseUrl||!/^https:\/\//.test(baseUrl)||!secret||secret.length<32)return {disabled:true};
 const rows=(await db.query("SELECT o.operation_id,o.account_id,o.job_id,o.approval_id,o.receipt,p.project_id,a.hub_organization_id FROM job_stock_operations o JOIN tiquet_planning_outbox p ON p.account_id=o.account_id AND p.job_id=o.job_id AND p.event_id=o.approval_id JOIN accounts a ON a.id=o.account_id WHERE o.status='sent' AND o.command->>'action'='consume' AND o.finance_status='pending' AND p.status='sent' AND p.project_id IS NOT NULL AND p.hub_organization_id=a.hub_organization_id ORDER BY o.created_at LIMIT 8")).rows;
 let recorded=0;
 for(const row of rows){
  try{
   const r=await fetchImpl(new URL('/api/gateway/webhooks/tiquet/planning/material-cost',baseUrl),{method:'POST',redirect:'error',signal:AbortSignal.timeout(15000),
    headers:{'content-type':'application/json','X-Tiquet-Planning-Secret':secret},
    body:JSON.stringify({organizationId:row.hub_organization_id,jobId:row.job_id,projectId:row.project_id,approvalId:row.approval_id,operationId:row.operation_id,receipt:row.receipt})});
   if(r.ok){const v=await r.json();
    if(v.recorded===true&&v.operationId===row.operation_id&&v.projectId===row.project_id){
     await db.query("UPDATE job_stock_operations SET finance_status='recorded' WHERE operation_id=$1 AND account_id=$2 AND finance_status='pending'",[row.operation_id,row.account_id]);recorded++;
    }
   }else if(r.status>=400&&r.status<500&&![408,429].includes(r.status)){
    await db.query("UPDATE job_stock_operations SET finance_status='blocked' WHERE operation_id=$1 AND account_id=$2 AND finance_status='pending'",[row.operation_id,row.account_id]);
   }
  }catch{/* durable receipt retries with the same operation identity */}
 }
 return {recorded};
}
