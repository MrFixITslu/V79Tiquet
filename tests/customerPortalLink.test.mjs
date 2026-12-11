import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {existingCustomerPortalPath} from "../server/customerPortalLink.mjs";
const now=Date.parse("2026-12-04T12:00:00Z");
const job={status:"in-progress",secureToken:"synthetic_"+"a".repeat(40),secureTokenExpires:new Date(now+60000).toISOString(),secureTokenRevokedAt:null};
test("existing valid invitation returns a same-origin relative path without changing it",()=>{
  const before=structuredClone(job);
  assert.deepEqual(existingCustomerPortalPath(job,now),{path:"/portal/"+job.secureToken});
  assert.deepEqual(job,before);
});
test("missing, malformed, expired, revoked and cancelled invitations fail closed",()=>{
  for(const candidate of [null,{...job,secureToken:"https://other.invalid"},{...job,secureToken:""},{...job,secureTokenExpires:"invalid"},{...job,secureTokenExpires:null},{...job,secureTokenExpires:new Date(now).toISOString()},{...job,secureTokenRevokedAt:new Date(now).toISOString()},{...job,status:"cancelled"}])assert.equal(existingCustomerPortalPath(candidate,now),null);
});
test("endpoint requires live admin and tenant-scoped lookup with no-store; UI uses same origin",()=>{
  const server=readFileSync(new URL("../server/index.js",import.meta.url),"utf8");
  const route=server.slice(server.indexOf('app.get("/api/jobs/:id/customer-portal-link"'),server.indexOf('app.post("/api/jobs/:id/submit-delivery"'));
  assert.ok(route.includes('authenticateToken,requireAnyPagePermission("jobs","invoices"),requireAdmin'));
  assert.ok(route.includes('WHERE id=? AND account_id=?'));
  assert.ok(route.includes('req.params.id,req.accountId'));
  assert.ok(route.includes('isHubHelpPortalJob(job)'));
  assert.ok(route.includes('private, no-store'));
  assert.ok(!/rotatePortalCredential|sendPortalLink|UPDATE jobs/.test(route));
  const ui=readFileSync(new URL("../src/components/JobDetailModal.tsx",import.meta.url),"utf8");
  assert.ok(ui.includes("Copy Customer Portal Link"));
  assert.ok(ui.includes("window.location.origin"));
  assert.ok(ui.includes("noopener noreferrer"));
  assert.ok(ui.includes("canConfirmCustomer &&"));
});
