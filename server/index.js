import {moneyMinor,submitDelivery,acceptDelivery,prepareInvoiceDraft,approveInvoiceDraft,assertInvoiceApproved} from "./jobCommercialLifecycle.js";
import {paymentPosition,proposePaymentAdjustment,approvePaymentAdjustment,resolveTiquetFinanceReview} from "./paymentReconciliation.js";
import {assertLinkedFinanceOwner} from "./financeOwner.js";
import { isApprovedWebsiteConversion } from "./websiteIntakeContract.js";
import { createTiquetAuthentication } from "./hubAwareAuthentication.js";
import { invoiceReference, invoiceRecipient, validateInvoice, renderInvoicePdf } from "./invoiceDocuments.js";
import { normalizeInvoiceCopyEmail, invoiceBccForWorkspace, parseDueDate } from "./billingOptions.js";
import { websiteTicketReference, isWebsiteEvent, validateContactOutcome, submitConfirmedCustomerToWebsite } from "./websiteCustomerWorkflow.js";
import { createWebsiteAcknowledgementService } from "./websiteAckWorker.js";
import { revokeSignedRequestTokens, isSignedSessionRevoked, tokenFingerprint } from "./tokenRevocation.js";
import { createSentinelIngestRouter, sentinelConfigFromEnv, SENTINEL_PATH } from "./sentinelIngress.js";
import { createHubHelpRouter, HUB_HELP_PATH } from "./hubHelpSupport.js";
import { createSentinelHubServiceChecker } from "./sentinelHubServiceChecker.js";
import { createSentinelNocApproverChecker } from "./sentinelNocApproverChecker.js";
import { readPrivateMachineSecret } from "./sentinelMachineSecretFile.js";
import { createAgentReplyDraft, listAgentReplyDrafts } from "./agentReplyDrafts.js";
import { authorizeTiquetStaffSocket, revalidateTiquetStaffSocket } from "./tiquetSocketAccess.js";
import { revalidateTiquetPortalSocket } from "./tiquetPortalSocketAccess.js";
import { isStalledSocketRevalidation } from "./tiquetSocketHeartbeatGuard.js";
import { createHubEntitlementChecker } from "./hubEntitlementRevalidation.js";
import { createHubSessionStatusChecker } from "./hubSessionStatus.js";
import { resolveOwnedJobFile, resolveJobFolder } from "./jobFileBoundary.js";
import 'dotenv/config';
import express from "express";
import cors from "cors";
import http from "http";
import { WebSocketServer } from "ws";
import db, { dbDir, seedDefaultTemplatesForAccount } from "./db.js";
import { sendPortalLink, sendStatusUpdate, sendTemplated, renderEmailFromPlainTemplate, sendPasswordReset, sendUserInvite, sendInvoiceDocument, sendWebsiteTicketAcknowledgement } from "./email.js";
import { registerOAuthRoutes } from "./oauth.js";
import { v4 as uuidv4 } from "uuid";
import jwt from "jsonwebtoken";
import bcrypt from "bcryptjs";
import speakeasy from "speakeasy";
import qrcode from "qrcode";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import compression from "compression";
import path from "path";
import { fileURLToPath } from "url";
import fs from "fs";
import crypto from "crypto";
import multer from "multer";
import { registerStripeRoutes } from "./stripe.js";
import { registerHealthCheck } from "./healthcheck.js";
import { sendPaidEvent, sendPaymentEvent, generateEventId } from "./gatewayClient.js";
import {queueTiquetPlanningApproval} from "./tiquetPlanningOutbox.js";
import {sweepTiquetPlanning} from "./tiquetPlanningSweep.js";
import {sweepTiquetFinanceReview} from "./tiquetFinanceReviewGateway.js";
import {queueTiquetPlanningClosure,sweepTiquetPlanningClosure} from "./tiquetPlanningClosure.js";
import {proxyPlanningFiles,PlanningFileProxyError} from "./tiquetPlanningFilesProxy.js";
import {depositTerms,setReviewDepositPolicy,setQuoteDepositPolicy,DepositPolicyError,planningEligibleOnQuoteApproval} from "./tiquetDepositPolicy.js";
import {safeCallbackSecret,parsePlanningCallback,applyTiquetReviewCallback,ReviewCallbackError} from "./tiquetReviewCallback.js";
import { logger } from "./logger.js";
import platformRoutes from "./platform.js";
import { createTiquetBillingReturnToken, createTiquetInvoiceOrder, getTiquetBillingCapabilities, getTiquetOrderStatus, tiquetBillingConfigured, verifyTiquetBillingReturnToken } from "./billingClient.js";
import { queuePlatformEvent, startPlatformEventPump } from "./platformEvents.js";
import { consumeHubLaunchTicket, hubPublicUrl } from "./hubAccess.js";
import { provisionHubIdentity } from "./hubProvisioning.js";
import { sanitizeString, sanitizeObject, isValidEmail, isValidUUID, isNonEmptyString, secureFilePath, validatePassword, badRequest } from "./security.js";
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const app = express();

// This app always sits behind a reverse proxy (Nginx Proxy Manager) in
// production. Without this, req.ip resolves to NPM's internal container IP
// for every request — meaning every user shares one rate-limit bucket
// (so one noisy client can lock everyone else out of login) and every
// audit-log entry records the wrong IP. `1` = trust exactly one hop
// (the proxy directly in front of this container), which is correct for
// this topology and avoids the security risk of trusting arbitrary
// client-supplied X-Forwarded-For values.
app.set('trust proxy', 1);
const isProduction = process.env.NODE_ENV === "production";
const PRIMARY_PORT = 3000;
const SECONDARY_PORT = process.env.PORT && parseInt(process.env.PORT, 10) !== 3000 && parseInt(process.env.PORT, 10) !== 8080 ? parseInt(process.env.PORT, 10) : 3050;
registerHealthCheck(app);

// JWT secrets: strongly prefer an explicit JWT_SECRET / SUPER_ADMIN_JWT_SECRET
// in the environment (documented in env.example). If one isn't set in
// production, DO NOT crash the process — a crash-looping container is
// unreachable from the reverse proxy and just presents as a permanent 502
// with no useful error visible outside `docker logs`. Instead, generate a
// strong random secret once and persist it next to the database (inside the
// same Docker volume, so it survives restarts/redeploys) so sessions stay
// valid across restarts even if the operator forgot to set one explicitly.
function loadOrCreatePersistedSecret(envValue, filename, label) {
  if (envValue) return envValue;
  const secretPath = path.join(dbDir, filename);
  try {
    if (fs.existsSync(secretPath)) {
      return fs.readFileSync(secretPath, "utf8").trim();
    }
    const generated = crypto.randomBytes(64).toString("hex");
    fs.writeFileSync(secretPath, generated, {
      mode: 0o600
    });
    console.warn(`[WARN] ${label} was not set — generated and persisted a random one at ${secretPath}. ` + `Set ${label} explicitly in your .env for a fully reproducible deploy (see env.example).`);
    return generated;
  } catch (e) {
    // If we can't even persist a generated secret (e.g. read-only volume),
    // that's a real configuration problem worth failing loudly on rather
    // than silently issuing a secret that changes every restart and logs
    // everyone out.
    console.error(`[FATAL] ${label} not set and could not persist a generated one at ${secretPath}: ${e.message}`);
    process.exit(1);
  }
}
const JWT_SECRET = isProduction ? loadOrCreatePersistedSecret(process.env.JWT_SECRET, ".jwt_secret", "JWT_SECRET") : process.env.JWT_SECRET || 'dev_jwt_secret_v79_tickit';
const SA_JWT_SECRET = isProduction ? loadOrCreatePersistedSecret(process.env.SUPER_ADMIN_JWT_SECRET, ".sa_jwt_secret", "SUPER_ADMIN_JWT_SECRET") : process.env.SUPER_ADMIN_JWT_SECRET || 'dev_sa_jwt_secret_v79_tickit';

const DATA_ENCRYPTION_SECRET = process.env.TIQUET_DATA_ENCRYPTION_KEY || JWT_SECRET;
const DATA_ENCRYPTION_KEY = crypto.createHash("sha256").update(DATA_ENCRYPTION_SECRET).digest();

function encryptSensitive(value) {
  if (!value) return value;
  if (String(value).startsWith("enc:v1:")) return value;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", DATA_ENCRYPTION_KEY, iv);
  const ciphertext = Buffer.concat([cipher.update(String(value), "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `enc:v1:${iv.toString("base64url")}:${tag.toString("base64url")}:${ciphertext.toString("base64url")}`;
}

function decryptSensitive(value) {
  if (!value || !String(value).startsWith("enc:v1:")) return value;
  const parts = String(value).split(":");
  if (parts.length !== 5) throw new Error("Invalid encrypted value");
  const iv = Buffer.from(parts[2], "base64url");
  const tag = Buffer.from(parts[3], "base64url");
  const ciphertext = Buffer.from(parts[4], "base64url");
  const decipher = crypto.createDecipheriv("aes-256-gcm", DATA_ENCRYPTION_KEY, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}

// ── Real-time chat: WebSocket job-room registry ───────────────────────────
// Maps jobId -> Set of live ws connections subscribed to that job's chat.
// Populated in the wss "connection" handler set up near the bottom of this
// file (after both http.createServer and WebSocketServer exist), but the
// helpers live here so the REST message routes above can call them.
const jobSubscribers = new Map();
function subscribeToJob(jobId, ws) {
  if (!jobSubscribers.has(jobId)) jobSubscribers.set(jobId, new Set());
  jobSubscribers.get(jobId).add(ws);
}
function unsubscribeFromJob(jobId, ws) {
  const set = jobSubscribers.get(jobId);
  if (!set) return;
  set.delete(ws);
  if (set.size === 0) jobSubscribers.delete(jobId);
}
function broadcastToJob(jobId, payload) {
  const set = jobSubscribers.get(jobId);
  if (!set || set.size === 0) return;
  const data = JSON.stringify(payload);
  for (const client of set) {
    if (client.readyState === client.OPEN) {
      client.send(data);
    }
  }
}

// ── Security Middleware ───────────────────────────────────────────────────

app.use(helmet({
  frameguard: { action: "sameorigin" },
  referrerPolicy: { policy: "strict-origin-when-cross-origin" },
  contentSecurityPolicy: isProduction ? {
    directives: {
      defaultSrc: ["'self'"],
      baseUri: ["'self'"],
      objectSrc: ["'none'"],
      frameAncestors: ["'self'"],
      formAction: ["'self'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
      fontSrc: ["'self'", "data:", "https://fonts.gstatic.com"],
      imgSrc: ["'self'", "data:", "blob:", "https:"],
      connectSrc: ["'self'", "https:", "wss:", "ws:"],
      upgradeInsecureRequests: []
    }
  } : false
}));
app.use(compression());

// Lockdown CORS to allowlist in production
const defaultAllowedOrigins = [
  'http://localhost:3000',
  'http://127.0.0.1:3000',
  'http://localhost:3050',
  'http://127.0.0.1:3050',
  'https://tiquet.v79sl.com',
  'http://tiquet.v79sl.com',
  'https://v79sl.com',
  'http://v79sl.com'
];
const envOrigins = process.env.ALLOWED_ORIGINS ? process.env.ALLOWED_ORIGINS.split(',').map(o => o.trim()) : [];
const allowedOrigins = Array.from(new Set([...defaultAllowedOrigins, ...envOrigins]));

function isAllowedOrigin(origin) {
  if (!origin) return true;
  const clean = origin.trim().toLowerCase();
  if (allowedOrigins.some(o => o.toLowerCase() === clean)) return true;
  try {
    const url = new URL(origin);
    const host = url.hostname.toLowerCase();
    if (host === 'v79sl.com' || host.endsWith('.v79sl.com') || host === 'localhost' || host === '127.0.0.1') {
      return true;
    }
  } catch (_) {}
  return false;
}

app.use(cors({
  origin: (origin, callback) => {
    if (!origin || !isProduction || isAllowedOrigin(origin)) {
      callback(null, true);
    } else {
      logger.warn(`CORS non-whitelisted origin: ${origin}`);
      callback(null, false);
    }
  },
  credentials: true
}));
app.use(express.json({
  limit: '1mb',
  verify: (req, _res, body) => {
    req.rawBody = Buffer.from(body);
  }
}));

// ── Authentication Middleware (declared early — used before rate-limiter setup) ─

const checkHubSubscription = process.env.V79_ENTITLEMENT_RECHECK_ENABLED === "1"
  ? createHubEntitlementChecker({
      product: "tiquet",
      hubUrl: process.env.V79_HUB_INTERNAL_URL,
      secret: process.env.V79_TIQUET_LAUNCH_SECRET,
    })
  : null;

// OFF by default. Enable only on isolated paired Hub/Tiquet candidates.
if (process.env.V79_TIQUET_SESSION_BINDING_ENABLED === "1" && !checkHubSubscription) {
  throw new Error("Hub session binding requires active signed entitlement checks");
}
const checkHubSession = process.env.V79_TIQUET_SESSION_BINDING_ENABLED === "1"
  ? createHubSessionStatusChecker({
      hubUrl: process.env.V79_HUB_INTERNAL_URL,
      secret: process.env.V79_TIQUET_LAUNCH_SECRET,
    })
  : null;
const authenticateToken = createTiquetAuthentication({
  jwt, jwtSecret: JWT_SECRET, db, checkHubSubscription, checkHubSession,
});

// --- Admin-only middleware ---
// Several endpoints (team management, role/permission changes) must only be
// callable by an Admin of the account. `authenticateToken` only proves *who*
// the caller is — it never checked *what* they're allowed to do, so any
// authenticated teammate (any role) could previously call these routes
// directly (bypassing the UI, which only hides the buttons) and promote
// themselves to Admin, invite new users, or remove teammates. Always mount
// this AFTER authenticateToken.
//
// This looks the caller's role up fresh from the DB rather than trusting a
// `role` claim on the JWT — the login/register JWTs here only ever carry
// {id, email, account_id}, never role, and embedding one would mean a
// demoted Admin keeps admin access for the rest of their token's lifetime
// (up to 8h, or 1d after 2FA). A live lookup costs one extra query, but
// only on the handful of admin-gated routes, and matches the same
// "check current DB state, don't trust the token" pattern authenticateToken
// already uses for account suspension.
const requireAdmin = async (req, res, next) => {
  try {
    const current = await db.prepare("SELECT role FROM users WHERE id = ? AND account_id = ?").get(req.user?.id, req.accountId);
    if (!current || current.role !== 'Admin') {
      return res.status(403).json({
        error: "Forbidden: Admin access required"
      });
    }
    next();
  } catch (e) {
    res.status(500).json({
      error: "Internal Server Error"
    });
  }
};

function parsePagePermissions(value) {
  if (!value) return [];
  try {
    const parsed = typeof value === "string" ? JSON.parse(value) : value;
    return Array.isArray(parsed) ? parsed.filter(item => typeof item === "string") : [];
  } catch {
    return [];
  }
}

const requireAnyPagePermission = (...required) => async (req, res, next) => {
  try {
    const current = await db.prepare(
      "SELECT role, permissions FROM users WHERE id = ? AND account_id = ?"
    ).get(req.user?.id, req.accountId);
    if (!current) return res.status(403).json({ error: "Forbidden" });
    if (current.role === "Admin") return next();
    const granted = new Set(parsePagePermissions(current.permissions));
    if (required.some(permission => granted.has(permission))) return next();
    return res.status(403).json({ error: "Forbidden: permission required" });
  } catch (e) {
    res.status(500).json({ error: "Internal Server Error" });
  }
};

// --- Super Admin Middleware ---
const superAdminMiddleware = (req, res, next) => {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];
  if (!token) return res.status(401).json({
    error: "Unauthorized"
  });
  jwt.verify(token, SA_JWT_SECRET, (err, decoded) => {
    if (err || !decoded.isSuperAdmin) return res.status(403).json({
      error: "Forbidden: Super Admin access required"
    });
    req.superAdmin = decoded;
    next();
  });
};

// --- FILE REPOSITORY SETUP ---
const UPLOADS_ROOT = path.join(__dirname, '..', 'uploads');
if (!fs.existsSync(UPLOADS_ROOT)) fs.mkdirSync(UPLOADS_ROOT, {
  recursive: true
});

// Business logos are a deliberate, narrow exception to "no unauthenticated
// static file serving": a logo has to render in a plain <img> tag (which
// can't send an Authorization header) and, eventually, in outbound emails —
// both audiences have no JWT at all. Everything else stays behind
// /api/files/:accountId/*. Kept in its own folder, own route, own strict
// filename whitelist so this exception can't be leveraged to reach anything
// else under UPLOADS_ROOT.
const PUBLIC_LOGOS_DIR = path.join(UPLOADS_ROOT, 'public-logos');
if (!fs.existsSync(PUBLIC_LOGOS_DIR)) fs.mkdirSync(PUBLIC_LOGOS_DIR, {
  recursive: true
});

// Serve uploaded files statically ONLY IN DEVELOPMENT
if (!isProduction) {
  app.use('/uploads', express.static(UPLOADS_ROOT));
}

/**
 * SECURE FILE SERVING
 * All file access in production must go through this authenticated route.
 */
app.get('/api/files/:accountId/*', authenticateToken, requireAnyPagePermission("files"), (req, res, next) => {
  // Reserve the existing general-file endpoint for its DB-scoped handler.
  // This wildcard would otherwise treat the file ID as an account ID.
  if (req.params[0] === 'download') return next('route');
  const {
    accountId
  } = req.params;
  const relativePath = req.params[0];

  // Auth parity check: token must match requested account's files
  if (req.accountId !== accountId) {
    logger.audit('file_access_denied', {
      userId: req.user.id,
      requestedAccountId: accountId,
      actualAccountId: req.accountId
    });
    return res.status(403).json({
      error: "Access denied to this account's files"
    });
  }
  const safePath = secureFilePath(UPLOADS_ROOT, accountId, path.join(accountId, relativePath));
  if (!safePath || !fs.existsSync(safePath)) {
    return res.status(404).json({
      error: "File not found"
    });
  }

  // Security: Only allow safe file types to be served
  const ext = path.extname(safePath).toLowerCase();
  const ALLOWED_EXTS = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.csv', '.ppt', '.pptx', '.json', '.txt', '.zip', '.mp4', '.mov'];
  if (!ALLOWED_EXTS.includes(ext)) {
    return res.status(403).json({
      error: "File type not permitted"
    });
  }
  res.sendFile(safePath);
});

/**
 * Sanitize a string for use as a folder or file name component.
 */
const sanitizeForPath = str => (str || 'unknown').replace(/[^a-zA-Z0-9_\-. ]/g, '_').trim().slice(0, 60);

/**
 * Get the absolute path to a job's dedicated folder.
 * Pattern: uploads/<AccountId>/<ClientName>/<JobId>/
 */
const getJobFolder = (accountId, clientName, jobId) => {
  return path.join(UPLOADS_ROOT, sanitizeForPath(accountId), sanitizeForPath(clientName), jobId);
};

/**
 * Ensure the job's folder exists. Returns the folder path.
 */
const ensureJobFolder = (accountId, clientName, jobId) => {
  const folder = getJobFolder(accountId, clientName, jobId);
  if (!fs.existsSync(folder)) fs.mkdirSync(folder, {
    recursive: true
  });
  return folder;
};

/**
 * Append an entry to the project's audit log (project-log.json inside the job folder).
 */
const appendProjectLog = (accountId, clientName, jobId, entry) => {
  try {
    const folder = ensureJobFolder(accountId, clientName, jobId);
    const logPath = path.join(folder, 'project-log.json');
    let log = [];
    if (fs.existsSync(logPath)) {
      log = JSON.parse(fs.readFileSync(logPath, 'utf8'));
    }
    log.push({
      ...entry,
      timestamp: new Date().toISOString()
    });
    fs.writeFileSync(logPath, JSON.stringify(log, null, 2));
  } catch (e) {
    console.error('Log write error:', e.message);
  }
};

/**
 * Save/update the quote snapshot JSON inside the job folder.
 */
const saveQuoteSnapshot = (accountId, clientName, jobId, jobData) => {
  try {
    const folder = ensureJobFolder(accountId, clientName, jobId);
    fs.writeFileSync(path.join(folder, 'quote.json'), JSON.stringify(jobData, null, 2));
  } catch (e) {
    console.error('Quote snapshot error:', e.message);
  }
};
const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 200,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    error: "Too many requests from this IP, please try again after 15 minutes."
  }
});
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 15,
  // Stricter for auth
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    error: "Too many login attempts, please try again after 15 minutes."
  }
});
const uploadLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  // 30 uploads per 15 mins
  standardHeaders: true,
  legacyHeaders: false
});
const portalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many client portal requests. Please try again shortly." }
});
const portalActionLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Too many client portal actions. Please try again shortly." }
});
app.use("/api/auth", authLimiter);
app.use("/api/portal", portalLimiter);
app.use("/api/", apiLimiter);

const HUB_SESSION_TTL_MS = 30 * 60 * 1000;
const LEGACY_AUTH_ENABLED = process.env.V79_ALLOW_LEGACY_AUTH === "1";

function setHubSessionCookie(res, token) {
  const parts = [
    `tiquet_session=${encodeURIComponent(token)}`,
    "HttpOnly",
    "Path=/",
    "SameSite=Lax",
    `Max-Age=${Math.floor(HUB_SESSION_TTL_MS/1000)}`,
  ];
  if (isProduction) parts.push("Secure");
  res.setHeader("Set-Cookie", parts.join("; "));
}

function clearHubSessionCookie(res) {
  const parts = ["tiquet_session=", "HttpOnly", "Path=/", "SameSite=Lax", "Max-Age=0"];
  if (isProduction) parts.push("Secure");
  res.setHeader("Set-Cookie", parts.join("; "));
}

app.get("/api/platform/start", (_req, res) => {
  const target = new URL(hubPublicUrl());
  target.searchParams.set("return", "tiquet");
  res.redirect(302, target.toString());
});

app.get("/api/platform/launch", async (req, res) => {
  const ticket = String(req.query.ticket || "").trim();
  if (!/^[A-Za-z0-9_-]{32,180}$/.test(ticket)) return res.status(400).send("Invalid V79 Hub launch ticket.");
  try {
    const hubSession = await consumeHubLaunchTicket(ticket);
    const local = await provisionHubIdentity(hubSession);
    if (checkHubSession) {
      if (!/^[a-f0-9]{64}$/.test(String(hubSession.hubSessionId || "")) ||
          !(await checkHubSession({
            hubSessionId: hubSession.hubSessionId,
            organizationId: hubSession.organization.id,
            scopedUserId: hubSession.user.id,
          }))) throw new Error("Hub session lineage is unavailable.");
    }
    const token = jwt.sign({
      id: local.userId,
      email: local.email,
      role: local.role,
      account_id: local.accountId,
      hub_managed: true,
      hub_organization_id: hubSession.organization.id,
      ...(checkHubSession ? { hub_session_id: hubSession.hubSessionId } : {}),
    }, JWT_SECRET, { expiresIn: "30m", jwtid: uuidv4() });
    setHubSessionCookie(res, token);
    logger.audit("hub_login_success", {
      userId:local.userId,
      accountId:local.accountId,
      hubOrganizationId:hubSession.organization.id,
    });
    res.redirect(302, "/");
  } catch (error) {
    logger.warn(`[V79 Hub] Tiquet launch denied: ${error?.message || error}`);
    const target = new URL(hubPublicUrl());
    target.searchParams.set("return", "tiquet");
    target.searchParams.set("error", "launch_denied");
    res.redirect(302, target.toString());
  }
});

app.post("/api/auth/logout", async (req, res) => {
  try {
    // Durable across restarts/multiple Tiquet workers. A copied bearer token
    // and browser cookie are both revoked when present and signed/valid.
    await revokeSignedRequestTokens({ req, jwt, jwtSecret: JWT_SECRET, db });
    clearHubSessionCookie(res);
    return res.json({ ok:true });
  } catch {
    // Never claim a successful logout if the database cannot record
    // revocation. Still clear the client cookie as defense in depth.
    clearHubSessionCookie(res);
    return res.status(503).json({ ok:false, code:"SESSION_REVOCATION_UNAVAILABLE" });
  }
});

// Dedicated HMAC service endpoint: never reuse customer JWT routes. Default OFF.
const sentinelIngestConfig=sentinelConfigFromEnv();
let sentinelHubServiceChecker=null;
if(sentinelIngestConfig.enabled && process.env.V79_TIQUET_SENTINEL_HUB_CHECK_ENABLED==="1"){
  try{
    sentinelHubServiceChecker=createSentinelHubServiceChecker({
      hubUrl:process.env.V79_SENTINEL_HUB_URL || "",
      secret:process.env.V79_SENTINEL_HUB_SHARED_SECRET || "",
    });
  }catch{
    // Misconfigured service identity must never crash ordinary Tiquet functions.
    // A missing checker keeps Sentinel ingestion denied with HTTP 503.
    logger.warn("Sentinel Hub machine entitlement disabled: insecure or incomplete configuration");
  }
}
// Second independent active-human authority. Both checks must be configured,
// current and explicitly enabled; missing either keeps creation fail-closed.
let sentinelNocApproverChecker=null;
if(sentinelIngestConfig.enabled &&
   process.env.V79_TIQUET_SENTINEL_APPROVER_CHECK_ENABLED==="1"){
  try{
    sentinelNocApproverChecker=createSentinelNocApproverChecker({
      nocUrl:process.env.V79_SENTINEL_NOC_URL || "",
      secret:readPrivateMachineSecret({
        file:process.env.V79_SENTINEL_NOC_SHARED_SECRET_FILE || "",
        legacySecret:process.env.V79_SENTINEL_NOC_SHARED_SECRET || ""
      }),
    });
  }catch{
    logger.warn("Sentinel NOC human-reviewer revalidation disabled: insecure or incomplete configuration");
  }
}
app.use(SENTINEL_PATH, createSentinelIngestRouter({
  db,config:sentinelIngestConfig,authorizeService:sentinelHubServiceChecker,
  authorizeApprover:sentinelNocApproverChecker
}));
app.use("/api/platform", platformRoutes);

// FFPRO planning-ready callback: an authenticated and tenant-bound transition.
app.post("/api/gateway/ffpro/planning/ready", async (req, res) => {
  if (!safeCallbackSecret(req.get("X-FFPRO-Planning-Secret"),
      process.env.FFPRO_PLANNING_CALLBACK_SECRET))
    return res.status(401).json({error:"Unauthorised planning callback"});
  try {
    const event = parsePlanningCallback(req.body);
    const result = await applyTiquetReviewCallback({
      db, event,
      afterCommit: ({accountId,jobId,title,occurredAt}) => safeQueuePlatformEvent({
        accountId, type:"job.status_changed", subjectId:jobId,
        occurredAt, payload:{title,previousStatus:"in-progress",status:"review"}
      })
    });
    return res.status(200).json(result);
  } catch(error) {
    if(error instanceof ReviewCallbackError)
      return res.status(error.status).json({error:error.code});
    logger.error("[Tiquet Planning] Review callback failed:", error?.code || error?.name || "unknown");
    return res.status(503).json({error:"Planning callback unavailable"});
  }
});

