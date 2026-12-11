import { hubManagedMapping } from "./hubManagedLink.js";
import { isSignedSessionRevoked } from "./tokenRevocation.js";

// The same production Tiquet authentication middleware, dependency-injected
// for staging JWT and signed entitlement integration testing.
export function createTiquetAuthentication({ jwt, jwtSecret, db, checkHubSubscription = null, checkHubSession = null }) {
  if (checkHubSession && !checkHubSubscription) throw new Error("Hub session binding requires entitlement verification");
  return function authenticateToken(req, res, next) {
    const authHeader = req.headers.authorization || "";
    const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : null;
    const sessionCookie = (req.headers.cookie || "").split(";").map(x => x.trim())
      .find(x => x.startsWith("tiquet_session="));
    let cookieToken = null;
    try {
      cookieToken = sessionCookie ? decodeURIComponent(sessionCookie.slice("tiquet_session=".length)) : null;
    } catch {
      return res.status(401).json({ error: "Invalid session cookie" });
    }
    const token = bearer || cookieToken;
    if (!token) return res.status(401).json({ error: "Unauthorized" });
    jwt.verify(token, jwtSecret, async (err, user) => {
      if (err || !user?.id || !user?.account_id) {
        return res.status(403).json({ error: "Forbidden" });
      }
      try {
        // Server-side denylist applies equally to a cookie and a copied Bearer
        // value, including tokens minted before the new schema was introduced.
        if (await isSignedSessionRevoked(db, token)) {
          return res.status(401).json({ error: "Signed session has been revoked.", code:"SESSION_REVOKED" });
        }
        const liveUser = await db.prepare(
          "SELECT id, hub_user_id FROM users WHERE id = ? AND account_id = ?"
        ).get(user.id, user.account_id);
        if (!liveUser) return res.status(401).json({ error: "Unauthorized" });
        const account = await db.prepare(
          "SELECT status, hub_organization_id FROM accounts WHERE id = ?"
        ).get(user.account_id);
        if (!account) return res.status(401).json({ error: "Account no longer exists" });
        if (account.status === "suspended") return res.status(402).json({
          error: "ACCOUNT_SUSPENDED",
          message: "This account has been suspended. Please contact support.",
        });
        // Match staff and portal WebSocket account state: only an explicitly
        // active account can use authenticated HTTP routes. A future state
        // (pending, cancelled, deleted, unknown) must not silently become
        // authorized merely because it is not spelled "suspended".
        if (account.status !== "active") return res.status(403).json({
          error: "ACCOUNT_INACTIVE",
          code: "ACCOUNT_NOT_ACTIVE",
        });
        if (checkHubSubscription) {
          const mapping = hubManagedMapping({
            accountOrganizationId: account.hub_organization_id,
            linkedUserId: liveUser.hub_user_id,
            tokenOrganizationId: user.hub_organization_id,
            tokenHubManaged: user.hub_managed,
          });
          // Enforcing subscriptions must not silently exempt an existing local
          // login with no Hub linkage. Staff migrate through Hub at cutover.
          if (!mapping.managed) return res.status(403).json({
            error: "Sign in through V79 Hub to continue using Tiquet.",
            code: "HUB_IDENTITY_REQUIRED",
          });
          if (mapping.managed) {
            if (!mapping.valid) return res.status(403).json({
              error: "Hub account mapping is incomplete or inconsistent.",
              code: "HUB_ENTITLEMENT_MAPPING_INVALID",
            });
            const allowed = await checkHubSubscription({
              organizationId: account.hub_organization_id,
              scopedUserId: liveUser.hub_user_id,
            });
            if (!allowed) return res.status(403).json({
              error: "V79 Hub subscription is inactive or unavailable.",
              code: "HUB_ENTITLEMENT_REVOKED",
            });
            if (checkHubSession) {
              const lineage = user.hub_session_id;
              if (typeof lineage !== "string" || !/^[a-f0-9]{64}$/.test(lineage) ||
                  await checkHubSession({hubSessionId:lineage,organizationId:account.hub_organization_id,scopedUserId:liveUser.hub_user_id}) !== true) {
                return res.status(401).json({error:"Hub session expired or unavailable. Sign in again through Hub.",code:"HUB_SESSION_EXPIRED"});
              }
            }
          }
        }
        const expectedAccount=req.headers["x-v79-expected-account"];
        const expectedUser=req.headers["x-v79-expected-user"];
        if((expectedAccount!==undefined||expectedUser!==undefined)&&
          (expectedAccount!==user.account_id||expectedUser!==user.id))
          return res.status(409).json({error:"Workspace changed; sign in again.",code:"WORKSPACE_CHANGED"});
        req.user = user;
        req.accountId = user.account_id;
        return next();
      } catch {
        return res.status(503).json({
          error: "Tiquet authentication or entitlement verification unavailable.",
          code: "AUTHENTICATION_UNAVAILABLE",
        });
      }
    });
  };
}
