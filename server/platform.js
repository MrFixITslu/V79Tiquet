import express from "express";
import {readSettlementDashboard} from "./settlementDashboard.js";
import crypto from "node:crypto";
import db from "./db.js";
import { provisionHubIdentity } from "./hubProvisioning.js";
import { hubTeamRoles } from "./hubTeamAccess.js";
import { createOrganizationNameSyncHandler } from "./organizationNameSync.js";
import { createPrivatePricingHandler } from "./private-pricing-handler.mjs";
import { createWorkspaceSearch } from "./workspace-search.mjs";
import { createHubEntitlementChecker } from "./hubEntitlementRevalidation.js";
import { createHubSessionStatusChecker } from "./hubSessionStatus.js";

const router = express.Router();
const MAX_SKEW_MS = 5 * 60 * 1000;

function canonicalMessage(req, timestamp) {
  const pathname = new URL(req.originalUrl, "http://v79.internal").pathname;
  const body = ["GET", "HEAD"].includes(req.method.toUpperCase())
    ? ""
    : (req.rawBody?.toString("utf8") || JSON.stringify(req.body ?? {}));
  const bodyHash = crypto.createHash("sha256").update(body).digest("hex");
  return [req.method.toUpperCase(), pathname, String(timestamp), bodyHash].join("\n");
}

function safeEqualHex(a, b) {
  try {
    const left = Buffer.from(String(a), "hex");
    const right = Buffer.from(String(b), "hex");
    return left.length === right.length && crypto.timingSafeEqual(left, right);
  } catch {
    return false;
  }
}

function verifySignedPlatformRequest(req, res, next, secret) {
  const timestamp = req.get("x-v79-timestamp");
  const signature = req.get("x-v79-signature");
  const serviceId = req.get("x-v79-service-id");

  if (secret.length < 32) {
    return res.status(503).json({ error: "V79 platform integration is not configured." });
  }
  if (serviceId !== "v79-hub" || !timestamp || !signature) {
    return res.status(401).json({ error: "Invalid V79 platform credentials." });
  }

  const when = Number(timestamp);
  if (!Number.isFinite(when) || Math.abs(Date.now() - when) > MAX_SKEW_MS) {
    return res.status(401).json({ error: "Expired V79 platform request." });
  }

  const expected = crypto
    .createHmac("sha256", secret)
    .update(canonicalMessage(req, timestamp))
    .digest("hex");

  if (!/^[a-fA-F0-9]{64}$/.test(signature) || !safeEqualHex(expected, signature)) {
    return res.status(401).json({ error: "Invalid V79 platform signature." });
  }
  next();
}

// A dedicated key is required for rename delivery; never fall back to the broad
// platform key or the launch credential. Disabled until explicitly configured.
router.post("/organization/name/sync", (req,res,next) => {
  if (!Buffer.isBuffer(req.rawBody)) return res.status(400).json({error:"Exact signed request body required"});
  return verifySignedPlatformRequest(req,res,next,String(process.env.V79_ORG_NAME_TIQ_SECRET || ""));
},
  createOrganizationNameSyncHandler(db));
// Dedicated confidential pricing route, before the broad platform middleware.
// Disabled until a separate pricing secret and exact owner mapping are configured.
router.post("/private-pricing/rates", createPrivatePricingHandler({
  db,
  secret: String(process.env.V79_PRIVATE_PRICING_SECRET || ""),
  ownerOrganizationId: String(process.env.V79_PRIVATE_PRICING_ORG_ID || ""),
  ownerHubUserId: String(process.env.V79_PRIVATE_PRICING_OWNER_ID || ""),
  labourReceiptSecret: String(process.env.V79_ACTUAL_LABOUR_RECEIPT_SECRET || ""),
}));
// Search has a separate credential and grants no platform mutation authority.
const searchEnabled=process.env.V79_TIQUET_SESSION_BINDING_ENABLED==="1"&&process.env.V79_ENTITLEMENT_RECHECK_ENABLED==="1"&&
  String(process.env.V79_TIQ_WORKSPACE_SEARCH_SECRET||"").length>=32;
router.post("/workspace-search",createWorkspaceSearch({
  db,secret:String(process.env.V79_TIQ_WORKSPACE_SEARCH_SECRET||""),
  checkEntitlement:searchEnabled?createHubEntitlementChecker({product:"tiquet",hubUrl:process.env.V79_HUB_INTERNAL_URL,secret:process.env.V79_TIQUET_LAUNCH_SECRET}):null,
  checkSession:searchEnabled?createHubSessionStatusChecker({hubUrl:process.env.V79_HUB_INTERNAL_URL,secret:process.env.V79_TIQUET_LAUNCH_SECRET}):null
}));
router.use((req,res,next) =>
  verifySignedPlatformRequest(req,res,next,String(process.env.V79_PLATFORM_SHARED_SECRET || "")));