app.use(HUB_HELP_PATH, createHubHelpRouter({db}));

// --- AUTHENTICATION ROUTES ---
if (LEGACY_AUTH_ENABLED) {
  registerOAuthRoutes(app, JWT_SECRET);
}

app.post("/api/auth/register", async (req, res) => {
  if (!LEGACY_AUTH_ENABLED) return res.status(410).json({
    error:"V79 Tiquet accounts are created and managed through V79 Hub.",
    code:"HUB_SIGNUP_REQUIRED",
    hubUrl:hubPublicUrl(),
  });
  const {
    name,
    email,
    password,
    companyName
  } = sanitizeObject(req.body);
  if (!name || !email || !password || !companyName) {
    return badRequest(res, "All fields are required");
  }
  if (!isValidEmail(email)) return badRequest(res, "Invalid email format");
  const pwError = validatePassword(password);
  if (pwError) return badRequest(res, pwError);
  try {
    const existingUser = await db.prepare("SELECT * FROM users WHERE email = ?").get(email);
    if (existingUser) return badRequest(res, "Email already exists");
    const accountId = uuidv4();
    const userId = uuidv4();
    const hashedPassword = await bcrypt.hash(password, 12); // Increased rounds for production

    const registerTx = db.transaction(async (tx) => {
      await tx.prepare("INSERT INTO accounts (id, name, createdAt) VALUES (?, ?, ?)").run(accountId, companyName, new Date().toISOString());
      await tx.prepare("INSERT INTO users (id, name, email, role, password_hash, account_id) VALUES (?, ?, ?, ?, ?, ?)").run(userId, name, email, "Admin", hashedPassword, accountId);
      await tx.prepare("INSERT INTO settings (id, name, email, account_id) VALUES (?, ?, ?, ?)").run(uuidv4(), companyName, email, accountId);
    });
    await registerTx();
    await seedDefaultTemplatesForAccount(accountId);
    logger.audit('user_registered', {
      userId,
      email,
      accountId
    });
    const token = jwt.sign({
      id: userId,
      email,
      role: "Admin",
      account_id: accountId
    }, JWT_SECRET, {
      expiresIn: '8h'
    });
    res.status(201).json({
      token,
      user: {
        id: userId,
        name,
        email,
        role: "Admin",
        account_id: accountId
      }
    });
  } catch (e) {
    logger.error(`Registration error: ${e.message}`);
    res.status(500).json({
      error: "Internal Server Error"
    });
  }
});
app.post("/api/auth/login", async (req, res) => {
  if (!LEGACY_AUTH_ENABLED) return res.status(410).json({
    error:"Sign in through V79 Hub.",
    code:"HUB_AUTH_REQUIRED",
    hubUrl:hubPublicUrl(),
  });
  const {
    email,
    password
  } = sanitizeObject(req.body);
  if (!email || !password) return badRequest(res, "Email and password required");
  try {
    const user = await db.prepare("SELECT * FROM users WHERE email = ?").get(email);
    if (!user) {
      return res.status(400).json({
        error: "Invalid credentials"
      });
    }
    if (user.oauth_provider === "v79-hub" || user.hub_user_id) {
      return res.status(410).json({
        error: "This V79 Tiquet account is managed through V79 Hub.",
        code: "HUB_AUTH_REQUIRED",
        hubUrl: hubPublicUrl()
      });
    }
    // OAuth-only users have no password — direct them to the right login method
    if (!user.password_hash) {
      const provider = user.oauth_provider;
      const hint = provider ? ` Please sign in with ${provider.charAt(0).toUpperCase() + provider.slice(1)}.` : '';
      return res.status(400).json({
        error: `This account uses social sign-in.${hint}`
      });
    }

    // --- Brute Force Protection ---
    if (user.locked_until && new Date(user.locked_until) > new Date()) {
      logger.audit('login_locked', {
        email
      });
      return res.status(423).json({
        error: "Account locked due to too many failed attempts. Try again later."
      });
    }
    const validPassword = await bcrypt.compare(password, user.password_hash);
    if (!validPassword) {
      const attempts = (user.failed_login_attempts || 0) + 1;
      let lockedUntil = null;
      if (attempts >= 10) {
        // Lock for 15 minutes after 10 fails
        lockedUntil = new Date(Date.now() + 15 * 60000).toISOString();
        logger.audit('user_locked', {
          email,
          userId: user.id
        });
      }
      await db.prepare("UPDATE users SET failed_login_attempts = ?, locked_until = ? WHERE id = ?").run(attempts, lockedUntil, user.id);
      return res.status(400).json({
        error: "Invalid credentials"
      });
    }

    // Success: Reset failed attempts
    await db.prepare("UPDATE users SET failed_login_attempts = 0, locked_until = NULL WHERE id = ?").run(user.id);
    if (user.twoFactorEnabled === 1) {
      const tempToken = jwt.sign({
        id: user.id,
        isTemp2FA: true
      }, JWT_SECRET, {
        expiresIn: '5m'
      });
      return res.json({
        requires2FA: true,
        tempToken
      });
    }
    const token = jwt.sign({
      id: user.id,
      email: user.email,
      role: user.role,
      account_id: user.account_id
    }, JWT_SECRET, {
      expiresIn: '8h'
    });
    logger.audit('login_success', {
      userId: user.id,
      email: user.email
    });

    // Strip sensitive data
    const {
      password_hash,
      twoFactorSecret,
      ...safeUser
    } = user;
    res.json({
      token,
      user: safeUser
    });
  } catch (e) {
    logger.error(`Login error: ${e.message}`);
    res.status(500).json({
      error: "Internal Server Error"
    });
  }
});
app.post("/api/auth/login/2fa", (req, res) => {
  const {
    tempToken,
    code
  } = req.body;
  if (!tempToken || !code) return res.status(400).json({
    error: "Missing token or code"
  });
  jwt.verify(tempToken, JWT_SECRET, async (err, decoded) => {
    if (err || !decoded.isTemp2FA) return res.status(403).json({
      error: "Invalid or expired temporary token"
    });
    const user = await db.prepare("SELECT * FROM users WHERE id = ?").get(decoded.id);
    if (!user || user.twoFactorEnabled !== 1 || !user.twoFactorSecret) {
      return res.status(400).json({
        error: "2FA is not properly set up for this user"
      });
    }
    const twoFactorSecret = decryptSensitive(user.twoFactorSecret);
    const verified = speakeasy.totp.verify({
      secret: twoFactorSecret,
      encoding: 'base32',
      token: code,
      window: 1
    });
    if (verified && !String(user.twoFactorSecret).startsWith("enc:v1:")) {
      await db.prepare("UPDATE users SET twoFactorSecret = ? WHERE id = ?").run(encryptSensitive(twoFactorSecret), user.id);
    }
    if (!verified) return res.status(400).json({
      error: "Invalid 2FA code"
    });
    const token = jwt.sign({
      id: user.id,
      email: user.email,
      role: user.role,
      account_id: user.account_id
    }, JWT_SECRET, {
      expiresIn: '1d'
    });
    delete user.password_hash;
    delete user.twoFactorSecret;
    res.json({
      token,
      user
    });
  });
});

// --- FORGOT PASSWORD ---
// Two-step flow: request a reset link, then submit a new password with the
// token from that link. Deliberately returns the same generic success
// message whether or not the email exists, or the account is currently
// locked — anything else would let an attacker enumerate which emails have
// accounts on this workspace.
app.post("/api/auth/forgot-password", async (req, res) => {
  const {
    email
  } = sanitizeObject(req.body);
  const genericResponse = {
    message: "If an account exists for that email, a reset link has been sent."
  };
  if (!email || !isValidEmail(email)) return res.json(genericResponse);
  try {
    const user = await db.prepare("SELECT id, email, password_hash FROM users WHERE email = ?").get(email);

    // NOTE: this used to also require `user.password_hash` to be set,
    // silently no-op'ing for an OAuth-only account (Google/Apple/Facebook
    // sign-in, no password ever set). That's a real lockout trap: an
    // account created via "Continue with Google" has no password to fall
    // back on, so if OAuth ever breaks (wrong Google Cloud Console origin,
    // a revoked app, etc.) there was *no* way back in — forgot-password
    // looked like it worked (same generic message) but silently sent
    // nothing, every time, with no error anywhere. Completing this email
    // link is just as strong a proof of account ownership as a normal
    // reset, so it's fine to let it *establish* a password for an
    // OAuth-only account, not just reset an existing one.
    if (user) {
      const rawToken = crypto.randomBytes(32).toString('hex');
      const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
      const expires = new Date(Date.now() + 30 * 60 * 1000).toISOString(); // 30 min

      await db.prepare("UPDATE users SET reset_token_hash = ?, reset_token_expires = ? WHERE id = ?").run(tokenHash, expires, user.id);
      try {
        await sendPasswordReset(user.email, rawToken);
      } catch (mailErr) {
        logger.error(`Failed to send password reset email to ${user.email}: ${mailErr.message}`);
      }
      logger.audit('password_reset_requested', {
        userId: user.id,
        email: user.email
      });
    }
    res.json(genericResponse);
  } catch (e) {
    logger.error(`Forgot-password error: ${e.message}`);
    // Still generic — don't leak internal errors through this endpoint either.
    res.json(genericResponse);
  }
});
app.post("/api/auth/reset-password", async (req, res) => {
  const {
    token,
    password
  } = sanitizeObject(req.body);
  if (!token || !password) return badRequest(res, "Token and new password are required");
  const pwError = validatePassword(password);
  if (pwError) return badRequest(res, pwError);
  try {
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const user = await db.prepare("SELECT id, email, reset_token_expires FROM users WHERE reset_token_hash = ?").get(tokenHash);
    if (!user) return res.status(400).json({
      error: "Invalid or expired reset link"
    });
    if (!user.reset_token_expires || new Date(user.reset_token_expires) < new Date()) {
      // Clear the stale token so it can't be tried again once expired.
      await db.prepare("UPDATE users SET reset_token_hash = NULL, reset_token_expires = NULL WHERE id = ?").run(user.id);
      return res.status(400).json({
        error: "Invalid or expired reset link"
      });
    }
    const hashedPassword = await bcrypt.hash(password, 12);
    await db.prepare(`
            UPDATE users
            SET password_hash = ?, reset_token_hash = NULL, reset_token_expires = NULL,
                failed_login_attempts = 0, locked_until = NULL
            WHERE id = ?
        `).run(hashedPassword, user.id);
    logger.audit('password_reset_completed', {
      userId: user.id,
      email: user.email
    });
    res.json({
      message: "Password has been reset. You can now log in."
    });
  } catch (e) {
    logger.error(`Reset-password error: ${e.message}`);
    res.status(500).json({
      error: "Internal Server Error"
    });
  }
});
app.get("/api/auth/me", authenticateToken, async (req, res) => {
  try {
    const user = await db.prepare("SELECT id, name, email, role, account_id, permissions, oauth_provider, twoFactorEnabled FROM users WHERE id = ? AND account_id = ?").get(req.user.id, req.accountId);
    if (!user) return res.status(404).json({
      error: "User not found"
    });
    res.json({ ...user, permissions: parsePagePermissions(user.permissions) });
  } catch (error) {
    res.status(500).json({
      error: isProduction ? "Internal Server Error" : error.message
    });
  }
});

// 2FA Setup endpoints
app.post("/api/auth/2fa/generate", authenticateToken, async (req, res) => {
  try {
    const secret = speakeasy.generateSecret({
      name: `V79 Tiquet (${req.user.email})`
    });
    const dataUrl = await qrcode.toDataURL(secret.otpauth_url);
    await db.prepare("UPDATE users SET twoFactorSecret = ? WHERE id = ?").run(encryptSensitive(secret.base32), req.user.id);
    res.json({
      secret: secret.base32,
      qrCode: dataUrl
    });
  } catch (error) {
    res.status(500).json({
      error: isProduction ? "Internal Server Error" : error.message
    });
  }
});
app.post("/api/auth/2fa/verify", authenticateToken, async (req, res) => {
  const {
    code
  } = req.body;
  try {
    const user = await db.prepare("SELECT twoFactorSecret FROM users WHERE id = ?").get(req.user.id);
    if (!user || !user.twoFactorSecret) return res.status(400).json({
      error: "No 2FA secret found. Generate one first."
    });
    const twoFactorSecret = decryptSensitive(user.twoFactorSecret);
    const verified = speakeasy.totp.verify({
      secret: twoFactorSecret,
      encoding: 'base32',
      token: code,
      window: 1
    });
    if (verified) {
      await db.prepare("UPDATE users SET twoFactorEnabled = 1, twoFactorSecret = ? WHERE id = ?")
        .run(encryptSensitive(twoFactorSecret), req.user.id);
      res.json({
        success: true
      });
    } else {
      res.status(400).json({
        error: "Invalid validation code"
      });
    }
  } catch (error) {
    res.status(500).json({
      error: isProduction ? "Internal Server Error" : error.message
    });
  }
});
app.post("/api/auth/2fa/disable", authenticateToken, async (req, res) => {
  try {
    await db.prepare("UPDATE users SET twoFactorEnabled = 0, twoFactorSecret = NULL WHERE id = ?").run(req.user.id);
    res.json({
      success: true
    });
  } catch (error) {
    res.status(500).json({
      error: isProduction ? "Internal Server Error" : error.message
    });
  }
});

// Helpers for nested relations
const getJobTags = async jobId => {
  return (await db.prepare("SELECT tag FROM job_tags WHERE job_id = ?").all(jobId)).map(row => row.tag);
};
const getJobActivityLogs = async jobId => {
  return await db.prepare("SELECT * FROM activity_logs WHERE job_id = ? ORDER BY timestamp ASC").all(jobId);
};
const getJobMessages = async jobId => {
  return await db.prepare("SELECT * FROM job_messages WHERE job_id = ? ORDER BY timestamp ASC").all(jobId);
};

const PORTAL_LINK_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const JOB_STATUSES = new Set(["request", "estimation", "in-progress", "review", "invoiced", "completed", "paid", "cancelled"]);


function createPortalCredential() {
  return {
    token: crypto.randomBytes(32).toString("base64url"),
    expiresAt: new Date(Date.now() + PORTAL_LINK_TTL_MS).toISOString()
  };
}

async function rotatePortalCredential(jobId, accountId) {
  const credential = createPortalCredential();
  const result = await db.prepare(
    "UPDATE jobs SET secureToken = ?, secureTokenExpires = ?, secureTokenRevokedAt = NULL WHERE id = ? AND account_id = ?"
  ).run(credential.token, credential.expiresAt, jobId, accountId);
  if (!result?.changes) return null;
  return credential;
}

async function getActivePortalJob(token) {
  const cleanToken = String(token || "").trim();
  if (!/^[A-Za-z0-9_-]{32,180}$/.test(cleanToken)) return null;
  const job = await db.prepare(
    "SELECT * FROM jobs WHERE secureToken = ? AND secureTokenRevokedAt IS NULL LIMIT 1"
  ).get(cleanToken);
  if (!job || job.status === "cancelled") return null;
  if (!job.secureTokenExpires || new Date(job.secureTokenExpires).getTime() <= Date.now()) return null;
  return job;
}

async function recordedPaymentTotal(jobId, accountId) {
  const row = await db.prepare(
    "SELECT COALESCE(SUM(amount), 0) AS total FROM payments WHERE jobId = ? AND account_id = ? AND status = 'recorded'"
  ).get(jobId, accountId);
  return Number(row?.total || 0);
}

async function paymentSummary(job) {
  const paidAmount = await recordedPaymentTotal(job.id, job.account_id);
  const totalAmount = Math.max(0, Number(job.amount || 0));
  return {
    paidAmount,
    outstandingAmount: Math.max(0, totalAmount - paidAmount),
    fullyPaid: totalAmount > 0 && paidAmount + 0.005 >= totalAmount
  };
}

async function recordVerifiedWipayPayment(job, order) {
  const transactionId = String(order?.providerTransactionId || "").trim().slice(0, 120);
  const amount = Number(order?.amount);
  if (!transactionId || !Number.isFinite(amount) || amount <= 0) {
    const error = new Error("Verified WiPay order is missing payment details.");
    error.code = "INVALID_VERIFIED_PAYMENT";
    throw error;
  }
  if (order.providerEnvironment !== "live") {
    const error = new Error("WiPay sandbox payment verified. Test payments are not posted to the Tiquet cash ledger.");
    error.code = "SANDBOX_PAYMENT_VERIFIED";
    error.status = 409;
    throw error;
  }

  const existing = await db.prepare(
    "SELECT * FROM payments WHERE account_id = ? AND jobId = ? AND reference = ? AND status = 'recorded' LIMIT 1"
  ).get(job.account_id, job.id, transactionId);
  if (existing) {
    const refreshedJob = await db.prepare("SELECT * FROM jobs WHERE id = ? AND account_id = ?").get(job.id, job.account_id);
    return { payment: existing, job: refreshedJob, summary: await paymentSummary(refreshedJob), alreadyRecorded: true };
  }

  const jobValue = Math.max(0, Number(job.amount || 0));
  if (jobValue <= 0) {
    const error = new Error("Set the invoice amount before recording a gateway payment.");
    error.code = "JOB_AMOUNT_REQUIRED";
    error.status = 409;
    throw error;
  }

  const alreadyPaid = await recordedPaymentTotal(job.id, job.account_id);
  const id = uuidv4();
  const recordedAt = new Date().toISOString();
  const receivedAt = order.paidAt || recordedAt;
  const ffproEventId = generateEventId();
  await db.prepare(`
    INSERT INTO payments
      (id, jobId, amount, method, reference, note, receivedAt, recordedAt, recordedBy, status, ffproSyncStatus, ffproEventId, account_id)
    VALUES (?, ?, ?, 'card_external', ?, ?, ?, ?, 'WiPay via V79 Billing', 'recorded', 'pending', ?, ?)
  `).run(
    id,
    job.id,
    amount,
    transactionId,
    `Verified V79 Billing order ${order.id}`,
    receivedAt,
    recordedAt,
    ffproEventId,
    job.account_id
  );

  const totalPaid = alreadyPaid + amount;
      const terms = depositTerms(job);
    const depositThreshold = terms.amount;
  if (depositThreshold > 0 && totalPaid + 0.005 >= depositThreshold && !job.depositPaid) {
    await db.prepare("UPDATE jobs SET depositPaid = 1 WHERE id = ? AND account_id = ?").run(job.id, job.account_id);
  }

  const overpayment = Math.max(0, totalPaid - jobValue);
  await db.prepare(
    "INSERT INTO activity_logs (id, job_id, action, timestamp, user, account_id) VALUES (?, ?, ?, ?, ?, ?)"
  ).run(
    uuidv4(),
    job.id,
    `WiPay payment verified: ${amount.toFixed(2)} (${transactionId})${overpayment > 0.005 ? ` — overpayment ${overpayment.toFixed(2)} requires review` : ""}`,
    recordedAt,
    "WiPay via V79 Billing",
    job.account_id
  );

  await safeQueuePlatformEvent({
    accountId: job.account_id,
    type: "payment.recorded",
    subjectId: id,
    correlationId: ffproEventId,
    occurredAt: receivedAt,
    payload: {
      jobId: job.id,
      title: job.title,
      amount,
      currency: order.currency,
      method: "card_external",
      reference: transactionId,
      provider: "wipay",
      billingOrderId: order.id,
    }
  });

  if (totalPaid + 0.005 >= jobValue && ["invoiced", "completed"].includes(job.status)) {
    await updateJobStage(job.id, "paid", job.account_id, "WiPay via V79 Billing");
  }

  triggerFfproPaymentSync(id, job.account_id).catch(err => {
    logger.error(`[FFPRO Gateway] Unexpected error syncing WiPay payment ${id}: ${err.message}`);
  });

  const payment = await db.prepare("SELECT * FROM payments WHERE id = ? AND account_id = ?").get(id, job.account_id);
  const refreshedJob = await db.prepare("SELECT * FROM jobs WHERE id = ? AND account_id = ?").get(job.id, job.account_id);
  return { payment, job: refreshedJob, summary: await paymentSummary(refreshedJob), alreadyRecorded: false, overpayment };
}

async function safeQueuePlatformEvent(event) {
  try {
    return await queuePlatformEvent(event);
  } catch (error) {
    logger.warn(`[V79 Hub Events] Could not queue ${event?.type || "event"}: ${error?.message || error}`);
    return null;
  }
}

const createNotification = async ({
  userId,
  title,
  message,
  type,
  accountId
}) => {
  try {
    await db.prepare(`
            INSERT INTO notifications (id, user_id, title, message, type, createdAt, account_id, isRead)
            VALUES (?, ?, ?, ?, ?, ?, ?, 0)
        `).run(uuidv4(), userId, title, message, type, new Date().toISOString(), accountId);
  } catch (e) {
    console.error("Failed to create notification:", e.message);
  }
};

/**
 * Advanced Stage Transition Helper
 * Logs current timer, starts new timer, handles auto-assignment and notifications.
 */
const updateJobStage = async (id, newStatus, accountId, userName = "System") => {
  const job = await db.prepare("SELECT * FROM jobs WHERE id = ? AND account_id = ?").get(id, accountId);
  if (!job) return null;
  if (job.status === "cancelled" && newStatus !== "cancelled") {
    const error = new Error("Use Reopen Ticket to restore a cancelled job.");
    error.statusCode = 409;
    throw error;
  }

  // For explicitly governed quotes, no staff transition can substitute for
  // a qualifying deposit and durable FFPRO planning acknowledgement.
  if(["request","estimation"].includes(job.status)&&
     ["review_pending","twenty_percent","waived"].includes(job.depositPolicy)&&
     !["request","estimation","cancelled"].includes(newStatus)){
    const project=await db.prepare("SELECT project_id FROM tiquet_planning_outbox WHERE account_id=? AND job_id=? AND status='sent' AND project_id IS NOT NULL").get(accountId,id);
    if(!job.quoteApproved||!planningEligibleOnQuoteApproval(job)||!project||job.financereviewstatus==="review_required")
      throw Object.assign(Error("Customer approval, deposit and FFPRO acknowledgement required."),{statusCode:409,code:"PROJECT_ACTIVATION_REQUIRED"});
  }

  if (newStatus === "paid" && job.status !== "paid" && Number(job.amount || 0) > 0) {
    const paidAmount = await recordedPaymentTotal(id, accountId);
    if (paidAmount + 0.005 < Number(job.amount || 0)) {
      const paymentError = new Error("Record the customer payment before marking this job as paid.");
      paymentError.statusCode = 409;
      paymentError.code = "PAYMENT_REQUIRED";
      throw paymentError;
    }
  }

  if (newStatus === "invoiced" && job.status === "review" &&
      ["twenty_percent","waived"].includes(job.depositPolicy)) {
    const context=await loadInvoiceContext(id,accountId);
    if(!context)throw Object.assign(Error("Job not found"),{statusCode:404});
    await assertInvoiceApproved(db,context);
  }

  if (newStatus === "invoiced" && job.status === "review" &&
      job.depositPolicy === "review_pending") {
    const err = new Error("Choose a 20% deposit or waive it before invoicing.");
    err.code = "DEPOSIT_POLICY_PENDING";
    err.statusCode = 409;
    throw err;
  }

  let timeLogs = job.timeLogs ? JSON.parse(job.timeLogs) : [];
  const now = new Date().toISOString();

  // 1. Log previous timer segment if exists
  if (job.timerStartedAt) {
    const elapsed = (new Date(now).getTime() - new Date(job.timerStartedAt).getTime()) / (1000 * 60 * 60);
    if (elapsed > 0) {
      timeLogs.push({
        id: uuidv4(),
        employeeId: job.assignedTo || "unassigned",
        startTime: job.timerStartedAt,
        endTime: now,
        status: job.status
      });
    }
  }

  // 2. Automations: Stage Assignments
  let assignedTo = job.assignedTo;
  const stageAssignments = job.stageAssignments ? JSON.parse(job.stageAssignments) : {};
  if (stageAssignments[newStatus]) {
    assignedTo = stageAssignments[newStatus];
  }

  // 3. Status-specific logic: Stop timer if finished
  const isFinished = ['completed', 'paid', 'cancelled'].includes(newStatus);
  const timerStartedAt = isFinished ? null : now;

  // 4. Update DB
  if (newStatus === "invoiced" && job.status === "review") {
    // Stage and durable closure event commit atomically, without fake payment.
    await db.transaction(async (tx) => {
      const update = await tx.prepare(`
        UPDATE jobs SET status = ?, timeLogs = ?, timerStartedAt = ?, assignedTo = ?
        WHERE id = ? AND account_id = ? AND status = ?
      `).run(newStatus, JSON.stringify(timeLogs), timerStartedAt,
        assignedTo, id, accountId, "review");
      if (update.changes !== 1) {
        const err = new Error("Ticket stage changed; refresh before invoicing.");
        err.statusCode = 409;
        throw err;
      }
      await queueTiquetPlanningClosure(tx,{
        jobId:id,accountId,invoicedAt:now
      });
    })();
  } else {
  await db.prepare(`
        UPDATE jobs SET 
            status = ?, 
            timeLogs = ?, 
            timerStartedAt = ?, 
            assignedTo = ?
        WHERE id = ? AND account_id = ?
    `).run(newStatus, JSON.stringify(timeLogs), timerStartedAt, assignedTo, id, accountId);
  }

  // FFPRO cash sync is payment-ledger driven. A job status transition must
  // never manufacture revenue on its own.
  const ffproCorrelationId = null;

  await safeQueuePlatformEvent({
    accountId,
    type: "job.status_changed",
    subjectId: id,
    correlationId: ffproCorrelationId,
    occurredAt: now,
    payload: { title: job.title, previousStatus: job.status, status: newStatus }
  });
  if (newStatus === 'paid' && job.status !== 'paid') {
    const settings = await db.prepare("SELECT currency FROM settings WHERE account_id = ?").get(accountId);
    await safeQueuePlatformEvent({
      accountId,
      type: "job.paid",
      subjectId: id,
      correlationId: ffproCorrelationId,
      occurredAt: now,
      payload: { title: job.title, amount: Number(job.amount || 0), currency: settings?.currency || "USD" }
    });
  }

  // 5. Activity Log
  await db.prepare("INSERT INTO activity_logs (id, job_id, action, timestamp, user, account_id) VALUES (?, ?, ?, ?, ?, ?)").run(uuidv4(), id, `Stage advanced to ${newStatus}${assignedTo !== job.assignedTo ? ` and auto-assigned to ${assignedTo}` : ''}`, now, userName, accountId);

  // 6. Notifications
  if (assignedTo) {
    const userMatch = await db.prepare("SELECT id FROM users WHERE name = ? AND account_id = ?").get(assignedTo, accountId);
    if (userMatch) {
      await createNotification({
        userId: userMatch.id,
        title: assignedTo !== job.assignedTo ? "Job Assignment Update" : "Job Status Updated",
        message: assignedTo !== job.assignedTo ? `You have been auto-assigned to "${job.title}" for stage: ${newStatus}` : `"${job.title}" is now: ${newStatus}`,
        type: assignedTo !== job.assignedTo ? "assignment" : "status_change",
        accountId
      });
    }
  }
  return {
    ...job,
    status: newStatus,
    timeLogs,
    timerStartedAt,
    assignedTo
  };
};

