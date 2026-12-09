import {randomUUID,createHash} from "node:crypto";
import {isApprovedWebsiteConversion} from "./websiteIntakeContract.js";

// This is only called after the authenticated intake boundary. A caller's
// declared approval must be checked against the Website's durable approval
// record there; this helper does not independently certify customer approval.
export class ConversionConflict extends Error {
  constructor(message) { super(message); this.statusCode=409; }
}
export async function persistApprovedConversion(db, {accountId, body, job, client, now, activityId=randomUUID()}) {
  if (!isApprovedWebsiteConversion(body) || !accountId || !job?.id || !client?.id || !now)
    throw new TypeError("Missing approved conversion identity");
  const eventId=body.eventId;
  const fingerprint=body.version===2?createHash("sha256").update(JSON.stringify([
    body.organizationId,body.crmClientId,body.approvedBy,body.approvedAt,body.acceptanceReference,body.contractValueMinor,
    body.currency,body.billingEmail,client.name,client.company,client.email,client.phone,body.message||""
  ])).digest("hex"):null;
  // Serialise concurrent deliveries of the same event across all accounts.
  // The existing unique event index is an additional database backstop.
  return db.transaction(async tx => {
    await tx.prepare("SELECT pg_advisory_xact_lock(hashtext(?))").get(eventId);
    const receipt=await tx.prepare("SELECT account_id, job_id, client_id, payload_fingerprint FROM website_conversion_receipts WHERE event_id = ?").get(eventId);
    if (receipt) {
      if (receipt.account_id !== accountId || (fingerprint && receipt.payload_fingerprint!==fingerprint)) throw new ConversionConflict("Conversion identity is already in use or has changed");
      const linked=await tx.prepare("SELECT j.id, j.clientId FROM jobs j JOIN clients c ON c.id=j.clientId AND c.account_id=j.account_id WHERE j.id=? AND j.account_id=? AND j.intakeEventId=?").get(receipt.job_id,accountId,eventId);
      if (!linked || linked.clientId!==receipt.client_id) throw new ConversionConflict("Recorded conversion requires explicit client reconciliation");
      return {action:"already_processed",jobId:receipt.job_id,clientId:receipt.client_id};
    }
    const previous=await tx.prepare("SELECT id, clientId, account_id FROM jobs WHERE intakeEventId = ?").get(eventId);
    if (previous) {
      if (previous.account_id !== accountId || fingerprint) throw new ConversionConflict("Historical conversion requires explicit reconciliation");
      if (!previous.clientId) throw new ConversionConflict("Historical conversion requires explicit client reconciliation");
      const linked=await tx.prepare("SELECT id FROM clients WHERE id = ? AND account_id = ?").get(previous.clientId,accountId);
      if (!linked) throw new ConversionConflict("Historical conversion requires explicit client reconciliation");
      await tx.prepare("INSERT INTO website_conversion_receipts (event_id,account_id,job_id,client_id,created_at) VALUES (?,?,?,?,?)").run(eventId,accountId,previous.id,linked.id,now);
      return {action:"already_processed",jobId:previous.id,clientId:linked.id};
    }
    // A different approved prospect is a different client until an explicit,
    // verified CRM identity mapping exists. Never silently merge by contact.
    await tx.prepare(`INSERT INTO clients
      (id, name, email, phone, company, notes, createdAt, account_id, leadSource, leadStatus)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(client.id,client.name,client.email,client.phone||null,client.company,client.notes,now,accountId,"website","Converted");
    await tx.prepare(`INSERT INTO jobs
      (id,title,client,description,status,createdAt,priority,clientEmail,clientId,amount,secureToken,secureTokenExpires,depositPaid,account_id,timerStartedAt,timeLogs,intakeEventId,websiteAckStatus,websiteAckAttempts,websiteAckRetryAt)
      VALUES (?, ?, ?, ?, 'request', ?, 'medium', ?, ?, ?, ?, ?, 0, ?, ?, '[]', ?, 'queued', 0, ?)`).run(
      job.id,job.title,client.name,job.description,now,job.billingEmail||client.email,client.id,job.amount??null,job.secureToken,job.secureTokenExpires,accountId,now,eventId,now);
    await tx.prepare("INSERT INTO job_tags (job_id, tag, account_id) VALUES (?, ?, ?)").run(job.id,"Website Lead",accountId);
    await tx.prepare('INSERT INTO activity_logs (id,job_id,action,timestamp,"user",account_id) VALUES (?, ?, ?, ?, ?, ?)').run(activityId,job.id,"Job created from approved CRM conversion",now,"Website Intake",accountId);
    const acceptanceDigest=body.version===2?createHash("sha256").update(body.acceptanceReference).digest("hex"):null;
    await tx.prepare("INSERT INTO website_conversion_receipts (event_id,account_id,job_id,client_id,created_at,payload_fingerprint,acceptance_reference_digest) VALUES (?,?,?,?,?,?,?)").run(eventId,accountId,job.id,client.id,now,fingerprint,acceptanceDigest);
    return {action:"created",jobId:job.id,clientId:client.id};
  })();
}