router.post("/provision", async (req, res) => {
  const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
  const organization = body.organization && typeof body.organization === "object" && !Array.isArray(body.organization)
    ? body.organization : {};
  const user = body.user && typeof body.user === "object" && !Array.isArray(body.user) ? body.user : {};
  const organizationId = String(organization.id || "").trim();
  const organizationName = String(organization.name || "").trim();
  const organizationSlug = String(organization.slug || "").trim();
  const hubUserId = String(user.id || "").trim();
  const email = String(user.email || "").trim().toLowerCase();
  const name = String(user.name || email.split("@")[0] || "").trim();

  if (
    body.role !== "owner" ||
    !/^[A-Za-z0-9._:@-]{8,180}$/.test(organizationId) ||
    organizationName.length < 1 || organizationName.length > 180 ||
    !/^[a-z0-9][a-z0-9-]{0,99}$/.test(organizationSlug) ||
    !/^[A-Za-z0-9._:@-]{8,180}$/.test(hubUserId) ||
    !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) ||
    name.length < 1 || name.length > 180
  ) {
    return res.status(400).json({ error: "Invalid Tiquet provisioning request." });
  }

  try {
    const local = await provisionHubIdentity({
      organization: { id: organizationId, name: organizationName, slug: organizationSlug },
      user: { id: hubUserId, email, name },
      role: "owner",
      plan: body.plan || "hub",
      entitlement: { product: "tiquet", enabled: true, access: "owner" },
    });

    if (local.hubOrganizationId !== organizationId || local.hubUserId !== hubUserId) {
      throw new Error("Tiquet provisioned identity mismatch.");
    }

    res.setHeader("Cache-Control", "no-store");
    return res.json({
      provisioned: true,
      organizationId,
      ownerHubUserId: hubUserId,
      accountId: local.accountId,
      userId: local.userId,
    });
  } catch (error) {
    console.warn("[platform] Tiquet provisioning denied:", error?.message || error);
    return res.status(409).json({ error: "Tiquet workspace provisioning could not be completed." });
  }
});

router.post("/members/provision", async (req, res) => {
  const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
  const organization = body.organization && typeof body.organization === "object" && !Array.isArray(body.organization)
    ? body.organization : {};
  const user = body.user && typeof body.user === "object" && !Array.isArray(body.user) ? body.user : {};
  const organizationId = String(organization.id || "").trim();
  const organizationName = String(organization.name || "").trim();
  const organizationSlug = String(organization.slug || "").trim();
  const hubUserId = String(user.id || "").trim();
  const email = String(user.email || "").trim().toLowerCase();
  const name = String(user.name || email.split("@")[0] || "").trim();
  const role = String(body.role || "").trim();

  if (
    !hubTeamRoles.includes(role) ||
    !/^[A-Za-z0-9._:@-]{8,180}$/.test(organizationId) ||
    organizationName.length < 1 || organizationName.length > 180 ||
    !/^[a-z0-9][a-z0-9-]{0,99}$/.test(organizationSlug) ||
    !/^[A-Za-z0-9._:@-]{8,180}$/.test(hubUserId) ||
    !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) ||
    name.length < 1 || name.length > 180
  ) {
    return res.status(400).json({ error: "Invalid Tiquet team provisioning request." });
  }

  try {
    const local = await provisionHubIdentity({
      organization: { id: organizationId, name: organizationName, slug: organizationSlug },
      user: { id: hubUserId, email, name },
      role,
      plan: body.plan || "hub",
      entitlement: { product: "tiquet", enabled: true, access: "team" },
    });

    if (
      local.hubOrganizationId !== organizationId ||
      local.hubUserId !== hubUserId ||
      local.role !== "Member" ||
      !Array.isArray(local.permissions)
    ) {
      throw new Error("Tiquet team identity mismatch.");
    }

    res.setHeader("Cache-Control", "no-store");
    return res.json({
      provisioned: true,
      organizationId,
      hubUserId,
      accountId: local.accountId,
      userId: local.userId,
      localRole: local.role,
      permissions: local.permissions,
    });
  } catch (error) {
    console.warn("[platform] Tiquet team provisioning denied:", error?.message || error);
    return res.status(409).json({ error: "Tiquet team workspace provisioning could not be completed." });
  }
});