// Delivers (or re-delivers) a job's paid event to FFPRO2. Always reads the
// job fresh from the DB rather than trusting a passed-in object, since this
// is also called later by the retry sweep, potentially long after the
// original updateJobStage() call. Never throws — failures just leave
// ffproSyncStatus as 'pending' for the next sweep to pick up.
async function triggerFfproSync(jobId, accountId) {
  const job = await db.prepare("SELECT * FROM jobs WHERE id = ? AND account_id = ?").get(jobId, accountId);
  if (!job || job.status !== 'paid' || !job.ffproEventId) return;
  const settings = await db.prepare("SELECT currency FROM settings WHERE account_id = ?").get(accountId);
  const account = await db.prepare("SELECT hub_organization_id FROM accounts WHERE id = ?").get(accountId);
  const organizationRef = account?.hub_organization_id || accountId;
  const delivery = await sendPaidEvent(job, organizationRef, settings);
  if (delivery === 'sent') {
    await db.prepare("UPDATE jobs SET ffproSyncStatus = 'sent' WHERE id = ? AND account_id = ?").run(jobId, accountId);
  } else if (delivery === 'permanent-failure') {
    await db.prepare("UPDATE jobs SET ffproSyncStatus = 'failed' WHERE id = ? AND account_id = ?").run(jobId, accountId);
  } else if (delivery === 'disabled') {
    await db.prepare("UPDATE jobs SET ffproSyncStatus = 'disabled' WHERE id = ? AND account_id = ?").run(jobId, accountId);
  }
  // pending stays pending for the periodic retry sweep.
}

async function triggerFfproPaymentSync(paymentId, accountId) {
  const payment = await db.prepare(
    "SELECT * FROM payments WHERE id = ? AND account_id = ? AND status = 'recorded'"
  ).get(paymentId, accountId);
  if (!payment || !payment.ffproEventId) return;

  const job = await db.prepare("SELECT * FROM jobs WHERE id = ? AND account_id = ?")
    .get(payment.jobId, accountId);
  if (!job) return;

  const settings = await db.prepare("SELECT currency FROM settings WHERE account_id = ?").get(accountId);
  const account = await db.prepare("SELECT hub_organization_id FROM accounts WHERE id = ?").get(accountId);
  const organizationRef = account?.hub_organization_id || accountId;
  const delivery = await sendPaymentEvent(payment, job, organizationRef, settings);
  const nextStatus = delivery === 'sent'
    ? 'sent'
    : delivery === 'permanent-failure'
      ? 'failed'
      : delivery === 'disabled'
        ? 'disabled'
        : 'pending';
  if (nextStatus !== 'pending') {
    await db.prepare(
      "UPDATE payments SET ffproSyncStatus = ? WHERE id = ? AND account_id = ?"
    ).run(nextStatus, paymentId, accountId);
  }
}

// Periodic sweep: catches any job whose FFPRO2 delivery didn't succeed via
// the inline retries in gatewayClient.js (e.g. FFPRO2 was down for longer
// than those cover). Mirrors the existing wsHeartbeat setInterval pattern
// elsewhere in this file rather than introducing a queue/worker system.
// Independent, tenant-checked planning outbox. It remains inert until
// separately configured with the FFPRO planning URL and 32+ byte secret.
setInterval(async () => {
  try {
    await sweepTiquetPlanning({
      db,
      baseUrl: process.env.FFPRO_PLANNING_GATEWAY_URL,
      secret: process.env.FFPRO_PLANNING_GATEWAY_SECRET,
      onPlanningConfirmed: async ({accountId,jobId})=>{
        const job=await db.prepare("SELECT * FROM jobs WHERE id=? AND account_id=?").get(jobId,accountId);
        if(!job||!["request","estimation"].includes(job.status)||!job.quoteApproved||
           !planningEligibleOnQuoteApproval(job)||job.financereviewstatus==="review_required")return;
        await updateJobStage(jobId,"in-progress",accountId,"FFPRO planning confirmation");
      }
    });
  } catch (error) {
    logger.warn("[Tiquet Planning] Delivery sweep failed: " + (error?.code || error?.name || "unknown"));
  }
}, 60 * 1000);

setInterval(()=>{
  sweepTiquetFinanceReview({db,baseUrl:process.env.FFPRO_PLANNING_GATEWAY_URL,
    secret:process.env.FFPRO_PLANNING_GATEWAY_SECRET}).catch(error=>logger.warn('[Tiquet Finance Review] Delivery sweep failed',{code:error?.code||error?.name||'unknown'}));
},60*1000).unref();

setInterval(() => {
  sweepTiquetPlanningClosure({
    db,
    baseUrl:process.env.FFPRO_PLANNING_GATEWAY_URL,
    secret:process.env.FFPRO_PLANNING_GATEWAY_SECRET
  }).catch(error => logger.warn("[Tiquet Planning] Close sweep failed", {
    code:error?.code||error?.name||"unknown"
  }));
}, 60 * 1000).unref();

const FFPRO_SWEEP_INTERVAL_MS = 5 * 60 * 1000; // every 5 minutes
setInterval(async () => {
  try {
    const pending = await db.prepare("SELECT id, account_id FROM jobs WHERE ffproSyncStatus = 'pending'").all();
    for (const row of pending) {
      triggerFfproSync(row.id, row.account_id).catch(err => {
        logger.error(`[FFPRO Gateway] Sweep retry failed for legacy job ${row.id}: ${err.message}`);
      });
    }

    const pendingPayments = await db.prepare(
      "SELECT id, account_id FROM payments WHERE ffproSyncStatus = 'pending' AND status = 'recorded'"
    ).all();
    for (const row of pendingPayments) {
      triggerFfproPaymentSync(row.id, row.account_id).catch(err => {
        logger.error(`[FFPRO Gateway] Sweep retry failed for payment ${row.id}: ${err.message}`);
      });
    }
  } catch (err) {
    logger.error(`[FFPRO Gateway] Sweep query failed: ${err.message}`);
  }
}, FFPRO_SWEEP_INTERVAL_MS);

// --- API ROUTES (PROTECTED) ---

// Get all jobs
app.get("/api/jobs", authenticateToken, requireAnyPagePermission("dashboard", "jobs", "invoices", "new-request"), async (req, res) => {
  try {
    const jobs = await db.prepare("SELECT * FROM jobs WHERE account_id = ? ORDER BY createdAt DESC").all(req.accountId);
    const populatedJobs = await Promise.all(jobs.map(async job => ({
      ...job,
      tags: await getJobTags(job.id),
      activityLog: await getJobActivityLogs(job.id),
      lineItems: job.lineItems ? JSON.parse(job.lineItems) : [],
      deliverables: job.deliverables ? JSON.parse(job.deliverables) : [],
      timeLogs: job.timeLogs ? JSON.parse(job.timeLogs) : [],
      stageAssignments: job.stageAssignments ? JSON.parse(job.stageAssignments) : {}
    })));
    res.json(populatedJobs);
  } catch (error) {
    res.status(500).json({
      error: isProduction ? "Internal Server Error" : error.message
    });
  }
});

// Notifications
app.get("/api/notifications", authenticateToken, requireAnyPagePermission("dashboard", "jobs"), async (req, res) => {
  try {
    const notifications = await db.prepare("SELECT * FROM notifications WHERE (user_id = ? OR user_id IS NULL) AND account_id = ? ORDER BY createdAt DESC LIMIT 50").all(req.user.id, req.accountId);
    res.json(notifications);
  } catch (error) {
    res.status(500).json({
      error: isProduction ? "Internal Server Error" : error.message
    });
  }
});
app.put("/api/notifications/read", authenticateToken, requireAnyPagePermission("dashboard", "jobs"), async (req, res) => {
  const {
    id
  } = req.body;
  try {
    if (id) {
      await db.prepare("UPDATE notifications SET isRead = 1 WHERE id = ? AND account_id = ?").run(id, req.accountId);
    } else {
      await db.prepare("UPDATE notifications SET isRead = 1 WHERE user_id = ? AND account_id = ?").run(req.user.id, req.accountId);
    }
    res.json({
      success: true
    });
  } catch (error) {
    res.status(500).json({
      error: isProduction ? "Internal Server Error" : error.message
    });
  }
});

// Create a new job
app.post("/api/jobs", authenticateToken, requireAnyPagePermission("jobs", "new-request"), async (req, res) => {
  const {
    id: reqId,
    title,
    client,
    description,
    status,
    createdAt,
    dueDate,
    amount,
    priority,
    invoiceNotes,
    assignedTo,
    clientEmail,
    clientId,
    tags,
    activityLog,
    depositPaid,
    lineItems,
    deliverables,
    timerStartedAt,
    stageAssignments,
    timeLogs
  } = req.body;
  const id = reqId || uuidv4();
  const portalCredential = createPortalCredential();
  const secureToken = portalCredential.token;
  try {
    const requestedStatus = String(status || "request").trim();
    if (!JOB_STATUSES.has(requestedStatus)) return badRequest(res, "Invalid job status");
    if (requestedStatus === "paid") {
      return res.status(409).json({
        error: "A new job cannot start as paid. Record a payment after invoicing.",
        code: "PAYMENT_REQUIRED"
      });
    }
    if (clientId) {
      const linkedClient = await db.prepare("SELECT id FROM clients WHERE id = ? AND account_id = ?").get(clientId, req.accountId);
      if (!linkedClient) return badRequest(res, "Unknown client");
    }
    const insertJob = db.prepare(`
            INSERT INTO jobs (id, title, client, description, status, createdAt, dueDate, amount, priority, invoiceNotes, assignedTo, clientEmail, clientId, secureToken, secureTokenExpires, depositPaid, account_id, lineItems, deliverables, timerStartedAt, stageAssignments, timeLogs)
            VALUES (@id, @title, @client, @description, @status, @createdAt, @dueDate, @amount, @priority, @invoiceNotes, @assignedTo, @clientEmail, @clientId, @secureToken, @secureTokenExpires, @depositPaid, @account_id, @lineItems, @deliverables, @timerStartedAt, @stageAssignments, @timeLogs)
        `);
    await insertJob.run({
      id,
      title: title || 'Untitled Job',
      client: client || 'Unknown Client',
      description: description || null,
      status: requestedStatus,
      createdAt: createdAt || new Date().toISOString(),
      dueDate: dueDate || null,
      amount: amount !== undefined ? Number(amount) || 0 : 0,
      priority: priority || 'medium',
      invoiceNotes: invoiceNotes || null,
      assignedTo: assignedTo || null,
      clientEmail: clientEmail || null,
      clientId: clientId || null,
      secureToken,
      secureTokenExpires: portalCredential.expiresAt,
      depositPaid: 0,
      account_id: req.accountId,
      lineItems: lineItems ? JSON.stringify(lineItems) : null,
      deliverables: deliverables ? JSON.stringify(deliverables) : null,
      timerStartedAt: timerStartedAt || new Date().toISOString(),
      // Ensure timer ALWAYS starts
      stageAssignments: stageAssignments ? JSON.stringify(stageAssignments) : null,
      timeLogs: timeLogs ? typeof timeLogs === 'string' ? timeLogs : JSON.stringify(timeLogs) : "[]" // Default to empty array
    });
    if (tags && tags.length > 0) {
      const insertTag = db.prepare('INSERT INTO job_tags (job_id, tag, account_id) VALUES (?, ?, ?)');
      for (const tag of tags) {
        await insertTag.run(id, tag, req.accountId);
      }
    }
    if (activityLog && activityLog.length > 0) {
      const insertActivity = db.prepare('INSERT INTO activity_logs (id, job_id, action, timestamp, user, account_id) VALUES (@id, @job_id, @action, @timestamp, @user, @account_id)');
      for (const log of activityLog) {
        await insertActivity.run({
          ...log,
          job_id: id,
          account_id: req.accountId
        });
      }
    }

    // Link every job to a canonical client record. Legacy display-name
    // fields remain for compatibility, but clientId is the durable relation.
    if (client) {
      let linkedClientId = clientId || null;
      if (!linkedClientId) {
        const existingClient = await db.prepare(
          "SELECT id FROM clients WHERE account_id = ? AND (name = ? OR company = ?) LIMIT 1"
        ).get(req.accountId, client, client);
        linkedClientId = existingClient?.id || uuidv4();
        if (existingClient) {
          if (clientEmail) {
            await db.prepare("UPDATE clients SET email = ? WHERE id = ? AND account_id = ?")
              .run(clientEmail, linkedClientId, req.accountId);
          }
        } else {
          await db.prepare(
            "INSERT INTO clients (id, name, email, phone, company, notes, createdAt, account_id) VALUES (?, ?, ?, NULL, NULL, NULL, ?, ?)"
          ).run(linkedClientId, client, clientEmail || null, new Date().toISOString(), req.accountId);
        }
      }
      await db.prepare("UPDATE jobs SET clientId = ? WHERE id = ? AND account_id = ?")
        .run(linkedClientId, id, req.accountId);
    }

    // --- AUTO-CREATE FILE REPOSITORY FOLDER ---
    try {
      const jobFolder = ensureJobFolder(req.accountId, client || 'unknown', id);
      // Write a README so the folder is clearly labelled
      const readme = `# Project: ${title}\nClient: ${client}\nJob ID: ${id}\nCreated: ${new Date().toISOString()}\n\nThis folder contains all files, quotes, invoices, and logs for this project.\n`;
      fs.writeFileSync(path.join(jobFolder, 'README.md'), readme);
      // Seed initial project log
      appendProjectLog(req.accountId, client || 'unknown', id, {
        type: 'job_created',
        action: 'Job created',
        user: req.user?.email || 'System',
        details: {
          title,
          client,
          status,
          amount
        }
      });
    } catch (folderErr) {
      console.error('Could not create job folder:', folderErr.message);
      // Non-fatal — don't block job creation
    }

    // --- NOTIFICATION ---
    if (assignedTo) {
      const assignedUser = await db.prepare("SELECT id FROM users WHERE name = ? AND account_id = ?").get(assignedTo, req.accountId);
      if (assignedUser) {
        await createNotification({
          userId: assignedUser.id,
          title: "New Job Assigned",
          message: `You have been assigned to: ${title}`,
          type: "assignment",
          accountId: req.accountId
        });
      }
    }
    const newJob = await db.prepare("SELECT * FROM jobs WHERE id = ? AND account_id = ?").get(id, req.accountId);
    await safeQueuePlatformEvent({
      accountId: req.accountId,
      type: "job.created",
      subjectId: id,
      occurredAt: newJob.createdAt || new Date().toISOString(),
      payload: { title: newJob.title, status: newJob.status, priority: newJob.priority }
    });
    res.status(201).json({
      ...newJob,
      tags: await getJobTags(id),
      activityLog: await getJobActivityLogs(id),
      lineItems: newJob.lineItems ? JSON.parse(newJob.lineItems) : [],
      deliverables: newJob.deliverables ? JSON.parse(newJob.deliverables) : [],
      timeLogs: newJob.timeLogs ? JSON.parse(newJob.timeLogs) : [],
      stageAssignments: newJob.stageAssignments ? JSON.parse(newJob.stageAssignments) : {}
    });
  } catch (error) {
    console.error("POST /api/jobs error:", error);
    res.status(500).json({
      error: isProduction ? "Internal Server Error" : error.message
    });
  }
});

// Update a job
// ---------------------------------------------------------------------
// Approved CRM conversion intake — enquiries remain in the website CRM.
// This service endpoint creates jobs only after an approved conversion. This is the only route in the app that is reachable
// without a logged-in user, so it is deliberately locked down harder than
// the rest of the API:
//   - a shared secret header (X-Intake-Secret) instead of a JWT
//   - a tight, dedicated rate limit (separate from the general apiLimiter)
//   - strict input validation/sanitisation before anything touches the DB
//   - the target account is fixed by server config (INTAKE_ACCOUNT_ID),
//     never chosen by the caller, so a compromised secret can only create
//     jobs in that one account, not read/write anything else.
// ---------------------------------------------------------------------
const intakeLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 20,
  // 20 intake submissions per hour per IP is plenty for a contact form
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    error: "Too many requests. Please try again later or contact us directly."
  }
});
// Acknowledgements have a durable SMTP retry state on each new website ticket.
const websiteAckWorker = createWebsiteAcknowledgementService({
  db, logger, send: sendWebsiteTicketAcknowledgement,
  accountId: process.env.INTAKE_ACCOUNT_ID || "default_account"
});

