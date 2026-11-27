import {inboundEnvelope,verifyResendWebhook} from './resendInboundPolicy.mjs';
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const identifier=v=>typeof v==='string'&&v.length>0&&v.length<=180&&!/[\s\x00-\x1f\x7f]/.test(v);
export const SUPPORT_NOTICE_PATH='/api/platform/support-mail/notice';
export const SUPPORT_REVIEW_PATH='/api/support-mail/review';
export function supportInboxConfig(env){
 if(env.V79_SUPPORT_INTAKE_ENABLED!=='1')return null;
 const inboxId=env.V79_SUPPORT_INBOX_ID,accountId=env.V79_SUPPORT_ACCOUNT_ID,secret=env.V79_SUPPORT_WEBHOOK_SECRET;
 if(!UUID.test(inboxId||'')||!identifier(accountId)||typeof secret!=='string'||!/^whsec_[A-Za-z0-9+/]+={0,2}$/.test(secret)||Buffer.from(secret.slice(6),'base64').length<16)throw Error('Invalid support inbox configuration');
 return Object.freeze({inboxId,accountId,secret});
}
// Only a signed event for the explicitly configured inbox can reach the DB.
// A signed provider event does not authenticate the sender. No bodies or
// sender-supplied headers are retained and this route never modifies jobs.
export async function acceptSupportNotice(db,config,raw,headers,now=Date.now()){
 if(!config)return {status:404};
 if(!verifyResendWebhook(raw,headers,config.secret,now))return {status:401};
 let notice;
 try{notice=inboundEnvelope(raw,headers,config.secret,config.inboxId,now);}catch{return {status:400};}
 if(!notice)return {status:200,state:'ignored'};
 if(!UUID.test(notice.threadId)||!UUID.test(notice.emailId))return {status:400};
 return db.transaction(async tx=>{
  const account=await tx.prepare('SELECT id FROM accounts WHERE id=? AND status=\'active\' FOR SHARE').get(config.accountId);
  if(!account)return {status:503};
  await tx.prepare('SELECT pg_advisory_xact_lock(hashtext(?))').get('support-notice:'+config.inboxId+':'+notice.emailId);
  const prior=await tx.prepare('SELECT account_id,thread_id,fingerprint FROM support_mail_notices WHERE inbox_id=? AND email_id=?').get(config.inboxId,notice.emailId);
  if(prior){
   if(prior.account_id!==config.accountId||prior.thread_id!==notice.threadId||prior.fingerprint!==notice.fingerprint)return {status:409};
   return {status:200,state:'already_received'};
  }
  await tx.prepare('INSERT INTO support_mail_notices(inbox_id,email_id,thread_id,account_id,fingerprint,received_at) VALUES(?,?,?,?,?,?)').run(config.inboxId,notice.emailId,notice.threadId,config.accountId,notice.fingerprint,new Date(now).toISOString());
  return {status:200,state:'manual_review'};
 })();
}
export async function listSupportNotices(db,config,accountId){
 if(!config||accountId!==config.accountId)return null;
 return db.prepare('SELECT inbox_id,email_id,thread_id,received_at,state FROM support_mail_notices WHERE account_id=? AND inbox_id=? ORDER BY received_at DESC,email_id DESC LIMIT 100').all(accountId,config.inboxId);
}
export function mountSupportInbox(app,{db,config,authenticateToken,requireAdmin}){
 app.post(SUPPORT_NOTICE_PATH,async(req,res)=>{
  res.set('Cache-Control','no-store');
  try{
   const r=await acceptSupportNotice(db,config,req.rawBody,req.headers);
   return res.status(r.status).json(r.state?{state:r.state}:{});
  }catch{return res.status(503).json({});}
 });
 app.get(SUPPORT_REVIEW_PATH,authenticateToken,requireAdmin,async(req,res)=>{
  res.set('Cache-Control','no-store');
  try{
   const rows=await listSupportNotices(db,config,req.accountId);
   return rows===null?res.status(404).json({}):res.json({notices:rows,limit:100,automaticLinking:false});
  }catch{return res.status(503).json({});}
 });
}
