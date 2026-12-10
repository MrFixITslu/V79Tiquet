import { createHmac, createHash, timingSafeEqual } from 'node:crypto';

const path='/api/platform/workspace-search';
const id=v=>typeof v==='string'&&/^[A-Za-z0-9._:@-]{1,180}$/.test(v);
const lineage=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
function permitted(actor){
  if(actor?.role==='Admin')return true;
  try {
    const permissions=typeof actor?.permissions==='string'?JSON.parse(actor.permissions):actor?.permissions;
    return Array.isArray(permissions)&&permissions.includes('jobs');
  }catch{return false;}
}
export function createWorkspaceSearch({db,secret,checkSession,checkEntitlement,now=Date.now}){
  return async(req,res)=>{
    res.setHeader('Cache-Control','no-store');
    if(typeof secret!=='string'||secret.length<32||!checkSession||!checkEntitlement)
      return res.status(503).json({error:'Search unavailable'});
    const time=req.get('x-v79-timestamp'),sig=req.get('x-v79-signature');
    if(req.method!=='POST'||req.originalUrl!==path||req.get('x-v79-service-id')!=='v79-hub-search'||
       !Buffer.isBuffer(req.rawBody)||req.rawBody.length>4096||!/^\d{13}$/.test(time||'')||
       Math.abs(now()-Number(time))>30000||!lineage(sig))return res.status(401).json({error:'Search unavailable'});
    const canonical=['POST',path,time,createHash('sha256').update(req.rawBody).digest('hex')].join('\n');
    if(!timingSafeEqual(createHmac('sha256',secret).update(canonical).digest(),Buffer.from(sig,'hex')))
      return res.status(401).json({error:'Search unavailable'});
    try{
      const b=JSON.parse(req.rawBody.toString('utf8'));
      if(!b||Object.keys(b).sort().join('|')!=='hubSessionId|organizationId|query|requestId|scopedUserId'||
        !id(b.organizationId)||!id(b.scopedUserId)||!id(b.requestId)||!lineage(b.hubSessionId)||
        typeof b.query!=='string'||b.query.trim().length<2||b.query.length>100||/[\x00-\x1f\x7f]/.test(b.query))
        return res.status(400).json({error:'Search unavailable'});
      const identity={organizationId:b.organizationId,scopedUserId:b.scopedUserId,hubSessionId:b.hubSessionId};
      const live=async()=>await checkEntitlement(identity)===true&&await checkSession(identity)===true;
      if(!await live())return res.status(403).json({error:'Search unavailable'});
      const readActor=async()=>{
        const rows=(await db.query("SELECT a.id AS account_id,u.id,u.role,u.permissions FROM accounts a JOIN users u ON u.account_id=a.id WHERE a.hub_organization_id=$1 AND a.status='active' AND u.hub_user_id=$2 AND u.oauth_provider='v79-hub' LIMIT 2",[b.organizationId,b.scopedUserId])).rows;
        return rows.length===1&&permitted(rows[0])?rows[0]:null;
      };
      const actor=await readActor();
      if(!actor)return res.status(403).json({error:'Search unavailable'});
      const q=b.query.trim();
      const jobs=(await db.query("SELECT id,title FROM jobs WHERE account_id=$1 AND (lower(id)=lower($2) OR strpos(lower(title),lower($2))>0) ORDER BY createdAt DESC,id LIMIT 10",[actor.account_id,q])).rows;
      if(!await live())return res.status(403).json({error:'Search unavailable'});
      const current=await readActor();
      if(!current||current.id!==actor.id||current.account_id!==actor.account_id)
        return res.status(403).json({error:'Search unavailable'});
      // The final query also enforces the current mapping and role, so a
      // removed account or changed permission cannot return an older snapshot.
      const permittedJobs=(await db.query("SELECT j.id,j.title FROM jobs j JOIN accounts a ON a.id=j.account_id JOIN users u ON u.account_id=a.id WHERE j.account_id=$1 AND a.hub_organization_id=$2 AND a.status='active' AND u.id=$3 AND u.hub_user_id=$4 AND u.oauth_provider='v79-hub' AND u.role=$5 AND u.permissions IS NOT DISTINCT FROM $6 AND (lower(j.id)=lower($7) OR strpos(lower(j.title),lower($7))>0) ORDER BY j.createdAt DESC,j.id LIMIT 10",[current.account_id,b.organizationId,current.id,b.scopedUserId,current.role,Array.isArray(current.permissions)?JSON.stringify(current.permissions):current.permissions??null,q])).rows;
      const seen=new Set(jobs.map(j=>String(j.id)));
      return res.json({requestId:b.requestId,tenantId:b.organizationId,scopedUserId:b.scopedUserId,
        results:permittedJobs.filter(j=>seen.has(String(j.id))).map(j=>({type:'job',id:String(j.id),label:String(j.title).slice(0,500),reference:String(j.id)}))});
    }catch{return res.status(503).json({error:'Search unavailable'});}
  };
}