const requireIntakeSecret = (req, res, next) => {
  const configuredSecret = process.env.INTAKE_SECRET;
  if (!configuredSecret) {
    logger.error("[Intake] INTAKE_SECRET is not configured — rejecting all intake requests.");
    return res.status(503).json({
      error: "Intake is not configured."
    });
  }
  const provided = req.headers["x-intake-secret"];
  if (typeof provided !== "string" || provided.length !== configuredSecret.length || !crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(configuredSecret))) {
    return res.status(401).json({
      error: "Unauthorized."
    });
  }
  next();
};
app.post("/api/public/intake", intakeLimiter, requireIntakeSecret, async (req, res) => {
  // Website enquiries stay in CRM. This authenticated integration accepts only approved conversions.
  if (!isApprovedWebsiteConversion(req.body)) return res.status(422).json({ error: "Approved CRM conversion is required." });
  const accountId = process.env.INTAKE_ACCOUNT_ID || "default_account";

  // Hard safety check: INTAKE_ACCOUNT_ID must be a real, existing account
  // — never trusted blindly. Without this, a misconfigured value (most
  // commonly the 8-character TRUNCATED workspace ID shown in the app
  // header, e.g. "4864426e", instead of the full UUID account_id) would
  // silently create every website lead under an account that doesn't
  // exist. That's not a visible failure: the request still returns
  // 200/201, so nothing looks broken — the leads just vanish into a
  // phantom account_id that no logged-in user can ever see, and it can
  // stay that way indefinitely with nobody noticing. Reject loudly
  // instead, so a bad config is caught immediately rather than silently
  // losing every lead forever.
  const accountExists = await db.prepare("SELECT 1 FROM accounts WHERE id = ?").get(accountId);
  if (!accountExists) {
    logger.error(`[Intake] INTAKE_ACCOUNT_ID ("${accountId}") does not match any real account — rejecting to avoid silently orphaning lead data. If you copied this from the app header, that display is truncated to 8 characters; use the full Workspace ID from Settings → Integrations instead.`);
    return res.status(503).json({
      error: "Gateway is misconfigured. This has been logged for the site administrator."
    });
  }
  const body = sanitizeObject(req.body || {});
  const {
    name,
    company,
    email,
    phone,
    employees,
    biggestChallenge,
    message,
    source,
    eventId
  } = body;
  if (!isNonEmptyString(name, 200)) return badRequest(res, "name is required.");
  if (!isNonEmptyString(company, 200)) return badRequest(res, "company is required.");
  if (!isValidEmail(email)) return badRequest(res, "A valid email is required.");
  if (eventId !== undefined && eventId !== null && !isNonEmptyString(String(eventId), 255)) {
    return badRequest(res, "eventId is invalid.");
  }

  // Idempotency: a retry of the exact same form submission (same eventId)
  // must not create a second job. website2026 generates this once per
  // submission attempt and reuses it on retry.
  if (eventId) {
    const existingJob = await db.prepare("SELECT id FROM jobs WHERE intakeEventId = ? AND account_id = ?").get(String(eventId), accountId);
    if (existingJob) {
      // Look up the client the same way the create path below does —
      // by email then phone, NOT by the job's stored client name
      // string. Name-based lookup here would be wrong in two ways:
      // it can match the wrong client if two clients share a name,
      // and it returns nothing at all if staff have since renamed the
      // client (e.g. fixed a typo), even though a real match exists.
      let existingClient = null;
      if (email) {
        existingClient = await db.prepare("SELECT id FROM clients WHERE LOWER(email) = LOWER(?) AND account_id = ?").get(email, accountId);
      }
      if (!existingClient && phone) {
        existingClient = await db.prepare("SELECT id FROM clients WHERE phone = ? AND account_id = ?").get(phone, accountId);
      }
      logger.info(`[Intake] Duplicate eventId ${eventId} — returning existing job ${existingJob.id} without creating another.`);
      return res.status(200).json({
        success: true,
        action: "already_processed",
        jobId: existingJob.id,
        clientId: existingClient?.id || null,
        ticketReference: websiteTicketReference(existingJob.id),
        acknowledgement: "previously_accepted"
      });
    }
  }
  const id = uuidv4();
  const portalCredential = createPortalCredential();
  const secureToken = portalCredential.token;
  const title = `Website Inquiry — ${company}`.slice(0, 300);
  const now = new Date().toISOString();
  const descriptionParts = [];
  if (message) descriptionParts.push(message.trim());
  if (biggestChallenge) descriptionParts.push(`Biggest challenge: ${biggestChallenge}`);
  if (employees) descriptionParts.push(`Company size: ${employees} employees`);
  if (phone) descriptionParts.push(`Phone: ${phone}`);
  descriptionParts.push(`Submitted via ${source || "website2026"} contact form.`);
  const description = descriptionParts.join("\n\n").slice(0, 5000);
  const MAX_NOTES_LENGTH = 20000;
  const trimNotes = notes => notes.length > MAX_NOTES_LENGTH ? notes.slice(notes.length - MAX_NOTES_LENGTH) : notes;
  try {
    await db.prepare(`
            INSERT INTO jobs (id, title, client, description, status, createdAt, priority, clientEmail, secureToken, secureTokenExpires, depositPaid, account_id, timerStartedAt, timeLogs, intakeEventId, websiteAckStatus, websiteAckAttempts, websiteAckRetryAt)
            VALUES (@id, @title, @client, @description, @status, @createdAt, @priority, @clientEmail, @secureToken, @secureTokenExpires, 0, @account_id, @timerStartedAt, '[]', @intakeEventId, 'queued', 0, @websiteAckRetryAt)
        `).run({
      id,
      title,
      client: name,
      description,
      status: "request",
      createdAt: now,
      priority: "medium",
      clientEmail: email,
      secureToken,
      secureTokenExpires: portalCredential.expiresAt,
      account_id: accountId,
      timerStartedAt: now,
      websiteAckRetryAt: now,
      intakeEventId: eventId ? String(eventId) : null
    });
    const insertTag = db.prepare('INSERT INTO job_tags (job_id, tag, account_id) VALUES (?, ?, ?)');
    await insertTag.run(id, "Website Lead", accountId);
    const insertActivity = db.prepare('INSERT INTO activity_logs (id, job_id, action, timestamp, user, account_id) VALUES (@id, @job_id, @action, @timestamp, @user, @account_id)');
    await insertActivity.run({
      id: uuidv4(),
      job_id: id,
      action: "Job created from website contact form",
      timestamp: now,
      user: "Website Intake",
      account_id: accountId
    });

    // Client dedup: email first (case-insensitive — the same person
    // rarely types their email with different casing, but browsers/
    // autofill sometimes do), then phone as a fallback. Matching by
    // name (the previous behavior) was fragile — two different people
    // can share a name, and the same person can spell theirs
    // differently between submissions.
    let existingClient = null;
    if (email) {
      existingClient = await db.prepare("SELECT id, notes, leadSource FROM clients WHERE LOWER(email) = LOWER(?) AND account_id = ?").get(email, accountId);
    }
    if (!existingClient && phone) {
      existingClient = await db.prepare("SELECT id, notes, leadSource FROM clients WHERE phone = ? AND account_id = ?").get(phone, accountId);
    }
    let clientId;
    let action;
    if (existingClient) {
      // Known person submitting another inquiry: preserve the existing
      // client record (never overwritten wholesale), append this new
      // inquiry to their notes, and leave leadSource/leadStatus alone
      // — retroactively relabeling an established client as a fresh
      // "website lead" would misrepresent how they actually came in,
      // and clobbering a status staff has since set (e.g. "Converted")
      // back to anything would lose real work.
      clientId = existingClient.id;
      action = "updated";
      const appended = (message || "").trim() ? `\n\n---\n[${now}] New website inquiry:\n${message.trim()}` : `\n\n---\n[${now}] New website inquiry submitted (no message included).`;
      const newNotes = trimNotes((existingClient.notes || "") + appended);
      await db.prepare("UPDATE clients SET email = ?, notes = ? WHERE id = ?").run(email, newNotes, clientId);
    } else {
      // New person: create the client, clearly marked as a website
      // lead using dedicated fields so it's identifiable in Client
      // Management without reading raw notes text, while the notes
      // field itself preserves the original inquiry verbatim.
      clientId = uuidv4();
      action = "created";
      const initialNotes = trimNotes(`Lead Source: Website\nLead Status: New\n\n[${now}] Original inquiry:\n${(message || "(no message included)").trim()}`);
      await db.prepare("INSERT INTO clients (id, name, email, phone, company, notes, createdAt, account_id, leadSource, leadStatus) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(clientId, name, email, phone || null, company, initialNotes, now, accountId, "website", "New");
    }
    try {
      const jobFolder = ensureJobFolder(accountId, name, id);
      fs.writeFileSync(path.join(jobFolder, 'README.md'), `# Project: ${title}\nClient: ${name}\nJob ID: ${id}\nCreated: ${now}\n\nThis folder contains all files, quotes, invoices, and logs for this project.\n`);
    } catch (folderErr) {
      console.error('Could not create job folder for intake job:', folderErr.message);
    }
    await safeQueuePlatformEvent({
      accountId,
      type: "job.created",
      subjectId: id,
      correlationId: eventId ? String(eventId) : null,
      occurredAt: now,
      payload: { title, status: "request", priority: "medium", origin: "website" }
    });
    if (action === "created") {
      await safeQueuePlatformEvent({
        accountId,
        type: "customer.created",
        subjectId: clientId,
        correlationId: eventId ? String(eventId) : null,
        occurredAt: now,
        payload: { company, origin: "website" }
      });
    }
    logger.info(`[Intake] Job ${id} created from website contact form for account ${accountId}; client ${action}.`);
    res.status(201).json({
      success: true,
      action,
      jobId: id,
      clientId,
      ticketReference: websiteTicketReference(id),
      acknowledgement: "queued"
    });
    void websiteAckWorker.process(id).catch(error => {
      logger.error("Ticket receipt send attempt failed", { jobId: id, reason: error.message });
    });
  } catch (error) {
    console.error("[Intake] Failed to create job:", error);
    res.status(500).json({
      error: isProduction ? "Internal Server Error" : error.message
    });
  }
});
app.put("/api/jobs/:id", authenticateToken, requireAnyPagePermission("jobs"), async (req, res) => {
  const {
    id
  } = req.params;
  const {
    title,
    client,
    description,
    status,
    dueDate,
    amount,
    priority,
    invoiceNotes,
    assignedTo,
    clientEmail,
    clientId,
    tags,
    activityLog,
    depositPaid,
    quoteApproved,
    lineItems,
    deliverables,
    timerStartedAt,
    stageAssignments,
    timeLogs
  } = req.body;
  try {
    const existingJob = await db.prepare("SELECT * FROM jobs WHERE id = ? AND account_id = ?").get(id, req.accountId);
    if (!existingJob) return res.status(404).json({
      error: "Job not found"
    });
    if (status !== undefined && !JOB_STATUSES.has(String(status))) {
      return badRequest(res, "Invalid job status");
    }
    // The dedicated customer approval and payments transactions own these
    // fields. A regular form save may echo them, but cannot alter them.
    if(quoteApproved!==undefined && Boolean(quoteApproved)!==Boolean(existingJob.quoteApproved))
      return res.status(409).json({error:"Use the customer quote approval workflow.",code:"QUOTE_APPROVAL_WORKFLOW_REQUIRED"});
    if(depositPaid!==undefined && Boolean(depositPaid)!==Boolean(existingJob.depositPaid))
      return res.status(409).json({error:"Use the payment evidence workflow.",code:"DEPOSIT_PAYMENT_WORKFLOW_REQUIRED"});
    if(existingJob.quoteApproved&&amount!==undefined&&Number(amount)!==Number(existingJob.amount))
      return res.status(409).json({error:"The agreed quote value requires a reviewed revision.",code:"APPROVED_QUOTE_LOCKED"});

    if (status === "cancelled" || (existingJob.status === "cancelled" && status && status !== "cancelled")) {
      return res.status(409).json({ error: "Use Cancel Ticket or Reopen Ticket to change this status.", code: "CANCELLATION_WORKFLOW_REQUIRED" });
    }
    // Due dates use the validated, auditable dedicated endpoint.
    const requestedDate = dueDate ? String(dueDate).slice(0, 10) : null;
    const storedDate = existingJob.dueDate ? String(existingJob.dueDate).slice(0, 10) : null;
    if (dueDate !== undefined && requestedDate !== storedDate) {
      return res.status(409).json({ error: "Use the ticket Due Date editor to reschedule and record the change." });
    }
    if (existingJob.invoiceSentAt) {
      const lockedFields = { title, client, description, amount, invoiceNotes, clientEmail, clientId };
      const changed = Object.entries(lockedFields).some(([field, value]) =>
        value !== undefined && String(value ?? "") !== String(existingJob[field] ?? "")
      );
      if (changed) return res.status(409).json({
        error: "This invoice was already issued. Use a documented adjustment or credit-note process instead of editing its contents.",
        code: "ISSUED_INVOICE_LOCKED"
      });
    }
    if (clientId !== undefined && clientId !== null) {
      const linkedClient = await db.prepare("SELECT id FROM clients WHERE id = ? AND account_id = ?").get(clientId, req.accountId);
      if (!linkedClient) return badRequest(res, "Unknown client");
    }
    const statusChanged = status && existingJob.status !== status;
    let finalStatus = status || existingJob.status;
    let finalAssignedTo = assignedTo !== undefined ? assignedTo : existingJob.assignedTo;
    let finalTimerStartedAt = timerStartedAt !== undefined ? timerStartedAt : existingJob.timerStartedAt;
    let finalTimeLogs = timeLogs !== undefined ? timeLogs : existingJob.timeLogs;

    // AUTO-ADVANCE: If in 'request' and now assigned, move to 'estimation'
    if (finalStatus === 'request' && finalAssignedTo && !existingJob.assignedTo) {
      finalStatus = 'estimation';
      console.log(`AUTO-ADVANCE: Job ${id} assigned to ${finalAssignedTo}. Moving to 'estimation'.`);
    }

    // If work is being completed and the ledger already shows full settlement,
    // close the lifecycle as Paid in the same transition. Unpaid completed work
    // stays Completed until a payment is recorded from the Invoices screen.
    if (finalStatus === "completed" && Number(existingJob.amount || 0) > 0) {
      const paidAmount = await recordedPaymentTotal(id, req.accountId);
      if (paidAmount + 0.005 >= Number(existingJob.amount || 0)) {
        finalStatus = "paid";
      }
    }

    // AUTOMATION: If status changed (either manually or via auto-advance)
    if (finalStatus !== existingJob.status) {
      const result = await updateJobStage(id, finalStatus, req.accountId, req.user?.email || "User");
      if (result) {
        finalAssignedTo = result.assignedTo;
        finalTimerStartedAt = result.timerStartedAt;
        finalTimeLogs = result.timeLogs;
      }
    }
    const updateJob = db.prepare(`
            UPDATE jobs SET 
                title = @title, client = @client, description = @description, status = @status, 
                dueDate = @dueDate, amount = @amount, priority = @priority, invoiceNotes = @invoiceNotes, 
                assignedTo = @assignedTo, clientEmail = @clientEmail, clientId = @clientId,
                lineItems = @lineItems, deliverables = @deliverables, timerStartedAt = @timerStartedAt,
                stageAssignments = @stageAssignments, timeLogs = @timeLogs
            WHERE id = @id AND account_id = @account_id
        `);
    await updateJob.run({
      id,
      title: title !== undefined ? title : existingJob.title,
      client: client !== undefined ? client : existingJob.client,
      description: description !== undefined ? description : existingJob.description || null,
      status: finalStatus,
      dueDate: dueDate !== undefined ? dueDate : existingJob.dueDate || null,
      amount: amount !== undefined ? Number(amount) || 0 : existingJob.amount || 0,
      priority: priority !== undefined ? priority : existingJob.priority || 'medium',
      invoiceNotes: invoiceNotes !== undefined ? invoiceNotes : existingJob.invoiceNotes || null,
      assignedTo: finalAssignedTo !== undefined ? finalAssignedTo : existingJob.assignedTo || null,
      clientEmail: clientEmail !== undefined ? clientEmail : existingJob.clientEmail || null,
      clientId: clientId !== undefined ? clientId : existingJob.clientId || null,
      account_id: req.accountId,
      lineItems: lineItems !== undefined ? lineItems ? JSON.stringify(lineItems) : null : existingJob.lineItems || null,
      deliverables: deliverables !== undefined ? deliverables ? JSON.stringify(deliverables) : null : existingJob.deliverables || null,
      timerStartedAt: finalTimerStartedAt !== undefined ? finalTimerStartedAt : existingJob.timerStartedAt || null,
      stageAssignments: stageAssignments !== undefined ? stageAssignments ? JSON.stringify(stageAssignments) : null : existingJob.stageAssignments || null,
      timeLogs: finalTimeLogs !== undefined ? typeof finalTimeLogs === 'string' ? finalTimeLogs : JSON.stringify(finalTimeLogs) : existingJob.timeLogs || "[]"
    });
    if (tags) {
      await db.prepare('DELETE FROM job_tags WHERE job_id = ? AND account_id = ?').run(id, req.accountId);
      const insertTag = db.prepare('INSERT INTO job_tags (job_id, tag, account_id) VALUES (?, ?, ?)');
      for (const tag of tags) {
        await insertTag.run(id, tag, req.accountId);
      }
    }
    if (activityLog && activityLog.length > 0) {
      const insertActivity = db.prepare('INSERT OR IGNORE INTO activity_logs (id, job_id, action, timestamp, user, account_id) VALUES (@id, @job_id, @action, @timestamp, @user, @account_id)');
      for (const log of activityLog) {
        await insertActivity.run({
          ...log,
          job_id: id,
          account_id: req.accountId
        });
      }
    }
    const updatedJob = await db.prepare("SELECT * FROM jobs WHERE id = ? AND account_id = ?").get(id, req.accountId);

        const recipientEmail = clientEmail || existingJob?.clientEmail;
    const jobTitle = title || existingJob?.title;
    if (statusChanged && recipientEmail) {
      let portalToken = updatedJob?.secureToken || existingJob?.secureToken;
      const portalExpires = updatedJob?.secureTokenExpires || existingJob?.secureTokenExpires;
      const portalRevoked = updatedJob?.secureTokenRevokedAt || existingJob?.secureTokenRevokedAt;
      if (!portalToken || portalRevoked || !portalExpires || new Date(portalExpires).getTime() <= Date.now()) {
        const credential = await rotatePortalCredential(id, req.accountId);
        portalToken = credential?.token || null;
      }
      if (portalToken) {
        sendStatusUpdate(recipientEmail, jobTitle, finalStatus, portalToken)
          .then(r => console.log(`📧 Status update email ${r.success ? 'sent' : 'failed'} to ${recipientEmail}`))
          .catch(e => console.error('Email error:', e));
      }
    }

    // --- NOTIFICATION ---
    // (Handled by updateJobStage for status/assignment changes)

    res.json({
      ...updatedJob,
      tags: await getJobTags(id),
      activityLog: await getJobActivityLogs(id),
      lineItems: updatedJob.lineItems ? JSON.parse(updatedJob.lineItems) : [],
      deliverables: updatedJob.deliverables ? JSON.parse(updatedJob.deliverables) : [],
      timeLogs: updatedJob.timeLogs ? JSON.parse(updatedJob.timeLogs) : [],
      stageAssignments: updatedJob.stageAssignments ? JSON.parse(updatedJob.stageAssignments) : {}
    });
  } catch (error) {
    const statusCode = Number(error?.statusCode || 500);
    res.status(statusCode).json({
      error: statusCode === 500 && isProduction ? "Internal Server Error" : error.message,
      ...(error?.code ? { code: error.code } : {})
    });
  }
});

// Change only the due date; never overwrite unrelated fields from a stale browser form.
app.put("/api/jobs/:id/due-date", authenticateToken, requireAnyPagePermission("jobs"), async (req, res) => {
  let dueDate;
  try {
    dueDate = parseDueDate(req.body?.dueDate);
  } catch (error) {
    return badRequest(res, error.message);
  }
  try {
    const job = await db.prepare("SELECT * FROM jobs WHERE id = ? AND account_id = ?").get(req.params.id, req.accountId);
    if (!job) return res.status(404).json({ error: "Job not found" });
    if (["completed", "paid", "cancelled"].includes(job.status)) {
      return res.status(409).json({ error: "Closed or cancelled tickets cannot be rescheduled." });
    }
    const previous = job.dueDate ? String(job.dueDate).slice(0, 10) : null;
    if (previous === dueDate) return res.json({ job, unchanged: true });
    const updated = await db.prepare(
      "UPDATE jobs SET dueDate = ? WHERE id = ? AND account_id = ? AND status NOT IN ('completed', 'paid', 'cancelled') RETURNING *"
    ).get(dueDate, job.id, req.accountId);
    if (!updated) return res.status(409).json({ error: "Ticket status changed while saving. Refresh and retry." });
    const now = new Date().toISOString();
    const action = "Due date changed from " + (previous || "Not set") + " to " + (dueDate || "Not set");
    await db.prepare('INSERT INTO activity_logs (id, job_id, action, timestamp, "user", account_id) VALUES (?, ?, ?, ?, ?, ?)')
      .run(uuidv4(), job.id, action, now, req.user.email, req.accountId);
    logger.audit("job_due_date_updated", { accountId: req.accountId, jobId: job.id });
    res.json({ job: updated, success: true });
  } catch (error) {
    logger.error("due date update failed", { error: error.message });
    res.status(500).json({ error: isProduction ? "Internal Server Error" : error.message });
  }
});

// Admin-only customer call outcomes for website-originated enquiries.
// A confirmation is NOT a payment, quote approval or an automatic stage change.
app.post("/api/jobs/:id/customer-confirmation", authenticateToken, requireAdmin, async (req, res) => {
  let decision;
  try { decision = validateContactOutcome(req.body?.outcome, req.body?.notes); }
  catch (error) { return badRequest(res, error.message); }

  const accountId = process.env.INTAKE_ACCOUNT_ID || "default_account";
  if (req.accountId !== accountId) return res.status(403).json({ error: "This workflow is limited to Vision79's website workspace." });
  try {
    const job = await db.prepare("SELECT * FROM jobs WHERE id = ? AND account_id = ?").get(req.params.id, accountId);
    if (!job) return res.status(404).json({ error: "Ticket not found" });
    if (!isWebsiteEvent(job.intakeEventId)) return res.status(409).json({ error: "This is not a website-originated enquiry." });
    if (["completed", "paid", "cancelled"].includes(job.status))
      return res.status(409).json({ error: "Closed or cancelled tickets cannot be confirmed as a new customer." });
    if (job.crmCustomerId && job.crmLeadId) {
      return res.json({ success: true, alreadyConverted: true, crmLeadId: Number(job.crmLeadId), customerId: job.crmCustomerId });
    }
    if (job.contactOutcome === "confirmed" && decision.outcome !== "confirmed") {
      return res.status(409).json({ error: "A previously confirmed enquiry cannot be declined without administrative reconciliation." });
    }
    const actor = req.user.email;
    const now = new Date().toISOString();
    const activity = async (action) => db.prepare(
      'INSERT INTO activity_logs (id, job_id, action, timestamp, "user", account_id) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(uuidv4(), job.id, action, now, actor, accountId);

    if (decision.outcome !== "confirmed") {
      await db.prepare([
        "UPDATE jobs SET contactOutcome = ?, contactNotes = ?, contactAt = ?, contactBy = ?",
        "WHERE id = ? AND account_id = ?"
      ].join(" ")).run(decision.outcome, decision.notes, now, actor, job.id, accountId);
      await activity("Website enquiry call outcome: " + decision.outcome + ". Notes: " + decision.notes);
      logger.audit("website_enquiry_call_recorded", { accountId, jobId: job.id, outcome: decision.outcome });
      const updated = await db.prepare("SELECT * FROM jobs WHERE id = ? AND account_id = ?").get(job.id, accountId);
      return res.json({ success: true, outcome: decision.outcome, job: updated });
    }

    // A small lease prevents concurrent conversion clicks. If the website
    // confirms a conversion but this server crashes, retries are idempotent.
    const stale = new Date(Date.now() - 5 * 60_000).toISOString();
    const claimed = await db.prepare([
      "UPDATE jobs SET contactOutcome = 'confirmed', contactNotes = ?,",
      "contactAt = ?, contactBy = ?, crmSyncStatus = 'pending', crmSyncLeaseAt = ?",
      "WHERE id = ? AND account_id = ?",
      "AND (crmSyncLeaseAt IS NULL OR crmSyncLeaseAt < ?)",
      "AND crmCustomerId IS NULL AND status NOT IN ('cancelled','completed','paid')",
      "RETURNING *"
    ].join(" ")).get(decision.notes, now, actor, now, job.id, accountId, stale);
    if (!claimed) return res.status(409).json({ error: "This enquiry is being updated. Refresh before retrying." });
    try {
      const converted = await submitConfirmedCustomerToWebsite({
        jobId: claimed.id, intakeEventId: claimed.intakeEventId,
        accountId, confirmationNotes: decision.notes, confirmedBy: actor
      });
      await db.prepare([
        "UPDATE jobs SET crmSyncStatus = 'synced', crmSyncLeaseAt = NULL,",
        "crmLeadId = ?, crmCustomerId = ?",
        "WHERE id = ? AND account_id = ? AND crmSyncLeaseAt = ?"
      ].join(" ")).run(String(converted.crmLeadId), converted.crmCustomerId, job.id, accountId, now);
      if (job.clientId) {
        await db.prepare("UPDATE clients SET leadStatus = ? WHERE id = ? AND account_id = ?")
          .run("Converted", job.clientId, accountId);
      }
      await activity("Customer confirmed by phone; website CRM lead #" +
        converted.crmLeadId + " linked to customer " + converted.crmCustomerId +
        ". Call notes: " + decision.notes);
      logger.audit("website_enquiry_converted", { accountId, jobId: job.id, crmLeadId: converted.crmLeadId });
      const updated = await db.prepare("SELECT * FROM jobs WHERE id = ? AND account_id = ?").get(job.id, accountId);
      return res.json({ success: true, outcome: "confirmed", crmLeadId: converted.crmLeadId,
        customerId: converted.crmCustomerId, alreadyConverted: converted.alreadyConverted, job: updated });
    } catch (error) {
      await db.prepare([
        "UPDATE jobs SET crmSyncStatus = 'failed', crmSyncLeaseAt = NULL",
        "WHERE id = ? AND account_id = ? AND crmSyncLeaseAt = ?"
      ].join(" ")).run(job.id, accountId, now);
      await activity("Customer confirmation recorded; website CRM conversion pending verification.");
      return res.status(error.status === 409 ? 409 : 503).json({
        error: error.status === 409 ? error.message : "Customer call saved, but CRM conversion is pending. Retry when the website CRM is available.",
        confirmationSaved: true, crmSyncStatus: "failed"
      });
    }
  } catch (error) {
    logger.error("Customer confirmation update failed", { error: error.message });
    return res.status(500).json({ error: isProduction ? "Customer confirmation could not be completed." : error.message });
  }
});

// Explicit retry: never send a second acknowledgement that SMTP has accepted.
app.post("/api/jobs/:id/retry-acknowledgement", authenticateToken, requireAdmin, async (req, res) => {
  const accountId = process.env.INTAKE_ACCOUNT_ID || "default_account";
  if (req.accountId !== accountId) return res.status(403).json({ error: "Wrong workspace." });
  try {
    const job = await db.prepare("SELECT * FROM jobs WHERE id = ? AND account_id = ?").get(req.params.id, accountId);
    if (!job) return res.status(404).json({ error: "Ticket not found" });
    if (!isWebsiteEvent(job.intakeEventId) || !job.websiteAckStatus)
      return res.status(409).json({ error: "Acknowledgements are only available for new website enquiries." });
    if (job.websiteAckStatus === "sent")
      return res.status(409).json({ error: "An acknowledgement was already accepted by the email service." });
    if (job.websiteAckStatus === "sending" && job.websiteAckLeaseAt &&
        Date.now() - Date.parse(job.websiteAckLeaseAt) < 5 * 60_000)
      return res.status(409).json({ error: "The acknowledgement is being sent. Check again shortly." });
    await db.prepare([
      "UPDATE jobs SET websiteAckStatus = 'queued', websiteAckAttempts = 0,",
      "websiteAckRetryAt = ?, websiteAckLeaseAt = NULL",
      "WHERE id = ? AND account_id = ? AND websiteAckStatus <> 'sent'"
    ].join(" ")).run(new Date().toISOString(), job.id, accountId);
    const attempt = await websiteAckWorker.process(job.id);
    return res.json({ success: attempt.accepted, acknowledged: attempt.accepted, retryScheduled: !attempt.accepted });
  } catch (error) {
    logger.error("Ticket acknowledgement retry failed", { jobId: req.params.id, error: error.message });
    return res.status(503).json({ error: "Could not retry acknowledgement." });
  }
});

// Delete job endpoint
app.delete("/api/jobs/:id", authenticateToken, requireAnyPagePermission("jobs"), async (req, res) => {
  const {
    id
  } = req.params;
  try {
    const job = await db.prepare("SELECT id FROM jobs WHERE id = ? AND account_id = ?").get(id, req.accountId);
    if (!job) return res.status(404).json({
      error: "Job not found"
    });
    const deleteJobTx = db.transaction(async (tx) => {
      await tx.prepare("DELETE FROM job_tags WHERE job_id = ? AND account_id = ?").run(id, req.accountId);
      await tx.prepare("DELETE FROM activity_logs WHERE job_id = ? AND account_id = ?").run(id, req.accountId);
      await tx.prepare("DELETE FROM job_messages WHERE job_id = ? AND account_id = ?").run(id, req.accountId);
      await tx.prepare("DELETE FROM jobs WHERE id = ? AND account_id = ?").run(id, req.accountId);
    });
    await deleteJobTx();
    logger.audit('job_deleted', {
      accountId: req.accountId,
      jobId: id
    });
    res.json({
      success: true
    });
  } catch (error) {
    res.status(500).json({
      error: isProduction ? "Internal Server Error" : error.message
    });
  }
});


// Cancellation is a distinct, auditable outcome, never a Completed or Paid job.
app.post("/api/jobs/:id/cancel", authenticateToken, requireAnyPagePermission("jobs"), async (req, res) => {
  const reason = String(req.body?.reason || "").trim();
  if (reason.length < 5 || reason.length > 500) return badRequest(res, "Provide a cancellation reason (5-500 characters).");
  try {
    const job = await db.prepare("SELECT * FROM jobs WHERE id = ? AND account_id = ?").get(req.params.id, req.accountId);
    if (!job) return res.status(404).json({ error: "Job not found" });
    if (job.status === "cancelled") return res.status(409).json({ error: "Ticket already cancelled.", code: "ALREADY_CANCELLED" });
    if (["invoiced", "completed", "paid"].includes(job.status) || (await recordedPaymentTotal(job.id, req.accountId)) > 0) {
      return res.status(409).json({ error: "This job has billing or completed work. Review an adjustment or refund before cancellation.", code: "BILLING_REVIEW_REQUIRED" });
    }
    await updateJobStage(job.id, "cancelled", req.accountId, req.user.email);
    const now = new Date().toISOString();
    await db.prepare("UPDATE jobs SET cancellationReason = ?, cancelledAt = ?, cancelledBy = ?, secureTokenRevokedAt = ? WHERE id = ? AND account_id = ?")
      .run(reason, now, req.user.email, now, job.id, req.accountId);
    await db.prepare('INSERT INTO activity_logs (id, job_id, action, timestamp, "user", account_id) VALUES (?, ?, ?, ?, ?, ?)')
      .run(uuidv4(), job.id, "Cancellation reason: " + reason, now, req.user.email, req.accountId);
    logger.audit("job_cancelled", { accountId: req.accountId, jobId: job.id });
    const updated = await db.prepare("SELECT * FROM jobs WHERE id = ? AND account_id = ?").get(job.id, req.accountId);
    res.json({ job: updated, success: true });
  } catch (error) {
    const code = error.statusCode || 500;
    res.status(code).json({ error: code === 500 && isProduction ? "Internal Server Error" : error.message });
  }
});

app.post("/api/jobs/:id/reopen", authenticateToken, requireAnyPagePermission("jobs"), async (req, res) => {
  try {
    const job = await db.prepare("SELECT * FROM jobs WHERE id = ? AND account_id = ?").get(req.params.id, req.accountId);
    if (!job) return res.status(404).json({ error: "Job not found" });
    if (job.status !== "cancelled") return res.status(409).json({ error: "Only cancelled jobs can be reopened." });
    // Reopening preserves the cancellation record, but restarts the ordinary request workflow.
    await db.prepare("UPDATE jobs SET status = ?, quoteApproved = 0 WHERE id = ? AND account_id = ? AND status = ?")
      .run("request", job.id, req.accountId, "cancelled");
    const now = new Date().toISOString();
    await db.prepare('INSERT INTO activity_logs (id, job_id, action, timestamp, "user", account_id) VALUES (?, ?, ?, ?, ?, ?)')
      .run(uuidv4(), job.id, "Cancelled ticket reopened as Request", now, req.user.email, req.accountId);
    await safeQueuePlatformEvent({ accountId: req.accountId, type: "job.status_changed", subjectId: job.id, occurredAt: now,
      payload: { title: job.title, previousStatus: "cancelled", status: "request" } });
    logger.audit("job_reopened", { accountId: req.accountId, jobId: job.id });
    const updated = await db.prepare("SELECT * FROM jobs WHERE id = ? AND account_id = ?").get(job.id, req.accountId);
    res.json({ job: updated, success: true });
  } catch (error) {
    res.status(500).json({ error: isProduction ? "Internal Server Error" : error.message });
  }
});

async function loadInvoiceContext(id, accountId) {
  const job = await db.prepare("SELECT * FROM jobs WHERE id = ? AND account_id = ?").get(id, accountId);
  if (!job) return null;
  const client = job.clientId ? await db.prepare("SELECT * FROM clients WHERE id = ? AND account_id = ?").get(job.clientId, accountId) : null;
  const settings = await db.prepare("SELECT * FROM settings WHERE account_id = ? LIMIT 1").get(accountId);
  const paidAmount = await recordedPaymentTotal(job.id, accountId);
  return { job, client, settings: settings || {}, paidAmount };
}

const requiresCommercialWorkflow = job => ["twenty_percent","waived"].includes(job?.depositPolicy);

app.get("/api/jobs/:id/commercial-workflow", authenticateToken, requireAnyPagePermission("jobs","invoices"), async(req,res)=>{
  try{
    const job=await db.prepare("SELECT id,depositPolicy FROM jobs WHERE id=? AND account_id=?").get(req.params.id,req.accountId);
    if(!job)return res.status(404).json({error:"Job not found"});
    const [delivery,invoice]=await Promise.all([
      db.prepare("SELECT submission_id,evidence_reference,submitted_by,submitted_at,accepted_at,accepted_by FROM job_delivery_acceptance WHERE account_id=? AND job_id=?").get(req.accountId,job.id),
      db.prepare("SELECT fingerprint,created_at,created_by,approved_at,approved_by FROM job_invoice_drafts WHERE account_id=? AND job_id=?").get(req.accountId,job.id)
    ]);
    return res.json({required:requiresCommercialWorkflow(job),delivery:delivery||null,
      invoice:invoice?{fingerprint:invoice.fingerprint,createdAt:invoice.created_at,createdBy:invoice.created_by,
        approvedAt:invoice.approved_at,approvedBy:invoice.approved_by,
        canApprove:invoice.created_by!==req.user?.id}:null});
  }catch(error){return workflowErrorResponse(res,error);}
});

app.post("/api/jobs/:id/delivery-submission", authenticateToken, requireAnyPagePermission("jobs","invoices"), async(req,res)=>{
  try{
    const result=await submitDelivery(db,{accountId:req.accountId,jobId:req.params.id,
      actor:req.user?.id,evidenceReference:req.body?.evidenceReference});
    const now=new Date().toISOString();
    await db.prepare('INSERT INTO activity_logs (id,job_id,action,timestamp,"user",account_id) VALUES (?,?,?,?,?,?)')
      .run(uuidv4(),req.params.id,"Delivery submitted for customer acceptance: "+String(req.body?.evidenceReference||"").trim().slice(0,500),now,req.user?.email||"Team",req.accountId);
    return res.status(201).json({success:true,...result});
  }catch(error){return workflowErrorResponse(res,error);}
});

app.post("/api/jobs/:id/invoice-draft", authenticateToken, requireAnyPagePermission("invoices"), async(req,res)=>{
  try{
    const context=await loadInvoiceContext(req.params.id,req.accountId);
    if(!context)return res.status(404).json({error:"Job not found"});
    if(!requiresCommercialWorkflow(context.job)||context.job.status!=="review")
      return res.status(409).json({error:"Invoice draft preparation is available after acceptance for governed Review-stage jobs."});
    if(!(Number(context.job.amount)>0)||!invoiceRecipient(context.job,context.client))
      return res.status(409).json({error:"Set a positive agreed value and valid customer invoice email first."});
    const result=await prepareInvoiceDraft(db,context,{actor:req.user?.id});
    const now=new Date().toISOString();
    await db.prepare('INSERT INTO activity_logs (id,job_id,action,timestamp,"user",account_id) VALUES (?,?,?,?,?,?)')
      .run(uuidv4(),context.job.id,"Invoice draft prepared for independent approval",now,req.user?.email||"Team",req.accountId);
    return res.json({success:true,...result});
  }catch(error){return workflowErrorResponse(res,error);}
});

app.post("/api/jobs/:id/approve-invoice-draft", authenticateToken, requireAnyPagePermission("invoices"), async(req,res)=>{
  try{
    const context=await loadInvoiceContext(req.params.id,req.accountId);
    if(!context)return res.status(404).json({error:"Job not found"});
    if(!requiresCommercialWorkflow(context.job))return res.status(409).json({error:"This job does not use the governed invoice workflow."});
    const result=await approveInvoiceDraft(db,context,{actor:req.user?.id,fingerprint:req.body?.fingerprint});
    if(!result.alreadyApproved){
      const now=new Date().toISOString();
      await db.prepare('INSERT INTO activity_logs (id,job_id,action,timestamp,"user",account_id) VALUES (?,?,?,?,?,?)')
        .run(uuidv4(),context.job.id,"Invoice draft independently approved",now,req.user?.email||"Team",req.accountId);
    }
    return res.json({success:true,...result});
  }catch(error){return workflowErrorResponse(res,error);}
});

app.get("/api/jobs/:id/invoice.pdf", authenticateToken, requireAnyPagePermission("invoices"), async (req, res) => {
  try {
    const context = await loadInvoiceContext(req.params.id, req.accountId);
    if (!context) return res.status(404).json({ error: "Job not found" });
    const issue = validateInvoice(context.job, null, false);
    if (issue) return res.status(409).json({ error: issue });
    if(requiresCommercialWorkflow(context.job))await assertInvoiceApproved(db,context);
    const pdf = await renderInvoicePdf({ ...context, issuedAt: context.job.invoiceIssuedAt || new Date().toISOString() });
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Cache-Control", "no-store, private");
    res.setHeader("Content-Disposition", 'attachment; filename="' + invoiceReference(context.job.id) + '.pdf"');
    res.send(pdf);
  } catch (error) {
    logger.error("invoice pdf failed", { error: error.message });
    res.status(500).json({ error: "Could not generate the invoice PDF." });
  }
});

const invoiceEmailLimiter = rateLimit({ windowMs: 60_000, limit: 5, standardHeaders: "draft-7", legacyHeaders: false });
app.post("/api/jobs/:id/send-invoice", authenticateToken, requireAnyPagePermission("invoices"), invoiceEmailLimiter, async (req, res) => {
  let leaseAcquired = false;
  try {
    const context = await loadInvoiceContext(req.params.id, req.accountId);
    if (!context) return res.status(404).json({ error: "Job not found" });
    const { job, client, settings, paidAmount } = context;
    const recipient = invoiceRecipient(job, client);
    const issue = validateInvoice(job, recipient);
    if (issue) return res.status(409).json({ error: issue });
    if(requiresCommercialWorkflow(job))await assertInvoiceApproved(db,context);
    if (job.invoiceSentAt && Date.now() - Date.parse(job.invoiceSentAt) < 60_000) {
      return res.status(429).json({ error: "This invoice was just sent. Please check the delivery record before resending." });
    }
    const now = new Date().toISOString();
    const leaseCutoff = new Date(Date.now() - 300_000).toISOString();
    const acquired = await db.prepare("UPDATE jobs SET invoiceSendingAt = ? WHERE id = ? AND account_id = ? AND (invoiceSendingAt IS NULL OR invoiceSendingAt < ?) RETURNING id")
      .get(now, job.id, req.accountId, leaseCutoff);
    if (!acquired) return res.status(409).json({ error: "This invoice is already being sent. Check again shortly." });
    leaseAcquired = true;
    const issuedAt = job.invoiceIssuedAt || now;
    const pdf = await renderInvoicePdf({ job, client, settings, issuedAt, paidAmount });
    const number = invoiceReference(job.id);
    const amount = new Intl.NumberFormat("en-GB", { style: "currency", currency: settings.currency || "XCD" }).format(Number(job.amount));
    // Only a workspace's own configured address may receive the private invoice copy.
    const bcc = invoiceBccForWorkspace(settings, recipient);
    const result = await sendInvoiceDocument({ to: recipient, bcc, companyName: settings.name || "V79 Tiquet",
      number, title: job.title, amount, pdf, filename: number + ".pdf" });
    if (!result.success || result.skipped) {
      return res.status(503).json({ error: result.skipped ? "Email is not configured. Download the PDF and send it manually." : "Email service did not accept the invoice. Please retry later." });
    }
    await db.prepare("UPDATE jobs SET invoiceIssuedAt = COALESCE(invoiceIssuedAt, ?), invoiceSentAt = ?, invoiceSentTo = ? WHERE id = ? AND account_id = ?")
      .run(issuedAt, now, recipient, job.id, req.accountId);
    await db.prepare('INSERT INTO activity_logs (id, job_id, action, timestamp, "user", account_id) VALUES (?, ?, ?, ?, ?, ?)')
      .run(uuidv4(), job.id, "Invoice " + number + " emailed to " + recipient + (bcc ? " (BCC " + bcc + ")" : ""), now, req.user.email, req.accountId);
    logger.audit("invoice_emailed", { accountId: req.accountId, jobId: job.id, invoice: number });
    res.json({ success: true, invoice: number, sentTo: recipient, copyTo: bcc || null, sentAt: now });
  } catch (error) {
    logger.error("invoice send failed", { error: error.message });
    res.status(500).json({ error: "Could not send invoice; verify delivery before retrying." });
  } finally {
    if (leaseAcquired) {
      db.prepare("UPDATE jobs SET invoiceSendingAt = NULL WHERE id = ? AND account_id = ?")
        .run(req.params.id, req.accountId).catch(error => logger.error("invoice send lease cleanup failed", { error: error.message }));
    }
  }
});

// Send portal link email
app.post("/api/jobs/:id/send-portal", authenticateToken, requireAnyPagePermission("jobs", "invoices"), async (req, res) => {
  const {
    id
  } = req.params;
  try {
    const job = await db.prepare("SELECT * FROM jobs WHERE id = ? AND account_id = ?").get(id, req.accountId);
    if (!job) return res.status(404).json({
      error: "Job not found"
    });
    if (!job.clientEmail) return res.status(400).json({
      error: "Client does not have an email address"
    });
    const credential = await rotatePortalCredential(job.id, req.accountId);
    if (!credential) return res.status(409).json({ error: "Could not issue a client portal link." });
    const result = await sendPortalLink(job.clientEmail, job.title, credential.token);
    if (result.success) {
      res.json({
        success: true,
        previewUrl: result.previewUrl
      });
    } else {
      await db.prepare(
        "UPDATE jobs SET secureToken = ?, secureTokenExpires = ?, secureTokenRevokedAt = ? WHERE id = ? AND account_id = ?"
      ).run(job.secureToken, job.secureTokenExpires || null, job.secureTokenRevokedAt || null, job.id, req.accountId);
      res.status(500).json({
        error: result.error || "Failed to send email"
      });
    }
  } catch (error) {
    res.status(500).json({
      error: isProduction ? "Internal Server Error" : error.message
    });
  }
});

// Return expected workflow conflicts without exposing internal failures.
function workflowErrorResponse(res,error){
  const candidate=Number(error?.statusCode||error?.status||500);
  const status=Number.isInteger(candidate)&&candidate>=400&&candidate<500?candidate:500;
  return res.status(status).json({error:status===500?"Workflow action failed.":error.message,
    ...(status<500&&error?.code?{code:error.code}:{})});
}

// Confirm commercial terms before the quote is issued.
app.post("/api/jobs/:id/quote-deposit-policy", authenticateToken, requireAnyPagePermission("jobs", "invoices"), async(req,res)=>{
  try{
    const result=await setQuoteDepositPolicy({db,accountId:req.accountId,jobId:req.params.id,
      policy:req.body?.policy,actor:req.user?.id});
    return res.json({success:true,...result});
  }catch(error){return workflowErrorResponse(res,error);}
});

// Send Quote workflow email
app.post("/api/jobs/:id/send-quote", authenticateToken, requireAnyPagePermission("jobs", "invoices"), async (req, res) => {
  const {
    id
  } = req.params;
  try {
    const job = await db.prepare("SELECT * FROM jobs WHERE id = ? AND account_id = ?").get(id, req.accountId);
    if (!job) return res.status(404).json({
      error: "Job not found"
    });
    if (!job.clientEmail) return res.status(400).json({
      error: "Client does not have an email address"
    });

    if (!["twenty_percent","waived"].includes(job.depositPolicy))
      return res.status(409).json({error:"Confirm the deposit terms before sending the quote.",code:"DEPOSIT_POLICY_REQUIRED"});

    // Update status to estimation if it was request
    if (job.status === "request") {
      await db.prepare("UPDATE jobs SET status = 'estimation' WHERE id = ? AND account_id = ?").run(id, req.accountId);
    }

    const credential = await rotatePortalCredential(job.id, req.accountId);
    if (!credential) return res.status(409).json({ error: "Could not issue a quote approval link." });
    const result = await sendPortalLink(job.clientEmail, `Quote Ready: ${job.title}`, credential.token);
    if (result.success) {
      await db.prepare("INSERT INTO activity_logs (id, job_id, action, timestamp, user, account_id) VALUES (?, ?, ?, ?, ?, ?)").run(uuidv4(), job.id, "Quote link sent to client", new Date().toISOString(), req.user.email, req.accountId);
      res.json({
        success: true,
        previewUrl: result.previewUrl
      });
    } else {
      await db.prepare(
        "UPDATE jobs SET secureToken = ?, secureTokenExpires = ?, secureTokenRevokedAt = ? WHERE id = ? AND account_id = ?"
      ).run(job.secureToken, job.secureTokenExpires || null, job.secureTokenRevokedAt || null, job.id, req.accountId);
      res.status(500).json({
        error: result.error || "Failed to send quote email"
      });
    }
  } catch (error) {
    res.status(500).json({
      error: isProduction ? "Internal Server Error" : error.message
    });
  }
});

app.post("/api/jobs/:id/revoke-portal", authenticateToken, requireAnyPagePermission("jobs", "invoices"), async (req, res) => {
  const { id } = req.params;
  try {
    const now = new Date().toISOString();
    const result = await db.prepare(
      "UPDATE jobs SET secureTokenRevokedAt = ?, secureTokenExpires = ? WHERE id = ? AND account_id = ?"
    ).run(now, now, id, req.accountId);
    if (!result.changes) return res.status(404).json({ error: "Job not found" });
    await db.prepare(
      "INSERT INTO activity_logs (id, job_id, action, timestamp, user, account_id) VALUES (?, ?, ?, ?, ?, ?)"
    ).run(uuidv4(), id, "Client portal access revoked", now, req.user?.email || "Team", req.accountId);
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: isProduction ? "Internal Server Error" : error.message });
  }
});