router.post("/members/deprovision", async (req, res) => {
  const body = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : {};
  const organizationId = String(body.organizationId || "").trim();
  const user = body.user && typeof body.user === "object" && !Array.isArray(body.user) ? body.user : {};
  const hubUserId = String(user.id || "").trim();

  if (
    !/^[A-Za-z0-9._:@-]{8,180}$/.test(organizationId) ||
    !/^[A-Za-z0-9._:@-]{8,180}$/.test(hubUserId)
  ) {
    return res.status(400).json({ error: "Invalid Tiquet team deprovisioning request." });
  }

  try {
    const account = await db.prepare(
      "SELECT id FROM accounts WHERE hub_organization_id = ? LIMIT 1"
    ).get(organizationId);
    if (!account) {
      return res.status(409).json({ error: "Tiquet workspace is not provisioned." });
    }

    const member = await db.prepare(
      "SELECT id, role, oauth_provider, hub_user_id FROM users WHERE account_id = ? AND hub_user_id = ? LIMIT 1"
    ).get(account.id, hubUserId);

    if (!member) {
      res.setHeader("Cache-Control", "no-store");
      return res.json({ deprovisioned: true, organizationId, hubUserId, alreadyAbsent: true });
    }
    if (member.role === "Admin") {
      return res.status(409).json({ error: "Tiquet owner/admin identity cannot be deprovisioned through the Hub team endpoint." });
    }
    if (member.oauth_provider !== "v79-hub" || member.hub_user_id !== hubUserId) {
      return res.status(409).json({ error: "Tiquet member is not a Hub-managed team identity." });
    }

    await db.prepare(
      "DELETE FROM users WHERE id = ? AND account_id = ? AND hub_user_id = ? AND role <> 'Admin'"
    ).run(member.id, account.id, hubUserId);

    res.setHeader("Cache-Control", "no-store");
    return res.json({ deprovisioned: true, organizationId, hubUserId, userId: member.id });
  } catch (error) {
    console.warn("[platform] Tiquet team deprovisioning denied:", error?.message || error);
    return res.status(409).json({ error: "Tiquet team member could not be deprovisioned." });
  }
});

router.get("/summary/:accountId", async (req, res) => {
  const accountId = String(req.params.accountId || "").trim();
  if (!/^[A-Za-z0-9._:@-]{1,180}$/.test(accountId)) {
    return res.status(400).json({ error: "Invalid account identifier." });
  }

  try {
    const account = await db.prepare(
      "SELECT id, name, status, plan, createdAt, hub_organization_id FROM accounts WHERE hub_organization_id = ? LIMIT 2"
    ).all(accountId);
    // The signed Hub subject belongs exclusively to the Hub organisation namespace.
    // Never resolve a native account ID as an alternative organisation identifier.
    if (account.length > 1) return res.status(409).json({ error: "Tiquet workspace mapping requires reconciliation." });
    const mappedAccount = account[0];
    if (!mappedAccount || mappedAccount.hub_organization_id !== accountId) return res.status(404).json({ error: "Tiquet account not found." });
    const resolvedAccountId = mappedAccount.id;

    const [clientsRow, jobsRow, statusRows, teamRow, unreadRow] = await Promise.all([
      db.prepare("SELECT COUNT(*) AS count FROM clients WHERE account_id = ?").get(resolvedAccountId),
      db.prepare("SELECT COUNT(*) AS count FROM jobs WHERE account_id = ?").get(resolvedAccountId),
      db.prepare("SELECT status, COUNT(*) AS count FROM jobs WHERE account_id = ? GROUP BY status ORDER BY status").all(resolvedAccountId),
      db.prepare("SELECT COUNT(*) AS count FROM users WHERE account_id = ?").get(resolvedAccountId),
      db.prepare("SELECT COUNT(*) AS count FROM notifications WHERE account_id = ? AND isRead = 0").get(resolvedAccountId),
    ]);

    const amountRow = await db.prepare(
      "SELECT COALESCE(SUM(amount), 0) AS total FROM jobs WHERE account_id = ? AND amount IS NOT NULL"
    ).get(resolvedAccountId);

    const settlement = await readSettlementDashboard(db,resolvedAccountId).catch(()=>({version:1,status:"unavailable",jobCount:null,classifiedCount:null,reconciliationCount:null,currencies:null}));
    res.setHeader("Cache-Control","no-store");
    res.json({
      product: "tiquet",
      subjectId: mappedAccount.id,
      organizationId: mappedAccount.hub_organization_id,
      account: {
        name: mappedAccount.name,
        status: mappedAccount.status || "active",
        plan: mappedAccount.plan || "trial",
        createdAt: mappedAccount.createdAt || null,
      },
      metrics: {
        clients: Number(clientsRow?.count || 0),
        jobs: Number(jobsRow?.count || 0),
        teamMembers: Number(teamRow?.count || 0),
        unreadNotifications: Number(unreadRow?.count || 0),
        jobValueTotal: Number(amountRow?.total || 0),
        settlement,
        jobsByStatus: Object.fromEntries((statusRows || []).map(row => [String(row.status), Number(row.count || 0)])),
      },
      generatedAt: new Date().toISOString(),
    });
  } catch (error) {
    console.error("[platform] summary failed:", error?.message || error);
    res.status(500).json({ error: "Unable to build Tiquet platform summary." });
  }
});


