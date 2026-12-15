import {createHmac,timingSafeEqual,createHash} from 'node:crypto';
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
export function verifyResendWebhook(raw,headers,secret,now=Date.now()){
 if(!Buffer.isBuffer(raw)||raw.length<1||raw.length>262144||typeof secret!=='string'||!secret.startsWith('whsec_'))return false;
 const stamp=headers['svix-timestamp'],id=headers['svix-id'],sig=headers['svix-signature'];
 if(typeof stamp!=='string'||!/^\d{1,12}$/.test(stamp)||Math.abs(now/1000-Number(stamp))>300||typeof id!=='string'||id.length>200||!id||typeof sig!=='string'||sig.length>4096)return false;
 const key=Buffer.from(secret.slice(6),'base64');if(key.length<16)return false;
 const expected=createHmac('sha256',key).update(id+'.'+stamp+'.').update(raw).digest();
 return sig.split(/\s+/).some(s=>{
  if(!s.startsWith('v1,'))return false;
  const b=Buffer.from(s.slice(3),'base64');return b.length===expected.length&&timingSafeEqual(b,expected);
 });
}
export function inboundEnvelope(raw,headers,secret,inboxId,now=Date.now()){
 if(!UUID.test(inboxId||'')||!verifyResendWebhook(raw,headers,secret,now))throw Error('Unverified provider event');
 const event=JSON.parse(raw.toString('utf8')),d=event.data||{};
 if(event.type!=='inbox.email.received'||d.inbox_id!==inboxId)return null;
 if(!UUID.test(d.thread_id||'')||!UUID.test(d.email_id||''))throw Error('Invalid provider message identity');
 return {inboxId,threadId:d.thread_id,emailId:d.email_id,eventId:headers['svix-id'],fingerprint:createHash('sha256').update(JSON.stringify([inboxId,d.thread_id,d.email_id])).digest('hex')};
}
// Mailboxes below must be normalised by the trusted provider adapter, not
// copied from arbitrary message headers. Fail closed until actual provider
// evidence exists for the exact support inbox and authenticated mailbox.
const mailbox=v=>typeof v==='string'&&v.length<=254&&/^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(v)?v.toLowerCase():null;
export function classifyInboundReply({envelope,providerMessage,trustedSenderEvidence,expectedInboxId,expectedRecipient}){
 const recipient=mailbox(expectedRecipient);
 if(!UUID.test(expectedInboxId||'')||!recipient||!envelope||envelope.inboxId!==expectedInboxId||!providerMessage||providerMessage.id!==envelope.emailId||providerMessage.inboxId!==expectedInboxId||providerMessage.direction!=='inbound'||mailbox(providerMessage.recipientMailbox)!==recipient)
  return {state:'manual_review',reason:'Provider message identity or support inbox unverified'};
 const sender=mailbox(providerMessage.senderMailbox);
 if(!sender||!trustedSenderEvidence||trustedSenderEvidence.providerId!==envelope.emailId||trustedSenderEvidence.inboxId!==expectedInboxId||trustedSenderEvidence.authenticated!==true||mailbox(trustedSenderEvidence.senderMailbox)!==sender||mailbox(trustedSenderEvidence.recipientMailbox)!==recipient)
  return {state:'manual_review',reason:'Sender authenticity unverified'};
 return {state:'verified_sender',providerId:envelope.emailId,inboxId:expectedInboxId,senderMailbox:sender,recipientMailbox:recipient};
}