// Customer payment ledger
app.get("/api/payments", authenticateToken, requireAnyPagePermission("invoices"), async (req, res) => {
  try {
    const jobId = String(req.query.jobId || "").trim();
    const rows = jobId
      ? await db.prepare(
          "SELECT * FROM payments WHERE account_id = ? AND jobId = ? ORDER BY receivedAt DESC, recordedAt DESC"
        ).all(req.accountId, jobId)
      : await db.prepare(
          "SELECT * FROM payments WHERE account_id = ? ORDER BY receivedAt DESC, recordedAt DESC"
        ).all(req.accountId);
    res.json(rows);
  } catch (error) {
    res.status(500).json({ error: isProduction ? "Internal Server Error" : error.message });
  }
});

app.get("/api/payments/summary", authenticateToken, requireAnyPagePermission("dashboard", "invoices"), async (req, res) => {
  try {
    const totals = await db.prepare(`
      SELECT
        COALESCE(SUM(CASE WHEN status = 'recorded' THEN amount ELSE 0 END), 0) AS received,
        COUNT(*) FILTER (WHERE status = 'recorded') AS count
      FROM payments
      WHERE account_id = ?
    `).get(req.accountId);

    const outstanding = await db.prepare(`
      SELECT COALESCE(SUM(GREATEST(COALESCE(j.amount, 0) - COALESCE(p.paid, 0), 0)), 0) AS total
      FROM jobs j
      LEFT JOIN (
        SELECT jobId, SUM(amount) AS paid
        FROM payments
        WHERE account_id = ? AND status = 'recorded'
        GROUP BY jobId
      ) p ON p.jobId = j.id
      WHERE j.account_id = ? AND j.status IN ('invoiced', 'completed')
    `).get(req.accountId, req.accountId);

    res.json({
      received: Number(totals?.received || 0),
      count: Number(totals?.count || 0),
      outstandingInvoices: Number(outstanding?.total || 0)
    });
  } catch (error) {
    res.status(500).json({ error: isProduction ? "Internal Server Error" : error.message });
  }
});

// Authorised reviewer sets the deposit terms for a linked FFPRO plan.
// Staff invoice queue includes only approved, linked FFPRO planning projects.
// Unrelated legacy jobs must not be offered the new deposit policy.
app.get("/api/planning/review-deposits",
  authenticateToken, requireAnyPagePermission("invoices"), async (req,res) => {
  try {
    const result=await db.query(
      'SELECT j.id,j.title,j.client,j.amount,j.depositPolicy AS "depositPolicy" '+
      'FROM jobs j JOIN tiquet_planning_outbox o ON '+
      'o.job_id=j.id AND o.account_id=j.account_id '+
      'WHERE j.account_id=$1 AND j.status=$2 AND '+
      "o.status='sent' AND o.project_id IS NOT NULL ORDER BY j.createdAt DESC LIMIT 150",
      [req.accountId,'review']
    );
    return res.json(result.rows);
  } catch(error) {
    logger.warn("[Tiquet Deposit] Cannot load Review queue", {
      code:error?.code||error?.name||"unknown"
    });
    return res.status(503).json({error:"Review queue temporarily unavailable"});
  }
});

app.post("/api/jobs/:id/review-deposit-policy",
  authenticateToken, requireAnyPagePermission("invoices"), async (req, res) => {
  try {
    const result = await setReviewDepositPolicy({
      db, accountId:req.accountId, jobId:req.params.id,
      policy:req.body?.policy, actor:req.user?.email || req.user?.id
    });
    const job = await db.prepare("SELECT amount,depositPolicy FROM jobs WHERE id=? AND account_id=?")
      .get(req.params.id,req.accountId);
    return res.json({success:true,...result,terms:depositTerms(job)});
  } catch(error) {
    if(error instanceof DepositPolicyError)
      return res.status(error.status).json({error:error.code,code:error.code});
    logger.error("[Tiquet Deposit] Review selection failed",{
      code:error?.code||error?.name||"unknown"
    });
    return res.status(503).json({error:"Deposit terms temporarily unavailable."});
  }
});

// Financial adjustments are evidence records, not refund-provider instructions.
app.get("/api/jobs/:id/payment-adjustments",authenticateToken,requireAdmin,async(req,res)=>{
  try{
    const result=await db.transaction(async tx=>{
      await assertLinkedFinanceOwner(tx,req.accountId,req.user.id);
      const position=await paymentPosition(tx,req.accountId,req.params.id);
      const adjustments=await tx.prepare("SELECT id,kind,payment_id,amount_minor,currency,evidence_reference,reason,fingerprint,state,proposed_by,proposed_at,approved_by,approved_at FROM payment_adjustments WHERE account_id=? AND job_id=? ORDER BY proposed_at,id").all(req.accountId,req.params.id);
      return {position,adjustments};
    })();
    res.setHeader("Cache-Control","no-store");
    return res.json(result);
  }catch(error){return workflowErrorResponse(res,error);}
});
app.post("/api/jobs/:id/payment-adjustments",authenticateToken,requireAdmin,async(req,res)=>{
  try{
    const b=req.body||{};
    return res.status(201).json(await proposePaymentAdjustment(db,{accountId:req.accountId,
      jobId:req.params.id,actor:req.user.id,requestId:b.requestId,kind:b.kind,
      paymentId:b.paymentId??null,amountMinor:b.amountMinor,currency:b.currency,
      evidenceReference:b.evidenceReference,reason:b.reason}));
  }catch(error){return workflowErrorResponse(res,error);}
});
app.post("/api/jobs/:id/finance-review/resolve",authenticateToken,requireAdmin,async(req,res)=>{
  try{
    const result=await resolveTiquetFinanceReview(db,{accountId:req.accountId,jobId:req.params.id,
      actor:req.user.id,evidenceReference:req.body?.evidenceReference,reason:req.body?.reason});
    return res.json(result);
  }catch(error){return workflowErrorResponse(res,error);}
});

app.post("/api/jobs/:id/payment-adjustments/:adjustmentId/approve",authenticateToken,requireAdmin,async(req,res)=>{
  try{
    return res.json(await approvePaymentAdjustment(db,{accountId:req.accountId,
      jobId:req.params.id,actor:req.user.id,adjustmentId:req.params.adjustmentId,
      expectedFingerprint:req.body?.fingerprint}));
  }catch(error){return workflowErrorResponse(res,error);}
});

app.post("/api/payments", authenticateToken, requireAnyPagePermission("invoices"), async (req, res) => {
  const body = sanitizeObject(req.body || {});
  const jobId = String(body.jobId || "").trim();
  const amount = Number(body.amount);
  const method = String(body.method || "").trim();
  const reference = String(body.reference || "").trim().slice(0, 120) || null;
  const note = String(body.note || "").trim().slice(0, 500) || null;
  const receivedAt = body.receivedAt ? new Date(body.receivedAt) : new Date();
  // External card receipts must use the independently verified provider flow, never manual entry.
  const allowedMethods = new Set(["cash", "bank_transfer", "cheque", "other"]);

  if (!jobId || !Number.isFinite(amount) || amount <= 0) {
    return badRequest(res, "A valid job and payment amount are required");
  }
  if (!allowedMethods.has(method)) return badRequest(res, "Invalid payment method");
  if(method==="bank_transfer"&&!reference)return badRequest(res,"A verified bank transfer reference is required.");
  try{moneyMinor(amount);}catch{return badRequest(res,"Use an exact amount with no more than two decimal places.");}
  if (Number.isNaN(receivedAt.getTime()) || receivedAt.getTime() > Date.now() + 24 * 60 * 60 * 1000) {
    return badRequest(res, "Invalid payment date");
  }

  try {
    const result = await db.transaction(async tx=>{
      const job=await tx.prepare("SELECT * FROM jobs WHERE id=? AND account_id=? FOR UPDATE").get(jobId,req.accountId);
      const reject=(statusCode,code,message)=>{throw Object.assign(new Error(message),{statusCode,code});};
      if(!job)reject(404,"JOB_NOT_FOUND","Job not found.");
      if(job.status==="cancelled")reject(409,"CANCELLED_TICKET","Cannot record payment against a cancelled ticket.");
      const jobValue=Number(job.amount);
      if(!Number.isFinite(jobValue)||jobValue<=0)reject(409,"JOB_AMOUNT_REQUIRED","Record the agreed job amount first.");
      const settings=await tx.prepare("SELECT currency FROM settings WHERE account_id=?").get(req.accountId);
      if(!["XCD","USD"].includes(settings?.currency))reject(409,"CURRENCY_REQUIRED","Record the actual workspace currency.");
      if(method==="card_external"&&reference){
        await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))",['wipay:transaction:'+reference]);
        const provider=await tx.prepare("SELECT payment_id FROM verified_provider_payment_receipts WHERE provider_transaction_id=?").get(reference);
        if(provider)reject(409,"PROVIDER_REFERENCE_CONFLICT","Provider receipt already recorded; reconcile before proceeding.");
      }
      if(method==="bank_transfer"){
        // Account-wide lock prevents one bank reference being posted to two jobs.
        await tx.prepare("SELECT pg_advisory_xact_lock(hashtext(?))").get(JSON.stringify([req.accountId,"bank_transfer",reference]));
        const duplicate=await tx.prepare("SELECT id,jobId,amount FROM payments WHERE account_id=? AND method='bank_transfer' AND reference=? AND status='recorded'").get(req.accountId,reference);
        if(duplicate){
          if(duplicate.jobId!==job.id||moneyMinor(Number(duplicate.amount))!==moneyMinor(amount))
            reject(409,"PAYMENT_REFERENCE_CONFLICT","Bank reference already recorded; reconcile before proceeding.");
          return {job,id:duplicate.id,duplicate:true};
        }
      }
      const position=await paymentPosition(tx,req.accountId,job.id);
      const alreadyPaidMinor=position.paidMinor;
      const amountMinor=moneyMinor(amount),valueMinor=position.invoiceMinor;
      if(position.status==='overpayment')reject(409,"OVERPAYMENT_REVIEW","Reconcile existing overpayment before recording a new manual payment.");
      if(alreadyPaidMinor>=valueMinor)reject(409,"ALREADY_PAID","Job is already fully paid.");
      if(amountMinor>valueMinor-alreadyPaidMinor)reject(409,"OVERPAYMENT","Payment exceeds outstanding balance.");
      const id=uuidv4(),recordedAt=new Date().toISOString(),ffproEventId=generateEventId();
      await tx.prepare(`INSERT INTO payments (id,jobId,amount,method,reference,note,receivedAt,recordedAt,recordedBy,status,ffproSyncStatus,ffproEventId,account_id,payment_currency)
        VALUES (?,?,?,?,?,?,?,?,?,'recorded','pending',?,?,?)`).run(id,job.id,amount,method,reference,note,receivedAt.toISOString(),recordedAt,req.user?.email||req.user?.id,ffproEventId,req.accountId,settings.currency);
      const totalPaid=(alreadyPaidMinor+amountMinor)/100;
      const terms=depositTerms(job);
      if(terms.amount>0&&totalPaid+0.005>=terms.amount&&!job.depositPaid)
        await tx.prepare("UPDATE jobs SET depositPaid=1 WHERE id=? AND account_id=?").run(job.id,req.accountId);
      // Record payment and release planning in the same transaction.
      // The planning outbox has a unique (account_id,job_id) constraint.
      if(job.quoteApproved && job.depositPolicy==="twenty_percent" &&
         terms.amount>0 && totalPaid+0.005>=terms.amount){
        await queueTiquetPlanningApproval(tx,{
          jobId:job.id,accountId:req.accountId,approvedAt:recordedAt
        });
      }
      await tx.prepare('INSERT INTO activity_logs (id,job_id,action,timestamp,"user",account_id) VALUES (?,?,?,?,?,?)')
        .run(uuidv4(),job.id,`Payment recorded: ${amount.toFixed(2)} via ${method.replace(/_/g," ")}`,recordedAt,req.user?.email||req.user?.id,req.accountId);
      return {job,id,ffproEventId,totalPaid,jobValue:valueMinor/100,duplicate:false};
    })();
    const {job,id,ffproEventId,totalPaid,jobValue}=result;
    if(result.duplicate){
      const payment=await db.prepare("SELECT * FROM payments WHERE id=? AND account_id=?").get(id,req.accountId);
      return res.json({payment,job,summary:await paymentSummary(job),alreadyRecorded:true});
    }

    const settings = await db.prepare("SELECT currency FROM settings WHERE account_id = ?").get(req.accountId);
    await safeQueuePlatformEvent({
      accountId: req.accountId,
      type: "payment.recorded",
      subjectId: id,
      correlationId: ffproEventId,
      occurredAt: receivedAt.toISOString(),
      payload: {
        jobId: job.id,
        title: job.title,
        amount,
        currency: settings?.currency || "USD",
        method,
        reference
      }
    });

    // Settlement is retained even when acceptance/issuance is pending.
    // Never claim delivery merely because money arrived.
    if(totalPaid+0.005>=jobValue && ["invoiced","completed"].includes(job.status)&&job.invoiceSentAt){
      try{await assertDeliveryAccepted(db,req.accountId,job.id);
        await updateJobStage(job.id,"paid",req.accountId,req.user?.email||"Team");
      }catch(error){logger.warn("Payment recorded; lifecycle requires reconciliation",{jobId:job.id,code:error?.code||"DELIVERY_OR_STAGE_PENDING"});}
    }

    triggerFfproPaymentSync(id, req.accountId).catch(err => {
      logger.error(`[FFPRO Gateway] Unexpected error syncing payment ${id}: ${err.message}`);
    });

    const payment = await db.prepare("SELECT * FROM payments WHERE id = ? AND account_id = ?").get(id, req.accountId);
    const refreshedJob = await db.prepare("SELECT * FROM jobs WHERE id = ? AND account_id = ?").get(job.id, req.accountId);
    res.status(201).json({
      payment,
      job: refreshedJob,
      summary: await paymentSummary(refreshedJob)
    });
  } catch (error) {
    if(error?.statusCode)return res.status(error.statusCode).json({error:error.message,code:error.code});
    res.status(500).json({ error: isProduction ? "Internal Server Error" : error.message });
  }
});

// Get business settings
app.get("/api/settings", authenticateToken, async (req, res) => {
  try {
    const settings = await db.prepare("SELECT * FROM settings WHERE account_id = ? LIMIT 1").get(req.accountId);
    res.json(settings || {});
  } catch (error) {
    res.status(500).json({
      error: isProduction ? "Internal Server Error" : error.message
    });
  }
});

