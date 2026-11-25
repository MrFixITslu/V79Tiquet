import {createHash,randomUUID} from "node:crypto";
const mailbox=v=>typeof v==='string'&&v.length<=254&&/^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(v)?v.toLowerCase():null;
const messageId=v=>typeof v==='string'&&v.length<=998&&/^<[^\s<>@]+@[^\s<>@]+>$/.test(v);
const identifier=v=>typeof v==='string'&&v.length>0&&v.length<=180&&!/[\s\x00-\x1f\x7f]/.test(v);
const manual=()=>({state:"manual_review"});
// Only the server-owned provider adapter can supply verifiedContext. No public
// route accepts this context from an email body or browser.
export async function linkVerifiedReply(db,{receipt,body,verifiedContext}){
  const from=mailbox(receipt?.from),to=mailbox(receipt?.recipient),account=verifiedContext?.accountId;
  if(verifiedContext?.providerAuthenticated!==true||verifiedContext?.senderAuthenticated!==true||
     !identifier(account)||!identifier(receipt?.id)||!identifier(verifiedContext.inboxId)||
     verifiedContext.providerReceiptId!==receipt.id||verifiedContext.inboxId!==receipt.inboxId||
     !from||!to||mailbox(verifiedContext.senderMailbox)!==from||mailbox(verifiedContext.recipientMailbox)!==to||
     !messageId(receipt.inReplyTo)||typeof body!=="string"||!body.trim()||body.length>2000)
    return manual();
  return db.transaction(async tx=>{
    await tx.prepare("SELECT pg_advisory_xact_lock(hashtext(?))").get("mail:"+receipt.id);
    const hash=createHash("sha256").update(JSON.stringify([account,receipt.inboxId,from,to,receipt.inReplyTo,body])).digest("hex");
    const prior=await tx.prepare("SELECT fingerprint,job_id,account_id FROM ticket_mail_reply_receipts WHERE provider_id=?").get(receipt.id);
    if(prior){
      if(prior.account_id!==account)return manual();
      if(prior.fingerprint!==hash)throw Error("Conflicting mail receipt");
      return {state:"already_linked"};
    }
    const matches=await tx.prepare("SELECT m.account_id,m.job_id FROM ticket_mail_outbound_refs m JOIN jobs j ON j.id=m.job_id AND j.account_id=m.account_id WHERE m.account_id=? AND m.message_id=? AND LOWER(m.recipient)=LOWER(?) AND LOWER(j.clientEmail)=LOWER(?) AND j.status<>'cancelled' FOR SHARE OF m,j").all(account,receipt.inReplyTo,from,from);
    if(matches.length!==1||matches[0].account_id!==account)return manual();
    const {job_id}=matches[0],id=randomUUID(),now=new Date().toISOString();
    await tx.prepare("INSERT INTO job_messages(id,job_id,sender,content,timestamp,account_id) VALUES(?,?,?,?,?,?)").run(id,job_id,"Client email",body,now,account);
    await tx.prepare("INSERT INTO ticket_mail_reply_receipts(provider_id,fingerprint,job_id,account_id,message_id,received_at) VALUES(?,?,?,?,?,?)").run(receipt.id,hash,job_id,account,id,now);
    return {state:"linked",jobId:job_id};
  })();
}
