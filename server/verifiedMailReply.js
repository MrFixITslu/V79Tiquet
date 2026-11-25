import {createHash,randomUUID} from "node:crypto";
// Only a server-owned adapter that validated provider delivery and sender
// authentication can call this service. Raw subject text never creates a job.
export async function linkVerifiedReply(db,{receipt,body,verifiedContext}){
  if(!verifiedContext?.providerAuthenticated||!verifiedContext?.senderAuthenticated||
     verifiedContext.providerReceiptId!==receipt?.id||typeof receipt?.inReplyTo!=="string"||
     typeof receipt?.from!=="string"||typeof body!=="string"||!body.trim()||body.length>2000)
    return {state:"manual_review"};
  return db.transaction(async tx=>{
    await tx.prepare("SELECT pg_advisory_xact_lock(hashtext(?))").get("mail:"+receipt.id);
    const hash=createHash("sha256").update(JSON.stringify([receipt.from.toLowerCase(),receipt.inReplyTo,body])).digest("hex");
    const prior=await tx.prepare("SELECT fingerprint,job_id,account_id FROM ticket_mail_reply_receipts WHERE provider_id=?").get(receipt.id);
    if(prior){if(prior.fingerprint!==hash)throw Error("Conflicting mail receipt");return {state:"already_linked"};}
    const matches=await tx.prepare("SELECT m.account_id,m.job_id FROM ticket_mail_outbound_refs m JOIN jobs j ON j.id=m.job_id AND j.account_id=m.account_id WHERE m.message_id=? AND LOWER(m.recipient)=LOWER(?) AND LOWER(j.clientEmail)=LOWER(?) AND j.status<>'cancelled'").all(receipt.inReplyTo,receipt.from,receipt.from);
    if(matches.length!==1)return {state:"manual_review"};
    const {account_id,job_id}=matches[0],id=randomUUID(),now=new Date().toISOString();
    await tx.prepare("INSERT INTO job_messages(id,job_id,sender,content,timestamp,account_id) VALUES(?,?,?,?,?,?)").run(id,job_id,"Client email",body,now,account_id);
    await tx.prepare("INSERT INTO ticket_mail_reply_receipts(provider_id,fingerprint,job_id,account_id,message_id,received_at) VALUES(?,?,?,?,?,?)").run(receipt.id,hash,job_id,account_id,id,now);
    return {state:"linked",jobId:job_id};
  })();
}