// Update business settings
app.put("/api/settings", authenticateToken, requireAdmin, async (req, res) => {
  const {
    name,
    address,
    email,
    phone,
    logoUrl,
    website,
    paymentTerms,
    currency,
    taxRate,
    invoiceCopyEmail
  } = sanitizeObject(req.body);
  let copyAddress;
  try {
    copyAddress = invoiceCopyEmail === undefined ? undefined : normalizeInvoiceCopyEmail(invoiceCopyEmail);
  } catch (error) {
    return badRequest(res, error.message);
  }
  try {
    const existing = await db.prepare("SELECT id FROM settings WHERE account_id = ?").get(req.accountId);
    if (existing) {
      await db.prepare(`
                UPDATE settings 
                SET name = ?, address = ?, email = ?, phone = ?, logoUrl = ?, website = ?, paymentTerms = ?, currency = ?, taxRate = ?,
                    invoiceCopyEmail = COALESCE(?, invoiceCopyEmail)
                WHERE account_id = ?
            `).run(name, address, email, phone, logoUrl, website, paymentTerms, currency, taxRate, copyAddress === undefined ? null : copyAddress, req.accountId);
    } else {
      await db.prepare(`
                INSERT INTO settings (id, name, address, email, phone, logoUrl, website, paymentTerms, currency, taxRate, invoiceCopyEmail, account_id)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(uuidv4(), name, address, email, phone, logoUrl, website, paymentTerms, currency, taxRate, copyAddress === undefined ? "" : copyAddress, req.accountId);
    }
    res.json(await db.prepare("SELECT * FROM settings WHERE account_id = ?").get(req.accountId));
  } catch (error) {
    res.status(500).json({
      error: isProduction ? "Internal Server Error" : error.message
    });
  }
});

// --- Business logo upload (public read — see PUBLIC_LOGOS_DIR comment above) ---

const ALLOWED_LOGO_MIME_TO_EXT = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif'
};
const logoUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 5 * 1024 * 1024
  },
  fileFilter: (req, file, cb) => {
    if (!ALLOWED_LOGO_MIME_TO_EXT[file.mimetype]) {
      return cb(new Error('Logo must be a PNG, JPEG, WEBP, or GIF image'));
    }
    cb(null, true);
  }
});
app.post("/api/settings/logo", authenticateToken, requireAdmin, uploadLimiter, (req, res) => {
  logoUpload.single('logo')(req, res, async err => {
    if (err) return badRequest(res, err.message || 'Upload failed');
    if (!req.file) return badRequest(res, 'No logo file provided');
    try {
      const ext = ALLOWED_LOGO_MIME_TO_EXT[req.file.mimetype];
      const filename = `${req.accountId}${ext}`;

      // Remove any previous logo for this account, including under a
      // different extension than the new upload, so old files don't
      // pile up in a publicly-servable folder.
      for (const oldExt of Object.values(ALLOWED_LOGO_MIME_TO_EXT)) {
        const oldPath = path.join(PUBLIC_LOGOS_DIR, `${req.accountId}${oldExt}`);
        if (fs.existsSync(oldPath)) fs.unlinkSync(oldPath);
      }
      fs.writeFileSync(path.join(PUBLIC_LOGOS_DIR, filename), req.file.buffer);
      const logoUrl = `/public/logos/${filename}?v=${Date.now()}`;
      const existing = await db.prepare("SELECT id FROM settings WHERE account_id = ?").get(req.accountId);
      if (existing) {
        await db.prepare("UPDATE settings SET logoUrl = ? WHERE account_id = ?").run(logoUrl, req.accountId);
      } else {
        await db.prepare("INSERT INTO settings (id, logoUrl, account_id) VALUES (?, ?, ?)").run(uuidv4(), logoUrl, req.accountId);
      }
      res.json(await db.prepare("SELECT * FROM settings WHERE account_id = ?").get(req.accountId));
    } catch (error) {
      res.status(500).json({
        error: isProduction ? "Internal Server Error" : error.message
      });
    }
  });
});

// Public, unauthenticated — see PUBLIC_LOGOS_DIR comment above for why this
// one route is a deliberate exception. Filename is strictly whitelisted
// (accountId + one of exactly four extensions) so it can only ever resolve
// inside PUBLIC_LOGOS_DIR — no path traversal surface.
const LOGO_FILENAME_RE = /^[a-zA-Z0-9-]+\.(png|jpe?g|webp|gif)$/;
app.get("/public/logos/:filename", (req, res) => {
  const {
    filename
  } = req.params;
  if (!LOGO_FILENAME_RE.test(filename)) return res.status(400).end();
  const filePath = path.join(PUBLIC_LOGOS_DIR, filename);
  if (!fs.existsSync(filePath)) return res.status(404).end();
  res.set('Cache-Control', 'public, max-age=31536000, immutable');
  res.sendFile(filePath);
});

// Get all employees
app.get("/api/employees", authenticateToken, requireAnyPagePermission("payroll"), async (req, res) => {
  try {
    const employees = await db.prepare("SELECT * FROM employees WHERE account_id = ?").all(req.accountId);
    res.json(employees.map(e => ({
      ...e,
      timeCards: e.timeCards ? JSON.parse(e.timeCards) : []
    })));
  } catch (error) {
    res.status(500).json({
      error: isProduction ? "Internal Server Error" : error.message
    });
  }
});

// Create an employee. Accepts an optional client-supplied id so the frontend
// (which generates ids locally for optimistic UI) stays in sync with what's
// actually persisted, rather than drifting from a server-generated id.
app.post("/api/employees", authenticateToken, requireAnyPagePermission("payroll"), async (req, res) => {
  const body = sanitizeObject(req.body);
  const {
    name,
    role,
    salary,
    hourlyRate,
    hoursWorked,
    workerType,
    paymentMethod,
    status
  } = body;
  if (!name || !role || !workerType || !paymentMethod) return badRequest(res, "Missing required employee fields");
  try {
    const id = isNonEmptyString(req.body.id) && isValidUUID(req.body.id) ? req.body.id : uuidv4();
    await db.prepare(`
            INSERT INTO employees (id, name, role, salary, hourlyRate, hoursWorked, workerType, paymentMethod, status, isCheckedIn, account_id)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
        `).run(id, name, role, salary || 0, hourlyRate || null, hoursWorked || 0, workerType, paymentMethod, status || "active", req.accountId);
    const created = await db.prepare("SELECT * FROM employees WHERE id = ?").get(id);
    res.status(201).json({
      ...created,
      timeCards: []
    });
  } catch (error) {
    res.status(500).json({
      error: isProduction ? "Internal Server Error" : error.message
    });
  }
});

// Update an employee — also used to append time cards (client sends full
// timeCards array; server stores it as JSON since sqlite has no array type).
app.put("/api/employees/:id", authenticateToken, requireAnyPagePermission("payroll"), async (req, res) => {
  const {
    id
  } = req.params;
  const body = sanitizeObject(req.body);
  const {
    name,
    role,
    salary,
    hourlyRate,
    hoursWorked,
    workerType,
    paymentMethod,
    status,
    isCheckedIn,
    lastCheckIn
  } = body;
  try {
    const timeCardsJson = Array.isArray(req.body.timeCards) ? JSON.stringify(req.body.timeCards) : undefined;
    const existing = await db.prepare("SELECT * FROM employees WHERE id = ? AND account_id = ?").get(id, req.accountId);
    if (!existing) return res.status(404).json({
      error: "Employee not found"
    });
    await db.prepare(`
            UPDATE employees SET name = ?, role = ?, salary = ?, hourlyRate = ?, hoursWorked = ?,
              workerType = ?, paymentMethod = ?, status = ?, isCheckedIn = ?, lastCheckIn = ?,
              timeCards = COALESCE(?, timeCards)
            WHERE id = ? AND account_id = ?
        `).run(name ?? existing.name, role ?? existing.role, salary ?? existing.salary, hourlyRate ?? existing.hourlyRate, hoursWorked ?? existing.hoursWorked, workerType ?? existing.workerType, paymentMethod ?? existing.paymentMethod, status ?? existing.status, isCheckedIn ?? existing.isCheckedIn, lastCheckIn ?? existing.lastCheckIn, timeCardsJson, id, req.accountId);
    const updated = await db.prepare("SELECT * FROM employees WHERE id = ?").get(id);
    res.json({
      ...updated,
      timeCards: updated.timeCards ? JSON.parse(updated.timeCards) : []
    });
  } catch (error) {
    res.status(500).json({
      error: isProduction ? "Internal Server Error" : error.message
    });
  }
});
app.delete("/api/employees/:id", authenticateToken, requireAnyPagePermission("payroll"), async (req, res) => {
  const {
    id
  } = req.params;
  try {
    const result = await db.prepare("DELETE FROM employees WHERE id = ? AND account_id = ?").run(id, req.accountId);
    if (result.changes === 0) return res.status(404).json({
      error: "Employee not found"
    });
    res.json({
      success: true
    });
  } catch (error) {
    res.status(500).json({
      error: isProduction ? "Internal Server Error" : error.message
    });
  }
});

// --- Payroll records ---
app.get("/api/payroll", authenticateToken, requireAnyPagePermission("payroll"), async (req, res) => {
  try {
    const records = await db.prepare("SELECT * FROM payroll_records WHERE account_id = ? ORDER BY date DESC").all(req.accountId);
    res.json(records);
  } catch (error) {
    res.status(500).json({
      error: isProduction ? "Internal Server Error" : error.message
    });
  }
});
app.post("/api/payroll", authenticateToken, requireAnyPagePermission("payroll"), async (req, res) => {
  const body = sanitizeObject(req.body);
  const {
    employeeId,
    employeeName,
    amount,
    date,
    status
  } = body;
  if (!employeeId || !employeeName || amount == null || !date) return badRequest(res, "Missing required payroll fields");
  try {
    const employee = await db.prepare("SELECT id FROM employees WHERE id = ? AND account_id = ?").get(employeeId, req.accountId);
    if (!employee) return badRequest(res, "Unknown employee");
    const id = isNonEmptyString(req.body.id) && isValidUUID(req.body.id) ? req.body.id : uuidv4();
    await db.prepare(`
            INSERT INTO payroll_records (id, employeeId, employeeName, amount, date, status, account_id)
            VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(id, employeeId, employeeName, amount, date, status || "pending", req.accountId);
    logger.audit('payroll_record_created', {
      accountId: req.accountId,
      employeeId,
      amount
    });
    const created = await db.prepare("SELECT * FROM payroll_records WHERE id = ?").get(id);
    res.status(201).json(created);
  } catch (error) {
    res.status(500).json({
      error: isProduction ? "Internal Server Error" : error.message
    });
  }
});
app.put("/api/payroll/:id", authenticateToken, requireAnyPagePermission("payroll"), async (req, res) => {
  const {
    id
  } = req.params;
  const {
    status
  } = sanitizeObject(req.body);
  try {
    const result = await db.prepare("UPDATE payroll_records SET status = ? WHERE id = ? AND account_id = ?").run(status, id, req.accountId);
    if (result.changes === 0) return res.status(404).json({
      error: "Payroll record not found"
    });
    logger.audit('payroll_record_updated', {
      accountId: req.accountId,
      id,
      status
    });
    res.json({
      success: true
    });
  } catch (error) {
    res.status(500).json({
      error: isProduction ? "Internal Server Error" : error.message
    });
  }
});

// --- Team user management (distinct from /api/auth/*: these are teammates
// within the current account, managed by an Admin) ---
app.get("/api/team-management-mode", authenticateToken, async (req, res) => {
  try {
    const account = await db.prepare("SELECT hub_organization_id FROM accounts WHERE id = ?").get(req.accountId);
    res.json({
      managedByHub: Boolean(account?.hub_organization_id),
      hubUrl: hubPublicUrl()
    });
  } catch (error) {
    res.status(500).json({ error: isProduction ? "Internal Server Error" : error.message });
  }
});

const requireLocalTeamManagement = async (req, res, next) => {
  try {
    const account = await db.prepare("SELECT hub_organization_id FROM accounts WHERE id = ?").get(req.accountId);
    if (account?.hub_organization_id) {
      return res.status(410).json({
        error: "Team seats and Tiquet access are managed through V79 Hub for this workspace.",
        code: "HUB_TEAM_MANAGED",
        hubUrl: hubPublicUrl()
      });
    }
    next();
  } catch (error) {
    res.status(500).json({ error: isProduction ? "Internal Server Error" : error.message });
  }
};

app.get("/api/users", authenticateToken, requireAdmin, async (req, res) => {
  try {
    const users = await db.prepare("SELECT id, name, email, role, permissions FROM users WHERE account_id = ?").all(req.accountId);
    res.json(users.map(u => ({
      ...u,
      permissions: u.permissions ? JSON.parse(u.permissions) : []
    })));
  } catch (error) {
    res.status(500).json({
      error: isProduction ? "Internal Server Error" : error.message
    });
  }
});

// Invite a new teammate: creates a real login account with a random temporary
// password, emailed to them, and forces a password change on first login.
app.post("/api/users", authenticateToken, requireAdmin, requireLocalTeamManagement, async (req, res) => {
  const {
    name,
    email,
    role,
    permissions
  } = sanitizeObject(req.body);
  if (!name || !email || !role) return badRequest(res, "Name, email, and role are required");
  if (!isValidEmail(email)) return badRequest(res, "Invalid email format");
  try {
    const existing = await db.prepare("SELECT id FROM users WHERE email = ?").get(email);
    if (existing) return badRequest(res, "A user with that email already exists");
    const tempPassword = crypto.randomBytes(9).toString("base64url");
    const hashedPassword = await bcrypt.hash(tempPassword, 12);
    const id = uuidv4();
    await db.prepare(`
            INSERT INTO users (id, name, email, role, password_hash, permissions, must_change_password, account_id)
            VALUES (?, ?, ?, ?, ?, ?, 1, ?)
        `).run(id, name, email, role, hashedPassword, JSON.stringify(Array.isArray(permissions) ? permissions : []), req.accountId);
    try {
      await sendUserInvite(email, name, role, tempPassword);
    } catch (mailErr) {
      logger.error(`Failed to send invite email to ${email}: ${mailErr.message}`);
    }
    logger.audit('user_invited', {
      accountId: req.accountId,
      invitedEmail: email,
      role
    });
    res.status(201).json({
      id,
      name,
      email,
      role,
      permissions: permissions || []
    });
  } catch (error) {
    res.status(500).json({
      error: isProduction ? "Internal Server Error" : error.message
    });
  }
});
app.put("/api/users/:id", authenticateToken, requireAdmin, requireLocalTeamManagement, async (req, res) => {
  const {
    id
  } = req.params;
  const {
    name,
    role,
    permissions
  } = sanitizeObject(req.body);
  try {
    const existing = await db.prepare("SELECT * FROM users WHERE id = ? AND account_id = ?").get(id, req.accountId);
    if (!existing) return res.status(404).json({
      error: "User not found"
    });
    await db.prepare("UPDATE users SET name = ?, role = ?, permissions = ? WHERE id = ? AND account_id = ?").run(name ?? existing.name, role ?? existing.role, JSON.stringify(Array.isArray(permissions) ? permissions : []), id, req.accountId);
    logger.audit('user_updated', {
      accountId: req.accountId,
      userId: id
    });
    res.json({
      success: true
    });
  } catch (error) {
    res.status(500).json({
      error: isProduction ? "Internal Server Error" : error.message
    });
  }
});
app.delete("/api/users/:id", authenticateToken, requireAdmin, requireLocalTeamManagement, async (req, res) => {
  const {
    id
  } = req.params;
  if (id === req.user.id) return badRequest(res, "You cannot remove your own account");
  try {
    const result = await db.prepare("DELETE FROM users WHERE id = ? AND account_id = ?").run(id, req.accountId);
    if (result.changes === 0) return res.status(404).json({
      error: "User not found"
    });
    logger.audit('user_removed', {
      accountId: req.accountId,
      userId: id
    });
    res.json({
      success: true
    });
  } catch (error) {
    res.status(500).json({
      error: isProduction ? "Internal Server Error" : error.message
    });
  }
});

// --- General file repository (not tied to a specific job) ---
const generalUpload = multer({
  dest: path.join(UPLOADS_ROOT, "general"),
  limits: {
    fileSize: 50 * 1024 * 1024
  }
});
app.get("/api/files", authenticateToken, requireAnyPagePermission("files"), async (req, res) => {
  try {
    const files = await db.prepare("SELECT * FROM files WHERE account_id = ? ORDER BY uploadedAt DESC").all(req.accountId);
    res.json(files);
  } catch (error) {
    res.status(500).json({
      error: isProduction ? "Internal Server Error" : error.message
    });
  }
});
app.post("/api/files", authenticateToken, requireAnyPagePermission("files"), uploadLimiter, generalUpload.array("files", 20), async (req, res) => {
  try {
    // NOTE: this used to be a non-async handler that did
    // `(req.files || []).map(async f => {...})` and immediately responded
    // with that array — since `.map` doesn't wait for its async callbacks,
    // the response went out full of pending Promises (which serialize to
    // `{}`) before the DB insert or the file rename had actually happened,
    // and any error inside the map was an unhandled rejection instead of
    // hitting the catch block below. Awaiting Promise.all fixes all three.
    const uploaded = await Promise.all((req.files || []).map(async f => {
      const id = uuidv4();
      const record = {
        id,
        name: f.originalname,
        size: f.size,
        type: f.mimetype,
        uploadedAt: new Date().toISOString(),
        uploadedBy: req.user.email,
        jobId: null,
        account_id: req.accountId,
        storedName: f.filename
      };
      await db.prepare(`
                INSERT INTO files (id, name, size, type, uploadedAt, uploadedBy, jobId, account_id)
                VALUES (@id, @name, @size, @type, @uploadedAt, @uploadedBy, @jobId, @account_id)
            `).run(record);
      fs.renameSync(f.path, path.join(path.dirname(f.path), id));
      return record;
    }));
    res.status(201).json(uploaded);
  } catch (error) {
    res.status(500).json({
      error: isProduction ? "Internal Server Error" : error.message
    });
  }
});
app.get("/api/files/:id/download", authenticateToken, requireAnyPagePermission("files"), async (req, res) => {
  const {
    id
  } = req.params;
  try {
    const file = await db.prepare("SELECT * FROM files WHERE id = ? AND account_id = ?").get(id, req.accountId);
    if (!file) return res.status(404).json({
      error: "File not found"
    });
    const storedPath = path.join(UPLOADS_ROOT, "general", id);
    if (!fs.existsSync(storedPath)) return res.status(404).json({
      error: "File content missing on disk"
    });
    res.setHeader("Content-Disposition", `attachment; filename="${encodeURIComponent(file.name)}"`);
    res.setHeader("Content-Type", file.type || "application/octet-stream");
    fs.createReadStream(storedPath).pipe(res);
  } catch (error) {
    res.status(500).json({
      error: isProduction ? "Internal Server Error" : error.message
    });
  }
});
app.delete("/api/files/:id", authenticateToken, requireAnyPagePermission("files"), async (req, res) => {
  const {
    id
  } = req.params;
  try {
    const file = await db.prepare("SELECT * FROM files WHERE id = ? AND account_id = ?").get(id, req.accountId);
    if (!file) return res.status(404).json({
      error: "File not found"
    });
    await db.prepare("DELETE FROM files WHERE id = ? AND account_id = ?").run(id, req.accountId);
    const storedPath = path.join(UPLOADS_ROOT, "general", id);
    if (fs.existsSync(storedPath)) fs.unlinkSync(storedPath);
    res.json({
      success: true
    });
  } catch (error) {
    res.status(500).json({
      error: isProduction ? "Internal Server Error" : error.message
    });
  }
});

// Get all clients with job summary
app.get("/api/clients", authenticateToken, requireAnyPagePermission("clients", "jobs", "new-request"), async (req, res) => {
  try {
    const clients = await db.prepare("SELECT * FROM clients WHERE account_id = ? ORDER BY name ASC").all(req.accountId);
    const clientsWithStats = await Promise.all(clients.map(async c => {
      const jobs = await db.prepare("SELECT id, title, status, amount, createdAt, dueDate, priority, assignedTo FROM jobs WHERE client = ? AND account_id = ?").all(c.name, req.accountId);
      const totalRevenue = jobs.reduce((sum, j) => sum + (j.amount || 0), 0);
      const activeJobs = jobs.filter(j => !['completed', 'invoiced'].includes(j.status)).length;
      return {
        ...c,
        jobs,
        totalJobs: jobs.length,
        activeJobs,
        totalRevenue
      };
    }));
    res.json(clientsWithStats);
  } catch (error) {
    res.status(500).json({
      error: isProduction ? "Internal Server Error" : error.message
    });
  }
});

// Public URL for the company's main marketing site — included in the welcome
// email. Distinct from APP_BASE_URL, which is this app's own portal domain.
const COMPANY_WEBSITE_URL = process.env.COMPANY_WEBSITE_URL || 'https://v79sl.com';
const APP_BASE_URL_FOR_TEMPLATES = (process.env.APP_BASE_URL || 'http://localhost:3000').replace(/\/$/, '');

// Renders and sends the account's 'welcome' template to a newly-created
// client. Fire-and-forget by design (see call sites) — a slow or failed SMTP
// send must never block or fail client creation itself.
function optInButtonHtml(optInLink) {
  return `<a href="${optInLink}" style="display:inline-block;background:#3b82f6;color:#ffffff;padding:14px 28px;border-radius:6px;text-decoration:none;font-weight:600;font-size:15px">Yes, send me the newsletter</a>`;
}
async function sendWelcomeEmailForClient(client, accountId) {
  const template = await db.prepare("SELECT * FROM email_templates WHERE account_id = ? AND type = 'welcome'").get(accountId);
  if (!template || !template.subject || !template.body) return {
    success: false,
    error: 'No welcome template configured'
  };
  const settings = await db.prepare("SELECT * FROM settings WHERE account_id = ?").get(accountId);
  const optInLink = `${APP_BASE_URL_FOR_TEMPLATES}/api/newsletter/confirm/${client.newsletterOptInToken}`;
  const vars = {
    client_name: client.name || '',
    company_name: settings?.name || '',
    company_address: settings?.address || '',
    company_phone: settings?.phone || '',
    company_email: settings?.email || '',
    site_url: settings?.website || COMPANY_WEBSITE_URL,
    opt_in_link: optInLink
  };
  const {
    subject,
    html
  } = renderEmailFromPlainTemplate(template.subject, template.body, vars, {
    ctaHtml: optInButtonHtml(optInLink)
  });
  return sendTemplated(client.email, subject, html);
}

// Create a new client
app.post("/api/clients", authenticateToken, requireAnyPagePermission("clients"), async (req, res) => {
  const {
    name,
    company,
    email,
    phone,
    address,
    industryId
  } = sanitizeObject(req.body);
  if (!name || !email) return badRequest(res, "Name and email are required");
  if (!isValidEmail(email)) return badRequest(res, "Invalid email format");
  try {
    const id = isNonEmptyString(req.body.id) ? String(req.body.id).slice(0, 64) : uuidv4();
    const createdAt = new Date().toISOString();
    const newsletterOptInToken = uuidv4();
    await db.prepare("INSERT INTO clients (id, name, company, email, phone, address, industryId, newsletterOptInToken, newsletterOptIn, createdAt, account_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)").run(id, name, company || null, email, phone || null, address || null, industryId || null, newsletterOptInToken, createdAt, req.accountId);
    const newClient = await db.prepare("SELECT * FROM clients WHERE id = ?").get(id);
    await safeQueuePlatformEvent({
      accountId: req.accountId,
      type: "customer.created",
      subjectId: id,
      occurredAt: createdAt,
      payload: { company: newClient.company || newClient.name }
    });

    // Awaited, not fire-and-forget: this was previously "fire and
    // forget with a console.log", which meant a failed or skipped
    // welcome email (e.g. SMTP not configured) was invisible to the
    // admin — client creation always looked like it fully succeeded
    // even when no email went anywhere. A single email is small enough
    // to safely await (unlike the newsletter broadcast, which can be
    // hundreds) — worst case this adds a second or two to client
    // creation, not a real cost.
    let welcomeEmail = {
      sent: false,
      skipped: false,
      error: null
    };
    try {
      const result = await sendWelcomeEmailForClient(newClient, req.accountId);
      welcomeEmail = {
        sent: !!result.success && !result.skipped,
        skipped: !!result.skipped,
        error: result.error || null
      };
      console.log(`📧 Welcome email ${result.skipped ? 'skipped (SMTP not configured)' : result.success ? 'sent' : 'failed'} to ${newClient.email}`);
    } catch (e) {
      welcomeEmail = {
        sent: false,
        skipped: false,
        error: e.message
      };
      console.error('Welcome email error:', e);
    }
    res.status(201).json({
      ...newClient,
      jobs: [],
      totalJobs: 0,
      activeJobs: 0,
      totalRevenue: 0,
      welcomeEmail
    });
  } catch (error) {
    res.status(500).json({
      error: isProduction ? "Internal Server Error" : error.message
    });
  }
});

// Update client contact info
app.put("/api/clients/:id", authenticateToken, requireAnyPagePermission("clients"), async (req, res) => {
  const {
    id
  } = req.params;
  const {
    name,
    phone,
    company,
    notes,
    email,
    address,
    industryId
  } = sanitizeObject(req.body);
  if (!isNonEmptyString(name)) return badRequest(res, "Name is required");
  if (email && !isValidEmail(email)) return badRequest(res, "Invalid email format");
  try {
    const result = await db.prepare("UPDATE clients SET name = ?, phone = ?, company = ?, notes = ?, email = ?, address = ?, industryId = ? WHERE id = ? AND account_id = ?").run(name, phone || null, company || null, notes || null, email || null, address || null, industryId || null, id, req.accountId);
    if (result.changes === 0) return res.status(404).json({
      error: "Client not found"
    });
    res.json(await db.prepare("SELECT * FROM clients WHERE id = ?").get(id));
  } catch (error) {
    res.status(500).json({
      error: isProduction ? "Internal Server Error" : error.message
    });
  }
});

// Delete a client
app.delete("/api/clients/:id", authenticateToken, requireAnyPagePermission("clients"), async (req, res) => {
  const {
    id
  } = req.params;
  try {
    const result = await db.prepare("DELETE FROM clients WHERE id = ? AND account_id = ?").run(id, req.accountId);
    if (result.changes === 0) return res.status(404).json({
      error: "Client not found"
    });
    res.json({
      success: true
    });
  } catch (error) {
    res.status(500).json({
      error: isProduction ? "Internal Server Error" : error.message
    });
  }
});

// ── Industries (editable dropdown for client grouping) ─────────────────────────

app.get("/api/industries", authenticateToken, requireAnyPagePermission("clients"), async (req, res) => {
  try {
    const rows = await db.prepare("SELECT * FROM industries WHERE account_id = ? ORDER BY name ASC").all(req.accountId);
    res.json(rows);
  } catch (error) {
    res.status(500).json({
      error: isProduction ? "Internal Server Error" : error.message
    });
  }
});
app.post("/api/industries", authenticateToken, requireAnyPagePermission("clients"), async (req, res) => {
  const {
    name
  } = sanitizeObject(req.body);
  if (!isNonEmptyString(name)) return badRequest(res, "Industry name is required");
  try {
    const id = uuidv4();
    await db.prepare("INSERT INTO industries (id, name, account_id) VALUES (?, ?, ?)").run(id, name.slice(0, 120), req.accountId);
    res.status(201).json(await db.prepare("SELECT * FROM industries WHERE id = ?").get(id));
  } catch (error) {
    res.status(500).json({
      error: isProduction ? "Internal Server Error" : error.message
    });
  }
});
app.put("/api/industries/:id", authenticateToken, requireAnyPagePermission("clients"), async (req, res) => {
  const {
    id
  } = req.params;
  const {
    name
  } = sanitizeObject(req.body);
  if (!isNonEmptyString(name)) return badRequest(res, "Industry name is required");
  try {
    const result = await db.prepare("UPDATE industries SET name = ? WHERE id = ? AND account_id = ?").run(name.slice(0, 120), id, req.accountId);
    if (result.changes === 0) return res.status(404).json({
      error: "Industry not found"
    });
    res.json(await db.prepare("SELECT * FROM industries WHERE id = ?").get(id));
  } catch (error) {
    res.status(500).json({
      error: isProduction ? "Internal Server Error" : error.message
    });
  }
});
app.delete("/api/industries/:id", authenticateToken, requireAnyPagePermission("clients"), async (req, res) => {
  const {
    id
  } = req.params;
  try {
    // Clients referencing this industry just fall back to "no industry"
    // rather than blocking the delete — there's no FK constraint forcing
    // either choice, so this is the friendlier default for an admin
    // cleaning up their list.
    await db.prepare("UPDATE clients SET industryId = NULL WHERE industryId = ? AND account_id = ?").run(id, req.accountId);
    const result = await db.prepare("DELETE FROM industries WHERE id = ? AND account_id = ?").run(id, req.accountId);
    if (result.changes === 0) return res.status(404).json({
      error: "Industry not found"
    });
    res.json({
      success: true
    });
  } catch (error) {
    res.status(500).json({
      error: isProduction ? "Internal Server Error" : error.message
    });
  }
});

// ── Email templates (welcome + newsletter, admin-editable) ─────────────────────

const VALID_TEMPLATE_TYPES = new Set(['welcome', 'newsletter']);
app.get("/api/templates", authenticateToken, requireAdmin, async (req, res) => {
  try {
    const rows = await db.prepare("SELECT type, subject, body, updatedAt FROM email_templates WHERE account_id = ?").all(req.accountId);
    res.json(rows);
  } catch (error) {
    res.status(500).json({
      error: isProduction ? "Internal Server Error" : error.message
    });
  }
});
app.put("/api/templates/:type", authenticateToken, requireAdmin, async (req, res) => {
  const {
    type
  } = req.params;
  if (!VALID_TEMPLATE_TYPES.has(type)) return badRequest(res, "Unknown template type");

  // Plain text — deliberately NOT HTML-sanitized or tag-stripped. There's
  // no HTML-injection surface to defend against here at all: this string
  // is escaped exactly once, at send time (plainTextToHtml in email.js),
  // so raw '<'/'>' characters the admin types stay as literal text instead
  // of being misread as markup and stripped.
  const subject = String(req.body?.subject ?? '').slice(0, 300);
  const body = String(req.body?.body ?? '').slice(0, 20000);
  try {
    const existing = await db.prepare("SELECT id FROM email_templates WHERE account_id = ? AND type = ?").get(req.accountId, type);
    const updatedAt = new Date().toISOString();
    if (existing) {
      await db.prepare("UPDATE email_templates SET subject = ?, body = ?, updatedAt = ? WHERE id = ?").run(subject, body, updatedAt, existing.id);
    } else {
      await db.prepare("INSERT INTO email_templates (id, type, subject, body, updatedAt, account_id) VALUES (?, ?, ?, ?, ?, ?)").run(uuidv4(), type, subject, body, updatedAt, req.accountId);
    }
    res.json(await db.prepare("SELECT type, subject, body, updatedAt FROM email_templates WHERE account_id = ? AND type = ?").get(req.accountId, type));
  } catch (error) {
    res.status(500).json({
      error: isProduction ? "Internal Server Error" : error.message
    });
  }
});
app.post("/api/templates/:type/test", authenticateToken, requireAdmin, async (req, res) => {
  const {
    type
  } = req.params;
  if (!VALID_TEMPLATE_TYPES.has(type)) return badRequest(res, "Unknown template type");
  try {
    const template = await db.prepare("SELECT * FROM email_templates WHERE account_id = ? AND type = ?").get(req.accountId, type);
    if (!template || !template.subject || !template.body) return badRequest(res, "Template is empty — add content before sending a test");
    const settings = await db.prepare("SELECT * FROM settings WHERE account_id = ?").get(req.accountId);
    const testTo = req.user?.email;
    if (!testTo) return badRequest(res, "No email on your account to send the test to");
    const optInLink = `${APP_BASE_URL_FOR_TEMPLATES}/api/newsletter/confirm/test-token`;
    const vars = {
      client_name: 'Test Recipient',
      company_name: settings?.name || '',
      company_address: settings?.address || '',
      company_phone: settings?.phone || '',
      company_email: settings?.email || '',
      site_url: settings?.website || COMPANY_WEBSITE_URL,
      opt_in_link: optInLink
    };
    const {
      subject,
      html
    } = renderEmailFromPlainTemplate(template.subject, template.body, vars, {
      ctaHtml: type === 'welcome' ? optInButtonHtml(optInLink) : null
    });
    const result = await sendTemplated(testTo, `[TEST] ${subject}`, html);
    res.json({
      success: result.success,
      error: result.error
    });
  } catch (error) {
    res.status(500).json({
      error: isProduction ? "Internal Server Error" : error.message
    });
  }
});

// ── Newsletter opt-in confirmation (public — reached from an emailed link) ────

const newsletterConfirmLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30
});
app.get("/api/newsletter/confirm/:token", newsletterConfirmLimiter, async (req, res) => {
  const {
    token
  } = req.params;
  const confirmationPage = message => `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Newsletter Subscription</title></head>
<body style="margin:0;padding:0;background:#f8fafc;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh">
  <div style="background:#ffffff;border-radius:8px;box-shadow:0 2px 8px rgba(0,0,0,.08);padding:40px;max-width:420px;text-align:center">
    <p style="color:#1e293b;font-size:16px;line-height:1.6;margin:0">${escapeHtmlForConfirmPage(message)}</p>
  </div>
</body></html>`;
  try {
    if (!isValidUUID(token)) return res.status(400).send(confirmationPage("This confirmation link isn't valid."));
    const client = await db.prepare("SELECT id, newsletterOptIn FROM clients WHERE newsletterOptInToken = ?").get(token);
    if (!client) return res.status(404).send(confirmationPage("This confirmation link isn't valid."));
    if (!client.newsletterOptIn) {
      await db.prepare("UPDATE clients SET newsletterOptIn = 1, newsletterOptedInAt = ? WHERE id = ?").run(new Date().toISOString(), client.id);
    }
    res.send(confirmationPage("You're subscribed! Thanks for signing up for our newsletter."));
  } catch (error) {
    res.status(500).send(confirmationPage("Something went wrong confirming your subscription. Please try again later."));
  }
});
function escapeHtmlForConfirmPage(str) {
  return String(str ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// ── Newsletter broadcast ────────────────────────────────────────────────────────

app.get("/api/newsletter/sends", authenticateToken, requireAdmin, async (req, res) => {
  try {
    const rows = await db.prepare("SELECT id, industryId, subject, recipientCount, sentAt, sentBy FROM newsletter_sends WHERE account_id = ? ORDER BY sentAt DESC LIMIT 50").all(req.accountId);
    res.json(rows);
  } catch (error) {
    res.status(500).json({
      error: isProduction ? "Internal Server Error" : error.message
    });
  }
});
app.post("/api/newsletter/broadcast", authenticateToken, requireAdmin, async (req, res) => {
  const {
    industryId
  } = req.body || {};
  try {
    const template = await db.prepare("SELECT * FROM email_templates WHERE account_id = ? AND type = 'newsletter'").get(req.accountId);
    if (!template || !template.subject || !template.body) {
      return badRequest(res, "Your newsletter template is empty — add content in Settings before broadcasting");
    }
    const recipients = industryId ? await db.prepare("SELECT * FROM clients WHERE account_id = ? AND newsletterOptIn = 1 AND email IS NOT NULL AND email != '' AND industryId = ?").all(req.accountId, industryId) : await db.prepare("SELECT * FROM clients WHERE account_id = ? AND newsletterOptIn = 1 AND email IS NOT NULL AND email != ''").all(req.accountId);
    if (recipients.length === 0) {
      return badRequest(res, "No opted-in clients match that group");
    }
    const settings = await db.prepare("SELECT * FROM settings WHERE account_id = ?").get(req.accountId);
    const sendId = uuidv4();
    const sentAt = new Date().toISOString();

    // Respond immediately with the recipient count; the actual sends
    // happen after the response, sequentially with a short delay between
    // each — there's no email queue in this app, and awaiting hundreds
    // of SMTP round-trips inside the HTTP request would time out the
    // request for no benefit to the admin waiting on it.
    res.status(202).json({
      started: true,
      recipientCount: recipients.length
    });
    (async () => {
      let lastRenderedSubject = template.subject;
      for (const client of recipients) {
        const vars = {
          client_name: client.name || '',
          company_name: settings?.name || '',
          company_address: settings?.address || '',
          company_phone: settings?.phone || '',
          company_email: settings?.email || '',
          site_url: settings?.website || COMPANY_WEBSITE_URL
        };
        const {
          subject,
          html
        } = renderEmailFromPlainTemplate(template.subject, template.body, vars);
        lastRenderedSubject = subject;
        try {
          await sendTemplated(client.email, subject, html);
        } catch (e) {
          console.error(`Newsletter send failed for ${client.email}:`, e.message);
        }
        await new Promise(r => setTimeout(r, 250));
      }
      try {
        await db.prepare("INSERT INTO newsletter_sends (id, industryId, subject, contentSnapshot, recipientCount, sentAt, sentBy, account_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(sendId, industryId || null, lastRenderedSubject, template.body, recipients.length, sentAt, req.user?.email || null, req.accountId);
        logger.audit('newsletter_broadcast', {
          accountId: req.accountId,
          industryId: industryId || null,
          recipientCount: recipients.length,
          sentBy: req.user?.email
        });
      } catch (e) {
        console.error('Failed to log newsletter send:', e.message);
      }
    })();
  } catch (error) {
    res.status(500).json({
      error: isProduction ? "Internal Server Error" : error.message
    });
  }
});

// Private owner/staff review drafts; never send messages or notify customers.
app.get("/api/jobs/:id/agent-drafts", authenticateToken, requireAnyPagePermission("jobs"), async (req, res) => {
  try {
    res.setHeader("Cache-Control", "no-store");
    const drafts = await listAgentReplyDrafts(db,
      { userId: req.user?.id, accountId: req.accountId }, req.params.id);
    if (!drafts) return res.status(404).json({ error: "Job not found." });
    return res.json({ drafts, executionEnabled: false });
  } catch {
    return res.status(503).json({ error: "Internal draft store unavailable." });
  }
});

app.post("/api/jobs/:id/agent-drafts", authenticateToken, requireAnyPagePermission("jobs"), async (req, res) => {
  try {
    res.setHeader("Cache-Control", "no-store");
    const result = await createAgentReplyDraft(db,
      { userId: req.user?.id, accountId: req.accountId }, req.params.id, req.body);
    if (result.kind === "invalid") return res.status(400).json({ error: "Invalid internal draft." });
    if (result.kind === "not_found") return res.status(404).json({ error: "Job not found." });
    if (result.kind === "conflict") return res.status(409).json({ error: "Draft key conflict." });
    if (result.kind === "limit") return res.status(429).json({ error: "Draft limit reached." });
    return res.status(result.kind === "created" ? 201 : 200).json({
      draft: result.draft, duplicate: result.kind === "duplicate",
      executionEnabled: false, sent: false,
    });
  } catch {
    return res.status(503).json({ error: "Internal draft store unavailable." });
  }
});

// Job Messages (Chat)
app.get("/api/jobs/:id/messages", authenticateToken, requireAnyPagePermission("jobs"), async (req, res) => {
  try {
    // SECURITY: verify the job belongs to the caller's account before returning messages
    const job = await db.prepare("SELECT id FROM jobs WHERE id = ? AND account_id = ?").get(req.params.id, req.accountId);
    if (!job) return res.status(404).json({
      error: "Job not found"
    });
    const messages = await getJobMessages(req.params.id);
    res.json(messages);
  } catch (error) {
    res.status(500).json({
      error: isProduction ? "Internal Server Error" : error.message
    });
  }
});
app.post("/api/jobs/:id/messages", authenticateToken, requireAnyPagePermission("jobs"), async (req, res) => {
  const {
    id: jobId
  } = req.params;
  const {
    sender,
    content
  } = req.body;
  const id = uuidv4();
  const timestamp = new Date().toISOString();
  try {
    // SECURITY: verify the job belongs to the caller's account before writing a message to it
    const job = await db.prepare("SELECT client FROM jobs WHERE id = ? AND account_id = ?").get(jobId, req.accountId);
    if (!job) return res.status(404).json({
      error: "Job not found"
    });
    await db.prepare("INSERT INTO job_messages (id, job_id, sender, content, timestamp, account_id) VALUES (?, ?, ?, ?, ?, ?)").run(id, jobId, sender, content, timestamp, req.accountId);

    // Append to project log
    appendProjectLog(req.accountId, job.client, jobId, {
      type: 'message',
      action: `Message sent by ${sender}`,
      user: sender,
      details: {
        content: (content || '').slice(0, 200)
      }
    });
    const message = {
      id,
      jobId,
      sender,
      content,
      timestamp
    };
    broadcastToJob(jobId, {
      type: "message",
      message
    });
    res.status(201).json(message);
  } catch (error) {
    res.status(500).json({
      error: isProduction ? "Internal Server Error" : error.message
    });
  }
});

// --- FILE REPOSITORY ENDPOINTS ---

// Dynamic multer storage — destination is set per-job folder
const storage = multer.diskStorage({
  destination: async (req, file, cb) => {
    try {
      const job = await db.prepare("SELECT client, account_id FROM jobs WHERE id = ? AND account_id = ?").get(req.params.id, req.accountId);
      if (!job) return cb(new Error('Job not found'), null);
      const folder = ensureJobFolder(req.accountId, job.client, req.params.id);
      cb(null, folder);
    } catch (e) {
      cb(e, null);
    }
  },
  filename: (req, file, cb) => {
    // Prefix with timestamp to avoid collisions, preserve original name
    const safe = file.originalname.replace(/[^a-zA-Z0-9_.\-]/g, '_');
    cb(null, `${Date.now()}-${safe}`);
  }
});
const upload = multer({
  storage,
  limits: {
    fileSize: 50 * 1024 * 1024
  } // 50MB per file
});

// POST /api/jobs/:id/files  — upload one or many files into the job folder
app.post("/api/jobs/:id/files", authenticateToken, requireAnyPagePermission("jobs", "files"), uploadLimiter, upload.array('files', 20), async (req, res) => {
  const {
    id: jobId
  } = req.params;
  try {
    if (!req.files || req.files.length === 0) return res.status(400).json({
      error: 'No files uploaded'
    });
    const job = await db.prepare("SELECT client FROM jobs WHERE id = ? AND account_id = ?").get(jobId, req.accountId);
    const uploaded = req.files.map(f => ({
      name: f.originalname,
      filename: f.filename,
      size: f.size,
      mimetype: f.mimetype,
      url: `/api/files/${sanitizeForPath(req.accountId)}/${sanitizeForPath(job?.client || 'unknown')}/${jobId}/${f.filename}`,
      uploadedAt: new Date().toISOString()
    }));

    // Log the upload
    if (job) {
      appendProjectLog(req.accountId, job.client, jobId, {
        type: 'file_upload',
        action: `${req.files.length} file(s) uploaded`,
        user: req.user?.email || 'Team',
        details: {
          files: uploaded.map(f => f.name)
        }
      });
    }
    res.status(201).json({
      success: true,
      files: uploaded
    });
  } catch (error) {
    res.status(500).json({
      error: isProduction ? "Internal Server Error" : error.message
    });
  }
});

// GET /api/jobs/:id/files  — list all files in the job folder
app.get("/api/jobs/:id/files", authenticateToken, requireAnyPagePermission("jobs", "files"), async (req, res) => {
  const {
    id: jobId
  } = req.params;
  try {
    const job = await db.prepare("SELECT client FROM jobs WHERE id = ? AND account_id = ?").get(jobId, req.accountId);
    if (!job) return res.status(404).json({
      error: 'Job not found'
    });
    const folder = getJobFolder(req.accountId, job.client, jobId);
    if (!fs.existsSync(folder)) return res.json({
      files: [],
      log: []
    });
    const entries = fs.readdirSync(folder, {
      withFileTypes: true
    }).filter(e => e.isFile() && e.name !== 'project-log.json').map(e => {
      const stat = fs.statSync(path.join(folder, e.name));
      return {
        filename: e.name,
        // Original name: strip leading timestamp prefix if present
        name: e.name.replace(/^\d+-/, ''),
        size: stat.size,
        uploadedAt: stat.mtime.toISOString(),
        url: `/api/files/${sanitizeForPath(req.accountId)}/${sanitizeForPath(job.client)}/${jobId}/${e.name}`
      };
    });

    // Also read project log
    const logPath = path.join(folder, 'project-log.json');
    const log = fs.existsSync(logPath) ? JSON.parse(fs.readFileSync(logPath, 'utf8')) : [];
    res.json({
      files: entries,
      log
    });
  } catch (error) {
    res.status(500).json({
      error: isProduction ? "Internal Server Error" : error.message
    });
  }
});

// DELETE /api/jobs/:id/files/:filename  — delete a specific file from the job folder
app.delete("/api/jobs/:id/files/:filename", authenticateToken, requireAnyPagePermission("jobs", "files"), async (req, res) => {
  const {
    id: jobId,
    filename
  } = req.params;
  try {
    const job = await db.prepare("SELECT client FROM jobs WHERE id = ? AND account_id = ?").get(jobId, req.accountId);
    if (!job) return res.status(404).json({
      error: 'Job not found'
    });
    // Only this sensitive deletion path gets strict segment resolution.
    // Normal uploads and existing folder naming remain unchanged.
    const folder = resolveJobFolder(UPLOADS_ROOT, req.accountId, job.client, jobId);
    const filePath = resolveOwnedJobFile(folder, filename);
    if (!filePath) return res.status(403).json({
      error: 'Forbidden'
    });
    if (!fs.existsSync(filePath)) return res.status(404).json({
      error: 'File not found'
    });
    // Refuse directory or symlink targets; delete only a regular file in
    // this exact job directory, not a similarly prefixed sibling job.
    if (!fs.lstatSync(filePath).isFile()) return res.status(403).json({
      error: 'Forbidden'
    });
    fs.unlinkSync(filePath);
    appendProjectLog(req.accountId, job.client, jobId, {
      type: 'file_deleted',
      action: `File deleted: ${filename}`,
      user: req.user?.email || 'Team'
    });
    res.json({
      success: true
    });
  } catch (error) {
    res.status(500).json({
      error: isProduction ? "Internal Server Error" : error.message
    });
  }
});

// --- CLIENT PORTAL PUBLIC SECURE ROUTES ---

const getSettingsForPortal = async accountId => {
  return (await db.prepare("SELECT * FROM settings WHERE account_id = ? LIMIT 1").get(accountId)) || {};
};

// Hub App Help tickets carry an internal staff description and tenant IDs.
// A bearer-link customer can only read the verified public support summary.
function isHubHelpPortalJob(job) {
  return typeof job?.intakeEventId === "string" && /^hub-help:[a-f0-9]{64}$/.test(job.intakeEventId);
}

// Only holders of a valid, unexpired Tiquet client portal link may access
// the FFPRO-approved subset. Project and organisation IDs come from SQL,
// never from the client's URL or query string.
async function sendApprovedPlanningFiles(req,res,fileId=null) {
  res.setHeader("Cache-Control","private, no-store");
  res.setHeader("Referrer-Policy","no-referrer");
  res.setHeader("X-Content-Type-Options","nosniff");
  res.setHeader("Content-Security-Policy","sandbox; default-src 'none'; frame-ancestors 'none'");
  try {
    const job=await getActivePortalJob(req.params.token);
    if(!job||isHubHelpPortalJob(job))
      return res.status(404).json({error:"Shared documents not found"});
    const result=await proxyPlanningFiles({
      db,job,fileId,
      baseUrl:process.env.FFPRO_PLANNING_GATEWAY_URL,
      secret:process.env.FFPRO_PLANNING_GATEWAY_SECRET
    });
    if(result.kind==="list")return res.json({files:result.files});
    const name=result.fileName.replace(/[^A-Za-z0-9._ -]/g,"_").slice(0,120);
    res.setHeader("Content-Type","application/octet-stream");
    res.setHeader("Content-Disposition",'attachment; filename="'+name+'"');
    res.setHeader("Content-Length",String(result.data.length));
    return res.end(result.data);
  }catch(error) {
    if(error instanceof PlanningFileProxyError)
      return res.status(error.status).json({error:"Shared document unavailable"});
    logger.warn("[Tiquet Portal] Planning-file gateway error",{
      code:error?.code||error?.name||"unknown"
    });
    return res.status(503).json({error:"Shared documents temporarily unavailable"});
  }
}
app.get("/api/portal/:token/planning/files",(req,res)=>sendApprovedPlanningFiles(req,res));
app.get("/api/portal/:token/planning/files/:fileId",
  (req,res)=>sendApprovedPlanningFiles(req,res,req.params.fileId));

app.get("/api/portal/:token", async (req, res) => {
  try {
    const job = await getActivePortalJob(req.params.token);
    if (!job) return res.status(404).json({ error: "Invalid or expired link" });
    if (isHubHelpPortalJob(job)) {
      const summaryText = String(job.description || "").split("\n\n").at(-1).slice(0, 18000);
      const rows = await getJobMessages(job.id);
      const messages = rows.filter(row => row.sender === "Client" || row.sender === "V79 Customer Care")
        .slice(-100).map(row => ({
          id: row.id, sender: row.sender === "Client" ? "Client" : "Support",
          content: String(row.content || "").slice(0, 2000), timestamp: row.timestamp
        }));
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Referrer-Policy", "no-referrer");
      return res.json({
        job: {
          id: job.id, title: job.title, client: job.client, status: job.status,
          priority: job.priority, createdAt: job.createdAt, dueDate: null,
          description: summaryText, amount: 0, depositPaid: 0,
          quoteApproved: false, activityLog: [], messages, lineItems: [],
          deliverables: [], timeLogs: [], stageAssignments: {}, timerStartedAt: null
        },
        settings: { businessName: "Vision79 Digital" },
        payments: { totalPaid: 0, outstandingAmount: 0, fullyPaid: true },
        billing: { available: false, provider: "wipay", environment: null, currency: null }
      });
    }


    const summary = await paymentSummary(job);
    const {
      secureToken: _secureToken,
      secureTokenExpires: _secureTokenExpires,
      secureTokenRevokedAt: _secureTokenRevokedAt,
      ffproSyncStatus: _ffproSyncStatus,
      ffproEventId: _ffproEventId,
      intakeEventId: _intakeEventId,
      account_id: _accountId,
      ...safeJob
    } = job;

    const populatedJob = {
      ...safeJob,
      activityLog: await getJobActivityLogs(job.id),
      messages: await getJobMessages(job.id),
      lineItems: job.lineItems ? JSON.parse(job.lineItems) : [],
      deliverables: job.deliverables ? JSON.parse(job.deliverables) : [],
      timeLogs: job.timeLogs ? JSON.parse(job.timeLogs) : [],
      stageAssignments: job.stageAssignments ? JSON.parse(job.stageAssignments) : {},
      timerStartedAt: job.timerStartedAt
    };
    const settings = await getSettingsForPortal(job.account_id);
    const deliveryAcceptance=await db.prepare("SELECT submission_id,evidence_reference,accepted_at FROM job_delivery_acceptance WHERE account_id=? AND job_id=?").get(job.account_id,job.id);
    const account = await db.prepare("SELECT hub_organization_id FROM accounts WHERE id = ?").get(job.account_id);
    let billing = { available: false, provider: "wipay", environment: null, currency: null };
    if (tiquetBillingConfigured() && account?.hub_organization_id) {
      try {
        const capabilities = await getTiquetBillingCapabilities(account.hub_organization_id, String(settings.currency || "XCD").toUpperCase());
        billing = {
          available: Boolean(capabilities?.checkoutAvailable),
          provider: "wipay",
          environment: capabilities?.provider?.environment || null,
          currency: capabilities?.provider?.currency || null,
        };
      } catch {
        // Client portal remains usable if Hub billing is temporarily unavailable.
      }
    }
    res.setHeader("Cache-Control", "no-store");
    res.json({ job: populatedJob, settings, payments: summary, billing,
      deliveryAcceptance:deliveryAcceptance?{submissionId:deliveryAcceptance.submission_id,
        evidenceReference:deliveryAcceptance.evidence_reference,acceptedAt:deliveryAcceptance.accepted_at}:null });
  } catch (error) {
    res.status(500).json({ error: isProduction ? "Internal Server Error" : error.message });
  }
});

app.post("/api/portal/:token/accept-delivery",portalActionLimiter,async(req,res)=>{
  try{
    const job=await getActivePortalJob(req.params.token);
    if(!job||isHubHelpPortalJob(job))return res.status(404).json({error:"Delivery submission unavailable"});
    const result=await acceptDelivery(db,{accountId:job.account_id,jobId:job.id,
      submissionId:req.body?.submissionId,portalToken:req.params.token});
    const now=new Date().toISOString();
    await db.prepare('INSERT INTO activity_logs (id,job_id,action,timestamp,"user",account_id) VALUES (?,?,?,?,?,?)')
      .run(uuidv4(),job.id,"Customer accepted submitted delivery",now,"Client",job.account_id);
    return res.json({success:true,...result});
  }catch(error){return workflowErrorResponse(res,error);}
});

app.post("/api/portal/:token/approve-quote", portalActionLimiter, async (req,res)=>{
 try{
  const job=await getActivePortalJob(req.params.token);
  if(!job||isHubHelpPortalJob(job))return res.status(404).json({error:"Quote unavailable"});
  const result=await db.transaction(async tx=>{
   const locked=await tx.prepare("SELECT * FROM jobs WHERE id=? AND account_id=? AND secureToken=? AND secureTokenRevokedAt IS NULL FOR UPDATE").get(job.id,job.account_id,req.params.token);
   if(!locked||locked.status==="cancelled"||!(Date.parse(locked.secureTokenExpires)>Date.now()))throw Object.assign(Error("Quote link expired"),{statusCode:404});
   if(locked.quoteApproved)return {alreadyApproved:true};
   if(!["request","estimation"].includes(locked.status))throw Object.assign(Error("Quote is not awaiting approval"),{statusCode:409});
   if(!["twenty_percent","waived"].includes(locked.depositPolicy))throw Object.assign(Error("Deposit terms must be confirmed before quote approval"),{statusCode:409,code:"DEPOSIT_POLICY_REQUIRED"});
   const now=new Date().toISOString();
   await tx.prepare("UPDATE jobs SET quoteApproved=1,depositPolicy=COALESCE(depositPolicy,'review_pending') WHERE id=? AND account_id=?").run(locked.id,locked.account_id);
   // A documented waiver satisfies the deposit gate without recording a payment.
   if(planningEligibleOnQuoteApproval(locked)){
    await queueTiquetPlanningApproval(tx,{jobId:locked.id,accountId:locked.account_id,approvedAt:now});
   }
   // Approval alone cannot activate work or create an FFPRO project.
   // A separately verified deposit or explicit waiver is required.
   await tx.prepare('INSERT INTO activity_logs(id,job_id,action,timestamp,"user",account_id) VALUES(?,?,?,?,?,?)')
    .run(uuidv4(),locked.id,(locked.depositPolicy==="waived"?"Quote accepted; deposit waived; project planning queued":"Quote accepted; deposit verification pending before project handoff"),now,"Client",locked.account_id);
   return {alreadyApproved:false};
  })();
  return res.json({success:true,...result,stagePending:true,depositVerificationRequired:job.depositPolicy!=="waived"});
 }catch(error){return workflowErrorResponse(res,error);}
});

async function startPortalWipayCheckout(req, res, paymentKind) {
  try {
    const job = await getActivePortalJob(req.params.token);
    if (!job) return res.status(404).json({ error: "Invalid or expired link" });
    if (isHubHelpPortalJob(job)) return res.status(403).json({ error: "Billing and quote actions are unavailable for support tickets." });
    if (job.status === "cancelled") return res.status(409).json({ error: "This ticket has been cancelled.", code: "CANCELLED_TICKET" });
    if (!tiquetBillingConfigured()) return res.status(503).json({ error: "Online payment is not configured.", code: "BILLING_NOT_CONFIGURED" });

    const [summary, account, settings] = await Promise.all([
      paymentSummary(job),
      db.prepare("SELECT hub_organization_id FROM accounts WHERE id = ?").get(job.account_id),
      getSettingsForPortal(job.account_id),
    ]);
    if (!account?.hub_organization_id) return res.status(409).json({ error: "This workspace is not linked to V79 Hub billing.", code: "HUB_BILLING_LINK_REQUIRED" });
    if (summary.fullyPaid || summary.outstandingAmount <= 0.005) return res.status(409).json({ error: "This invoice is already fully paid.", code: "ALREADY_PAID" });
    if (paymentKind === "deposit" && !job.quoteApproved) {
      return res.status(409).json({ error: "Approve the quote before paying the project deposit.", code: "QUOTE_APPROVAL_REQUIRED" });
    }
    if (paymentKind === "final" && !["invoiced", "completed"].includes(job.status)) {
      return res.status(409).json({ error: "The final balance becomes payable after the job is invoiced.", code: "INVOICE_NOT_READY" });
    }

    let amount = summary.outstandingAmount;
    if (paymentKind === "deposit") {
      const terms = depositTerms(job);
      if (terms.pending) return res.status(409).json({
        error: "Deposit terms must be selected in Review.",
        code: "DEPOSIT_POLICY_PENDING"
      });
      if (terms.waived) return res.status(409).json({
        error: "The reviewer waived the deposit requirement.",
        code: "DEPOSIT_WAIVED"
      });
      const depositTarget = terms.amount;
      amount = Math.max(0, Math.min(summary.outstandingAmount, depositTarget - summary.paidAmount));
      if (amount <= 0.005) return res.status(409).json({ error: "The required deposit is already recorded.", code: "DEPOSIT_ALREADY_PAID" });
    }

    const returnToken = createTiquetBillingReturnToken(job.id, job.account_id);
    const result = await createTiquetInvoiceOrder({
      hubOrganizationId: account.hub_organization_id,
      jobId: job.id,
      title: `${paymentKind === "deposit" ? "Deposit" : "Invoice payment"} — ${job.title}`,
      amount,
      currency: String(settings.currency || "XCD").toUpperCase(),
      returnPath: `/api/billing/return/${encodeURIComponent(returnToken)}`,
    });
    return res.status(201).json(result);
  } catch (error) {
    const status = Number(error?.status) || 503;
    return res.status(status).json({ error: error?.message || "Could not start WiPay checkout.", code: error?.code || "BILLING_UNAVAILABLE" });
  }
}

app.post("/api/portal/:token/pay-deposit", portalActionLimiter, (req, res) => startPortalWipayCheckout(req, res, "deposit"));
app.post("/api/portal/:token/pay-final", portalActionLimiter, (req, res) => startPortalWipayCheckout(req, res, "final"));

app.post("/api/portal/:token/payment-confirm", portalActionLimiter, async (req, res) => {
  try {
    const job = await getActivePortalJob(req.params.token);
    if (!job) return res.status(404).json({ error: "Invalid or expired link" });
    if (isHubHelpPortalJob(job)) return res.status(403).json({ error: "Billing and quote actions are unavailable for support tickets." });
    if (job.status === "cancelled") return res.status(409).json({ error: "This ticket has been cancelled.", code: "CANCELLED_TICKET" });
    const orderId = String(req.body?.orderId || "").trim();
    if (!/^v79_[A-Za-z0-9_]+$/.test(orderId) || orderId.length > 64) return res.status(400).json({ error: "Invalid billing order." });

    const result = await getTiquetOrderStatus(orderId);
    const order = result?.order;
    if (!order || order.sourceApp !== "tiquet" || order.kind !== "invoice" ||
        order.subjectReference !== job.id || order.externalReference !== job.id) {
      return res.status(403).json({ error: "This payment order does not belong to this invoice." });
    }
    if (order.status !== "paid") return res.status(409).json({ error: "The payment has not been verified by V79 Billing.", code: "PAYMENT_NOT_VERIFIED" });

    const settings = await getSettingsForPortal(job.account_id);
    const sourceCurrency = String(settings.currency || "XCD").toUpperCase();
    if (order.providerEnvironment === "live" && order.currency !== sourceCurrency) {
      return res.status(409).json({ error: "Verified payment currency does not match the invoice currency.", code: "PAYMENT_CURRENCY_MISMATCH" });
    }

    const recorded = await recordVerifiedWipayPayment(job, order);
    return res.json(recorded);
  } catch (error) {
    return res.status(Number(error?.status) || 503).json({ error: error?.message || "Could not verify WiPay payment.", code: error?.code || "BILLING_UNAVAILABLE" });
  }
});

app.get("/api/billing/return/:token", async (req, res) => {
  const binding = verifyTiquetBillingReturnToken(req.params.token);
  if (!binding) return res.status(400).send("Invalid or expired Tiquet billing return.");
  const job = await db.prepare(
    "SELECT id, secureToken, secureTokenExpires, secureTokenRevokedAt FROM jobs WHERE id = ? AND account_id = ?"
  ).get(binding.jobId, binding.accountId);
  if (!job || !job.secureToken || job.secureTokenRevokedAt || !job.secureTokenExpires || Date.parse(job.secureTokenExpires) <= Date.now()) {
    return res.status(410).send("The client portal link is no longer active.");
  }
  const base = String(process.env.APP_BASE_URL || "https://tiquet.v79sl.com").replace(/\/$/, "");
  const target = new URL(`/portal/${encodeURIComponent(job.secureToken)}`, base);
  for (const name of ["payment", "order", "payment_reason"]) {
    const value = String(req.query?.[name] || "").trim();
    if (value) target.searchParams.set(name, value.slice(0, 180));
  }
  return res.redirect(302, target.toString());
});

app.post("/api/portal/:token/messages", portalActionLimiter, async (req, res) => {
  const { content } = req.body;
  const sender = "Client";
  try {
    if (!content || typeof content !== "string" || !content.trim()) {
      return res.status(400).json({ error: "Message content is required" });
    }
    const job = await getActivePortalJob(req.params.token);
    if (!job) return res.status(404).json({ error: "Invalid or expired link" });

    const id = uuidv4();
    const timestamp = new Date().toISOString();
    const trimmedContent = content.trim().slice(0, 2000);
    await db.prepare(
      "INSERT INTO job_messages (id, job_id, sender, content, timestamp, account_id) VALUES (?, ?, ?, ?, ?, ?)"
    ).run(id, job.id, sender, trimmedContent, timestamp, job.account_id);

    appendProjectLog(job.account_id, job.client, job.id, {
      type: "message",
      action: `Message sent by ${sender}`,
      user: sender,
      details: { content: trimmedContent.slice(0, 200) }
    });

    const message = { id, jobId: job.id, sender, content: trimmedContent, timestamp };
    broadcastToJob(job.id, { type: "chat_message", message });
    res.status(201).json(message);
  } catch (error) {
    res.status(500).json({ error: isProduction ? "Internal Server Error" : error.message });
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// SUPER ADMIN ROUTES
// ══════════════════════════════════════════════════════════════════════════════

const saLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30
});

// POST /api/superadmin/login
app.post('/api/superadmin/login', saLimiter, async (req, res) => {
  const {
    email,
    password
  } = req.body;
  if (!email || !password) return res.status(400).json({
    error: 'Email and password required'
  });
  try {
    const admin = await db.prepare("SELECT * FROM super_admins WHERE email = ?").get(email);
    if (!admin) return res.status(401).json({
      error: 'Invalid credentials'
    });
    const valid = await bcrypt.compare(password, admin.password_hash);
    if (!valid) return res.status(401).json({
      error: 'Invalid credentials'
    });
    const token = jwt.sign({
      id: admin.id,
      email: admin.email,
      isSuperAdmin: true
    }, SA_JWT_SECRET, {
      expiresIn: '8h'
    });
    res.json({
      token,
      admin: {
        id: admin.id,
        email: admin.email
      }
    });
  } catch (e) {
    res.status(500).json({
      error: isProduction ? 'Internal Server Error' : e.message
    });
  }
});

// GET /api/superadmin/stats
app.get('/api/superadmin/stats', superAdminMiddleware, async (req, res) => {
  try {
    const totalAccounts = (await db.prepare("SELECT count(*) as c FROM accounts").get()).c;
    const activeAccounts = (await db.prepare("SELECT count(*) as c FROM accounts WHERE status = 'active'").get()).c;
    const suspendedAccounts = (await db.prepare("SELECT count(*) as c FROM accounts WHERE status = 'suspended'").get()).c;
    const totalUsers = (await db.prepare("SELECT count(*) as c FROM users").get()).c;
    const totalJobs = (await db.prepare("SELECT count(*) as c FROM jobs").get()).c;
    const activeSubs = (await db.prepare("SELECT count(*) as c FROM subscriptions WHERE status = 'active'").get()).c;
    const trialSubs = (await db.prepare("SELECT count(*) as c FROM subscriptions WHERE status = 'trialing'").get()).c;
    const canceledSubs = (await db.prepare("SELECT count(*) as c FROM subscriptions WHERE status = 'canceled'").get()).c;
    // MRR: sum plan prices for active subscriptions
    const planPrices = {
      starter: 29,
      pro: 79,
      enterprise: 199,
      trial: 0
    };
    const activePlans = await db.prepare("SELECT plan, count(*) as c FROM subscriptions WHERE status = 'active' GROUP BY plan").all();
    const mrr = activePlans.reduce((sum, row) => sum + (planPrices[row.plan] || 0) * row.c, 0);
    const newSignups30d = (await db.prepare("SELECT count(*) as c FROM accounts WHERE createdAt >= datetime('now', '-30 days')").get()).c;
    res.json({
      totalAccounts,
      activeAccounts,
      suspendedAccounts,
      totalUsers,
      totalJobs,
      activeSubs,
      trialSubs,
      canceledSubs,
      mrr,
      newSignups30d
    });
  } catch (e) {
    res.status(500).json({
      error: isProduction ? 'Internal Server Error' : e.message
    });
  }
});

// GET /api/superadmin/accounts
app.get('/api/superadmin/accounts', superAdminMiddleware, async (req, res) => {
  try {
    const accounts = await db.prepare("SELECT * FROM accounts ORDER BY createdAt DESC").all();
    const enriched = await Promise.all(accounts.map(async acc => {
      const sub = await db.prepare("SELECT * FROM subscriptions WHERE account_id = ? ORDER BY createdAt DESC LIMIT 1").get(acc.id);
      const userCount = (await db.prepare("SELECT count(*) as c FROM users WHERE account_id = ?").get(acc.id)).c;
      const jobCount = (await db.prepare("SELECT count(*) as c FROM jobs WHERE account_id = ?").get(acc.id)).c;
      const settings = await db.prepare("SELECT name, email, logoUrl FROM settings WHERE account_id = ? LIMIT 1").get(acc.id);
      return {
        ...acc,
        subscription: sub || null,
        userCount,
        jobCount,
        settings: settings || {}
      };
    }));
    res.json(enriched);
  } catch (e) {
    res.status(500).json({
      error: isProduction ? 'Internal Server Error' : e.message
    });
  }
});

// GET /api/superadmin/accounts/:id
app.get('/api/superadmin/accounts/:id', superAdminMiddleware, async (req, res) => {
  try {
    const acc = await db.prepare("SELECT * FROM accounts WHERE id = ?").get(req.params.id);
    if (!acc) return res.status(404).json({
      error: 'Account not found'
    });
    const sub = await db.prepare("SELECT * FROM subscriptions WHERE account_id = ? ORDER BY createdAt DESC LIMIT 1").get(acc.id);
    const users = await db.prepare("SELECT id, name, email, role, twoFactorEnabled FROM users WHERE account_id = ?").all(acc.id);
    const jobs = await db.prepare("SELECT id, title, status, amount, createdAt FROM jobs WHERE account_id = ? ORDER BY createdAt DESC LIMIT 20").all(acc.id);
    const settings = await db.prepare("SELECT * FROM settings WHERE account_id = ? LIMIT 1").get(acc.id);
    res.json({
      ...acc,
      subscription: sub || null,
      users,
      recentJobs: jobs,
      settings: settings || {}
    });
  } catch (e) {
    res.status(500).json({
      error: isProduction ? 'Internal Server Error' : e.message
    });
  }
});

// PUT /api/superadmin/accounts/:id/suspend
app.put('/api/superadmin/accounts/:id/suspend', superAdminMiddleware, async (req, res) => {
  try {
    await db.prepare("UPDATE accounts SET status = 'suspended', suspendedAt = ? WHERE id = ?").run(new Date().toISOString(), req.params.id);
    res.json({
      success: true,
      message: 'Account suspended'
    });
  } catch (e) {
    res.status(500).json({
      error: isProduction ? 'Internal Server Error' : e.message
    });
  }
});

// PUT /api/superadmin/accounts/:id/unsuspend
app.put('/api/superadmin/accounts/:id/unsuspend', superAdminMiddleware, async (req, res) => {
  try {
    await db.prepare("UPDATE accounts SET status = 'active', suspendedAt = NULL WHERE id = ?").run(req.params.id);
    res.json({
      success: true,
      message: 'Account unsuspended'
    });
  } catch (e) {
    res.status(500).json({
      error: isProduction ? 'Internal Server Error' : e.message
    });
  }
});

// DELETE /api/superadmin/accounts/:id
app.delete('/api/superadmin/accounts/:id', superAdminMiddleware, async (req, res) => {
  const {
    id
  } = req.params;
  if (id === 'default_account') return res.status(403).json({
    error: 'Cannot delete the default account'
  });
  try {
    const tables = ['jobs', 'job_tags', 'activity_logs', 'employees', 'users', 'user_permissions', 'files', 'clients', 'job_messages', 'notifications', 'settings', 'subscriptions'];
    for (const t of tables) {
      try {
        await db.prepare(`DELETE FROM ${t} WHERE account_id = ?`).run(id);
      } catch (e) {}
    }
    await db.prepare("DELETE FROM accounts WHERE id = ?").run(id);
    res.json({
      success: true
    });
  } catch (e) {
    res.status(500).json({
      error: isProduction ? 'Internal Server Error' : e.message
    });
  }
});

// GET /api/superadmin/subscriptions
app.get('/api/superadmin/subscriptions', superAdminMiddleware, async (req, res) => {
  try {
    const subs = await db.prepare("SELECT s.*, a.name as accountName, a.status as accountStatus FROM subscriptions s LEFT JOIN accounts a ON s.account_id = a.id ORDER BY s.createdAt DESC").all();
    res.json(subs);
  } catch (e) {
    res.status(500).json({
      error: isProduction ? 'Internal Server Error' : e.message
    });
  }
});

// PUT /api/superadmin/accounts/:id/change-plan
app.put('/api/superadmin/accounts/:id/change-plan', superAdminMiddleware, async (req, res) => {
  const {
    plan
  } = req.body;
  const validPlans = ['trial', 'starter', 'pro', 'enterprise'];
  if (!validPlans.includes(plan)) return res.status(400).json({
    error: 'Invalid plan'
  });
  try {
    await db.prepare("UPDATE accounts SET plan = ? WHERE id = ?").run(plan, req.params.id);
    await db.prepare("UPDATE subscriptions SET plan = ? WHERE account_id = ?").run(plan, req.params.id);
    res.json({
      success: true
    });
  } catch (e) {
    res.status(500).json({
      error: isProduction ? 'Internal Server Error' : e.message
    });
  }
});

// ══════════════════════════════════════════════════════════════════════════════
// STRIPE ROUTES
// ══════════════════════════════════════════════════════════════════════════════
// stripe.js is currently a SIMULATED billing layer (see comment at top of that
// file) — no real card ever gets charged. V79 TIQUET's UI doesn't call any of
// these endpoints, so rather than leave a fake checkout/subscription API
// reachable in production (which would violate "no simulated data"), it's
// off unless a real STRIPE_SECRET_KEY is configured. Wiring real Stripe is a
// separate follow-up task — swap the SIMULATED blocks in server/stripe.js for
// actual stripe-node SDK calls, then this will register automatically.
if (process.env.STRIPE_SECRET_KEY) {
  registerStripeRoutes(app, authenticateToken);
} else if (!isProduction) {
  registerStripeRoutes(app, authenticateToken);
  logger.warn("Stripe routes registered in SIMULATED mode (dev only, no STRIPE_SECRET_KEY set).");
}

// Serve frontend
if (!isProduction) {
  const { createServer: createViteServer } = await import("vite");
  const vite = await createViteServer({
    root: path.resolve(__dirname, '..'),
    server: {
      middlewareMode: true
    },
    appType: "spa"
  });
  app.use(vite.middlewares);
} else {
  const distPath = path.join(__dirname, '../dist');
  app.use(express.static(distPath));
  // Only fall back to the SPA shell for real page routes. Without the
  // /api exclusion here, any unmatched /api/* request (typo'd endpoint,
  // stale frontend build calling a removed route, etc.) would silently
  // return a 200 HTML page instead of a 404 — masking real API errors
  // as if they succeeded.
  app.get(/^(?!\/api\/).*/, (req, res) => {
    res.sendFile(path.join(distPath, 'index.html'));
  });
  app.use('/api', (req, res) => {
    res.status(404).json({
      error: 'Not found'
    });
  });
}

// ── Global error handler ──────────────────────────────────────────────────
// Without this, errors passed via next(err) — e.g. the cors() middleware's
// callback(new Error('Not allowed by CORS')) — fall through to Express's
// default error handler, which returns a bare 500 with no useful body. That
// masks real CORS/config problems as generic server errors. Catch them here
// and respond with the correct status code instead.
app.use((err, req, res, next) => {
  if (err && err.message === 'Not allowed by CORS') {
    logger.warn(`CORS rejection for ${req.method} ${req.originalUrl} — Origin: ${req.headers.origin}`);
    return res.status(403).json({
      error: 'Not allowed by CORS'
    });
  }
  logger.error(`Unhandled error on ${req.method} ${req.originalUrl}: ${err && err.stack ? err.stack : err}`);
  res.status(500).json({
    error: isProduction ? 'Internal Server Error' : err && err.message
  });
});

// Purge logs older than 30 days on startup
logger.rotateLogs(30);
const server = http.createServer(app);

// ── Real-time chat WebSocket endpoint ─────────────────────────────────────
// Two ways to authenticate a connection, mirroring the REST auth model:
//   - Client portal: ?token=<job.secureToken>            (no login — the link IS the credential)
//   - Staff:          ?jobId=<id>&auth=<jwt>              (must belong to the job's account)
const wss = new WebSocketServer({
  noServer: true
});
function handleWsUpgrade(request, socket, head) {
  try {
    const url = new URL(request.url, `http://${request.headers.host || 'localhost'}`);
    if (url.pathname === "/ws") {
      wss.handleUpgrade(request, socket, head, ws => {
        wss.emit("connection", ws, request);
      });
    } else {
      socket.destroy();
    }
  } catch (_) {
    socket.destroy();
  }
}
server.on("upgrade", handleWsUpgrade);
wss.on("connection", async (ws, req) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host}`);
    const portalToken = url.searchParams.get("token");
    const jobIdParam = url.searchParams.get("jobId");
    const authParam = url.searchParams.get("auth");
    let jobId = null;
    if (portalToken) {
      const job = await getActivePortalJob(portalToken);
      if (!job) {
        ws.close(4004, "Invalid or expired link");
        return;
      }
      jobId = job.id;
      ws.role = "client";
      // Bind to the current scoped portal token, not a raw secret on ws.
      ws.portalSession = { jobId: String(job.id), accountId: String(job.account_id), tokenHash: tokenFingerprint(portalToken) };
      // Close the revoke/tenant-status race between initial token lookup
      // and joining the room, not just on the next periodic heartbeat.
      if (!(await revalidateTiquetPortalSocket(ws, db, Date.now()))) {
        ws.close(4003, "Portal link no longer authorized");
        return;
      }
    } else if (jobIdParam && authParam) {
      let decoded;
      try {
        decoded = jwt.verify(authParam, JWT_SECRET);
      } catch (e) {
        ws.close(4001, "Unauthorized");
        return;
      }
      // Signed JWT may have been copied before explicit logout. Refuse to
      // attach a WebSocket with a persistently revoked token.
      try {
        if (await isSignedSessionRevoked(db, authParam)) {
          ws.close(4001, "Session revoked");
          return;
        }
      } catch {
        ws.close(1011, "Session verification unavailable");
        return;
      }
      const job = await db.prepare("SELECT id FROM jobs WHERE id = ? AND account_id = ?").get(jobIdParam, decoded.account_id);
      if (!job) {
        ws.close(4003, "Forbidden");
        return;
      }
      const staffAccess = await authorizeTiquetStaffSocket({
        decoded, db, checkHubSubscription, checkHubSession,
      });
      if (!staffAccess.allowed) {
        ws.close(4003, "Hub entitlement or staff session unavailable");
        return;
      }
      jobId = job.id;
      ws.role = "staff";
      ws.hubIdentity = staffAccess.hubIdentity;
      ws.hubSessionId = staffAccess.hubSessionId;
      ws.sessionIdentity = staffAccess.sessionIdentity;
      ws.tokenHash = tokenFingerprint(authParam);
      ws.jwtExpiresAt = staffAccess.jwtExpiresAt;
    } else {
      ws.close(4000, "Missing credentials");
      return;
    }
    ws.jobId = jobId;
    ws.isAlive = true;
    subscribeToJob(jobId, ws);
    ws.on("pong", () => {
      ws.isAlive = true;
    });
    ws.on("close", () => unsubscribeFromJob(jobId, ws));
    ws.on("error", () => unsubscribeFromJob(jobId, ws));
  } catch (e) {
    try {
      ws.close(1011, "Server error");
    } catch (_) {/* noop */}
  }
});

// Drop dead connections (e.g. laptop sleep, dropped wifi) every 30s
const wsHeartbeat = setInterval(() => {
  wss.clients.forEach(ws => {
    if (ws.entitlementCheckInFlight) {
      // A stalled DB/Hub promise must not preserve a private room subscription
      // indefinitely. Heartbeat is 15s; 30s is the maximum allowed stalled
      // check window. This is an immediate fail-closed unsubscribe/terminate.
      if (isStalledSocketRevalidation(ws)) {
        unsubscribeFromJob(ws.jobId, ws);
        ws.terminate();
      }
      return;
    }
    ws.entitlementCheckInFlight = true;
    ws.entitlementCheckStartedAt = Date.now();
    void (async () => {
      try {
        if (ws.isAlive === false) {
          unsubscribeFromJob(ws.jobId, ws);
          return ws.terminate();
        }
        // The authenticated HTTP middleware does not run on WebSockets.
        // Check live subscription and JWT expiry before permitting further chat.
        if (ws.role === "client") {
          if (!(await revalidateTiquetPortalSocket(ws, db, Date.now()))) {
            unsubscribeFromJob(ws.jobId, ws);
            return ws.close(4003, "Portal link no longer authorized");
          }
        } else if (!(await revalidateTiquetStaffSocket(ws, checkHubSubscription, Date.now(), db, checkHubSession))) {
          unsubscribeFromJob(ws.jobId, ws);
          return ws.close(4003, "Hub entitlement or session expired");
        }
        ws.isAlive = false;
        ws.ping();
      } catch {
        unsubscribeFromJob(ws.jobId, ws);
        ws.terminate();
      } finally {
        ws.entitlementCheckInFlight = false;
        ws.entitlementCheckStartedAt = null;
      }
    })();
  });
}, 15000);
wss.on("close", () => clearInterval(wsHeartbeat));

// Boot-time sanity check for the website intake gateway: if it's
// configured (INTAKE_SECRET set) but INTAKE_ACCOUNT_ID doesn't match any
// real account, every website lead would silently vanish into a phantom
// account_id — no error, no visible symptom, just leads that never arrive
// anywhere a real person can see them. Warn loudly at startup rather than
// waiting for the first real submission to hit the same check in the route
// handler; either way it's rejected, but this makes a bad config visible
// immediately in the server logs instead of only after a lead is lost.
if (process.env.INTAKE_SECRET) {
  (async () => {
    const configuredAccountId = process.env.INTAKE_ACCOUNT_ID || "default_account";
    const accountExists = await db.prepare("SELECT 1 FROM accounts WHERE id = ?").get(configuredAccountId);
    if (!accountExists) {
      logger.error(`[Intake] STARTUP WARNING: INTAKE_ACCOUNT_ID ("${configuredAccountId}") does not match any real account. The website lead-capture gateway will reject every request until this is fixed. If you copied this value from the app header (e.g. "Workspace: 4864426e"), that display is truncated to 8 characters — copy the FULL Workspace ID from Settings → Integrations instead.`);
    }
  })();
}
startPlatformEventPump();
websiteAckWorker.start();

server.listen(PRIMARY_PORT, '0.0.0.0', () => {
  logger.info(`Backend server running on primary port ${PRIMARY_PORT} in ${isProduction ? 'production' : 'development'} mode (HTTP + WS)`);
}).on('error', err => {
  if (err.code === 'EADDRINUSE') {
    logger.error(`Port ${PRIMARY_PORT} is already in use.`);
    process.exit(1);
  } else {
    logger.error(`Server error on port ${PRIMARY_PORT}: ${err.message}`);
  }
});
let secondaryServer = null;
if (SECONDARY_PORT && SECONDARY_PORT !== PRIMARY_PORT) {
  secondaryServer = http.createServer(app);
  secondaryServer.on("upgrade", handleWsUpgrade);
  secondaryServer.listen(SECONDARY_PORT, '0.0.0.0', () => {
    logger.info(`Backend server also running on port ${SECONDARY_PORT} in ${isProduction ? 'production' : 'development'} mode (HTTP + WS)`);
  }).on('error', err => {
    if (err.code === 'EADDRINUSE') {
      logger.warn(`Port ${SECONDARY_PORT} is already in use or unavailable.`);
    } else {
      logger.warn(`Secondary server error on port ${SECONDARY_PORT}: ${err.message}`);
    }
  });
}