function validAccountId(value) {
  return /^[A-Za-z0-9._:@-]{1,180}$/.test(String(value || "").trim());
}

router.get("/admin/stats", async (_req, res) => {
  try {
    const [accounts, active, suspended, users, jobs, activeSubs, trialSubs, canceledSubs, new30] = await Promise.all([
      db.prepare("SELECT COUNT(*) AS c FROM accounts").get(),
      db.prepare("SELECT COUNT(*) AS c FROM accounts WHERE status = 'active'").get(),
      db.prepare("SELECT COUNT(*) AS c FROM accounts WHERE status = 'suspended'").get(),
      db.prepare("SELECT COUNT(*) AS c FROM users").get(),
      db.prepare("SELECT COUNT(*) AS c FROM jobs").get(),
      db.prepare("SELECT COUNT(*) AS c FROM subscriptions WHERE status = 'active'").get(),
      db.prepare("SELECT COUNT(*) AS c FROM subscriptions WHERE status = 'trialing'").get(),
      db.prepare("SELECT COUNT(*) AS c FROM subscriptions WHERE status = 'canceled'").get(),
      db.prepare("SELECT COUNT(*) AS c FROM accounts WHERE createdAt >= ?").get(new Date(Date.now() - 30 * 86400000).toISOString()),
    ]);

    const planPrices = { starter: 29, pro: 79, enterprise: 199, trial: 0 };
    const plans = await db.prepare("SELECT plan, COUNT(*) AS c FROM subscriptions WHERE status = 'active' GROUP BY plan").all();
    const mrr = (plans || []).reduce((sum, row) => sum + (planPrices[row.plan] || 0) * Number(row.c || 0), 0);

    res.json({
      totalAccounts: Number(accounts?.c || 0),
      activeAccounts: Number(active?.c || 0),
      suspendedAccounts: Number(suspended?.c || 0),
      totalUsers: Number(users?.c || 0),
      totalJobs: Number(jobs?.c || 0),
      activeSubscriptions: Number(activeSubs?.c || 0),
      trialSubscriptions: Number(trialSubs?.c || 0),
      canceledSubscriptions: Number(canceledSubs?.c || 0),
      estimatedMrrUsd: mrr,
      newAccounts30d: Number(new30?.c || 0),
      generatedAt: new Date().toISOString(),
    });
  } catch (error) {
    console.error("[platform-admin] stats failed:", error?.message || error);
    res.status(500).json({ error: "Unable to build Tiquet platform statistics." });
  }
});

router.get("/admin/accounts", async (_req, res) => {
  try {
    const accounts = await db.prepare(
      "SELECT id, name, status, plan, createdAt, suspendedAt, hub_organization_id FROM accounts ORDER BY createdAt DESC"
    ).all();

    const rows = await Promise.all((accounts || []).map(async account => {
      const [subscription, users, jobs] = await Promise.all([
        db.prepare("SELECT status, plan, current_period_end, createdAt FROM subscriptions WHERE account_id = ? ORDER BY createdAt DESC LIMIT 1").get(account.id),
        db.prepare("SELECT COUNT(*) AS c FROM users WHERE account_id = ?").get(account.id),
        db.prepare("SELECT COUNT(*) AS c FROM jobs WHERE account_id = ?").get(account.id),
      ]);
      return {
        id: account.id,
        name: account.name,
        status: account.status || "active",
        plan: account.plan || subscription?.plan || "trial",
        createdAt: account.createdAt || null,
        suspendedAt: account.suspendedAt || null,
        hubOrganizationId: account.hub_organization_id || null,
        userCount: Number(users?.c || 0),
        jobCount: Number(jobs?.c || 0),
        subscription: subscription ? {
          status: subscription.status || null,
          plan: subscription.plan || null,
          currentPeriodEnd: subscription.current_period_end || null,
        } : null,
      };
    }));

    res.json(rows);
  } catch (error) {
    console.error("[platform-admin] accounts failed:", error?.message || error);
    res.status(500).json({ error: "Unable to list Tiquet platform accounts." });
  }
});

