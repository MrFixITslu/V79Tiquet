import crypto from "crypto";
import { websiteTicketReference, isWebsiteEvent } from "./websiteCustomerWorkflow.js";

// Durable, tenant-scoped acknowledgement queue. Pre-existing website jobs have
// NULL ack status and are never retrospectively emailed during a deployment.
export function createWebsiteAcknowledgementService({ db, send, logger, accountId, clock = () => Date.now() }) {
  const MAX_ATTEMPTS = 8;
  const nowISO = () => new Date(clock()).toISOString();
  async function process(jobId) {
    const now = nowISO();

    const job = await db.prepare([
      "UPDATE jobs SET websiteAckStatus = 'sending',",
      "websiteAckLeaseAt = ?, websiteAckAttempts = COALESCE(websiteAckAttempts, 0) + 1",
      "WHERE id = ? AND account_id = ? AND intakeEventId IS NOT NULL",
      "AND COALESCE(websiteAckAttempts,0) < ?",
      "AND (websiteAckRetryAt IS NULL OR websiteAckRetryAt <= ?)",
      "AND websiteAckStatus IN ('queued','not_sent')",
      "RETURNING *"
    ].join(" ")).get(now, jobId, accountId, MAX_ATTEMPTS, now);
    if (!job) return { accepted: false, skipped: true };
    let errorMessage = "Delivery unconfirmed; operator review required.";
    let definitiveNoSend = false;
    try {
      if (!isWebsiteEvent(job.intakeEventId) || !job.clientEmail || !job.secureToken ||
          job.secureTokenRevokedAt || !Number.isFinite(Date.parse(job.secureTokenExpires)) ||
          Date.parse(job.secureTokenExpires) <= clock()) {
        definitiveNoSend = true;
        errorMessage = "Ticket email or tracking link is invalid.";
      } else {
        const result = await send({
          to: job.clientEmail, customerName: job.client, title: job.title,
          requestSummary: job.description || "",
          reference: websiteTicketReference(job.id), portalToken: job.secureToken
        });
        if (result?.success === true && result.skipped !== true) {
          const sentAt = nowISO();
          const receipt = await db.prepare([
            "UPDATE jobs SET websiteAckStatus = 'sent', websiteAckSentAt = ?,",
            "websiteAckError = NULL, websiteAckLeaseAt = NULL, websiteAckRetryAt = NULL",
            "WHERE id = ? AND account_id = ? AND websiteAckStatus = 'sending' AND websiteAckLeaseAt = ?"
          ].join(" ")).run(sentAt, job.id, accountId, now);
          if (receipt.changes !== 1) throw Error("Acknowledgement receipt not recorded");
          // Audit errors must never turn a successfully accepted email into a
          // failed delivery, as that would cause a duplicate send on retry.
          try {
            await db.prepare(
              'INSERT INTO activity_logs (id, job_id, action, timestamp, "user", account_id) VALUES (?, ?, ?, ?, ?, ?)'
            ).run(crypto.randomUUID(), job.id,
              "Customer acknowledgement accepted by SMTP (" + websiteTicketReference(job.id) + ")",
              sentAt, "Tiquet System", accountId);
          } catch (auditError) {
            logger.error("Acknowledgement accepted but audit event failed", { jobId: job.id, error: auditError.message });
          }
          return { accepted: true, reference: websiteTicketReference(job.id) };
        }
        // Only the helper's explicit pre-send configuration skip is known not sent.
        definitiveNoSend = result?.skipped === true;
        if (definitiveNoSend) errorMessage = "Email service not configured.";
      }
    } catch {
      // A lost provider response or failed receipt write may follow acceptance.
      definitiveNoSend = false;
    }
    const interval = Math.min(60 * 60_000, 60_000 * 2 ** Math.min(Number(job.websiteAckAttempts || 1), 6));
    await db.prepare([
      "UPDATE jobs SET websiteAckStatus = ?, websiteAckError = ?,",
      "websiteAckRetryAt = ?, websiteAckLeaseAt = NULL",
      "WHERE id = ? AND account_id = ? AND websiteAckStatus = 'sending' AND websiteAckLeaseAt = ?"
    ].join(" ")).run(definitiveNoSend ? "not_sent" : "requires_review", errorMessage,
      definitiveNoSend ? new Date(clock() + interval).toISOString() : null, job.id, accountId, now);
    logger.warn(definitiveNoSend ? "Website acknowledgement not sent" : "Website acknowledgement requires delivery review", {
      jobId: job.id, accountId, attempts: job.websiteAckAttempts
    });
    return { accepted: false, retryScheduled: definitiveNoSend, requiresReview: !definitiveNoSend };
  }
  async function sweep() {
    if (!accountId) return 0;
    const now = nowISO();
    const stale = new Date(clock() - 5 * 60_000).toISOString();
    // Legacy failed rows and abandoned sends have no definitive non-delivery proof.
    // Hold them rather than replaying a potentially accepted acknowledgement.
    await db.prepare([
      "UPDATE jobs SET websiteAckStatus = 'requires_review', websiteAckError = ?,",
      "websiteAckRetryAt = NULL, websiteAckLeaseAt = NULL",
      "WHERE account_id = ? AND intakeEventId IS NOT NULL",
      "AND (websiteAckStatus = 'failed' OR (websiteAckStatus = 'sending'",
      "AND (websiteAckLeaseAt IS NULL OR websiteAckLeaseAt < ?)))"
    ].join(" ")).run("Delivery unconfirmed; operator review required.", accountId, stale);
    const pending = await db.prepare([
      "SELECT id FROM jobs WHERE account_id = ? AND intakeEventId IS NOT NULL",
      "AND COALESCE(websiteAckAttempts,0) < ?",
      "AND (websiteAckRetryAt IS NULL OR websiteAckRetryAt <= ?)",
      "AND websiteAckStatus IN ('queued','not_sent')",
      "ORDER BY createdAt ASC LIMIT 12"
    ].join(" ")).all(accountId, MAX_ATTEMPTS, now);
    for (const row of pending) await process(row.id);
    return pending.length;
  }
  function start() {
    void sweep().catch(error => logger.error("Website ticket receipt sweep failed", { error: error.message }));
    const interval = setInterval(() => {
      void sweep().catch(error => logger.error("Website ticket receipt sweep failed", { error: error.message }));
    }, 60_000);
    interval.unref();
    return () => clearInterval(interval);
  }
  return { process, sweep, start };
}
