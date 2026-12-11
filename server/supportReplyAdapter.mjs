import {classifyInboundReply} from './resendInboundPolicy.mjs';
import {linkVerifiedReply} from './verifiedMailReply.js';
// The caller must have authenticated the webhook and retrieved the message
// from the provider. senderEvidence is independently trusted evidence,
// never copied from untrusted mail headers. binding is server-owned config.
export async function processVerifiedSupportReply(db,{envelope,providerMessage,trustedSenderEvidence},binding){
 const classified=classifyInboundReply({envelope,providerMessage,trustedSenderEvidence,expectedInboxId:binding?.inboxId,expectedRecipient:binding?.recipientMailbox});
 if(classified.state!=='verified_sender')return classified;
 if(!binding?.accountId)return {state:'manual_review',reason:'Inbox tenant binding unavailable'};
 return linkVerifiedReply(db,{
  receipt:{id:classified.providerId,inboxId:classified.inboxId,from:classified.senderMailbox,recipient:classified.recipientMailbox,inReplyTo:providerMessage.inReplyTo},
  body:providerMessage.text,
  verifiedContext:{providerAuthenticated:true,senderAuthenticated:true,providerReceiptId:classified.providerId,inboxId:classified.inboxId,senderMailbox:classified.senderMailbox,recipientMailbox:classified.recipientMailbox,accountId:binding.accountId}
 });
}