router.put("/admin/accounts/:id/suspend", async (req, res) => {
  const id=String(req.params.id || "").trim();
  if (!validAccountId(id)) return res.status(400).json({ error: "Invalid account identifier." });
  if (id === "default_account") return res.status(403).json({ error: "The default account cannot be suspended." });
  try {
    const result=await db.prepare("UPDATE accounts SET status = 'suspended', suspendedAt = ? WHERE id = ?").run(new Date().toISOString(), id);
    if (!result?.changes) return res.status(404).json({ error: "Account not found." });
    res.json({ success:true, status:"suspended" });
  } catch (error) {
    console.error("[platform-admin] suspend failed:", error?.message || error);
    res.status(500).json({ error: "Unable to suspend Tiquet account." });
  }
});

router.put("/admin/accounts/:id/unsuspend", async (req, res) => {
  const id=String(req.params.id || "").trim();
  if (!validAccountId(id)) return res.status(400).json({ error: "Invalid account identifier." });
  try {
    const result=await db.prepare("UPDATE accounts SET status = 'active', suspendedAt = NULL WHERE id = ?").run(id);
    if (!result?.changes) return res.status(404).json({ error: "Account not found." });
    res.json({ success:true, status:"active" });
  } catch (error) {
    console.error("[platform-admin] unsuspend failed:", error?.message || error);
    res.status(500).json({ error: "Unable to unsuspend Tiquet account." });
  }
});

router.put("/admin/accounts/:id/plan/:plan", async (req, res) => {
  const id=String(req.params.id || "").trim();
  const plan=String(req.params.plan || "").trim().toLowerCase();
  if (!validAccountId(id)) return res.status(400).json({ error: "Invalid account identifier." });
  if (!["trial","starter","pro","enterprise"].includes(plan)) return res.status(400).json({ error: "Invalid plan." });
  try {
    const result=await db.prepare("UPDATE accounts SET plan = ? WHERE id = ?").run(plan, id);
    if (!result?.changes) return res.status(404).json({ error: "Account not found." });
    await db.prepare("UPDATE subscriptions SET plan = ? WHERE account_id = ?").run(plan, id);
    res.json({ success:true, plan });
  } catch (error) {
    console.error("[platform-admin] plan change failed:", error?.message || error);
    res.status(500).json({ error: "Unable to change Tiquet plan." });
  }
});

// Minimal signed proof of the exact accepted conversion in the configured intake account.
router.get("/conversion-proof/:organizationId/:jobId/:acceptanceDigest",async(req,res)=>{
 res.setHeader("Cache-Control","no-store");
 const {organizationId,jobId,acceptanceDigest}=req.params;
 if(!validAccountId(organizationId)||!validAccountId(jobId)||! /^[a-f0-9]{64}$/.test(acceptanceDigest)||req.originalUrl.includes("?"))return res.sendStatus(404);
 try{
  const rows=await db.prepare("SELECT r.event_id,r.created_at,r.payload_fingerprint,r.commitment_id,r.commitment_digest,r.customer_organization_id FROM website_conversion_receipts r JOIN accounts a ON a.id=r.account_id JOIN jobs j ON j.id=r.job_id AND j.account_id=r.account_id AND j.intakeEventId=r.event_id AND j.clientId=r.client_id JOIN clients c ON c.id=r.client_id AND c.account_id=r.account_id WHERE r.account_id=? AND a.hub_organization_id=? AND a.status='active' AND r.job_id=? AND r.acceptance_reference_digest=? AND r.payload_fingerprint IS NOT NULL AND j.status<>'cancelled' LIMIT 2").all(process.env.INTAKE_ACCOUNT_ID||"default_account",organizationId,jobId,acceptanceDigest);
  if(rows.length!==1)return res.sendStatus(404);
  const v=rows[0];return res.json({organizationId,jobId,acceptanceDigest,eventId:v.event_id,payloadFingerprint:v.payload_fingerprint,recordedAt:v.created_at,...(v.commitment_id?{commitmentId:v.commitment_id,commitmentDigest:v.commitment_digest,customerOrganizationId:v.customer_organization_id}:{})});
 }catch{return res.sendStatus(503);}
});
export default router;
