const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const jwt = require("jsonwebtoken");
const { Client: PgClient } = require("pg");

const base = process.env.TEST_BASE_URL || "http://127.0.0.1:3000";
const target=new URL(base);
if(process.env.NODE_ENV!=="test"||target.protocol!=="http:"||!["127.0.0.1","localhost"].includes(target.hostname))
  throw new Error("Refusing non-disposable integration target.");

const secret = process.env.V79_PLATFORM_SHARED_SECRET || "";
const jwtSecret = process.env.JWT_SECRET || "";

function signature(method, pathname, timestamp, body = "") {
  const hash = crypto.createHash("sha256").update(body).digest("hex");
  const canonical = [method.toUpperCase(), pathname, String(timestamp), hash].join("\n");
  return crypto.createHmac("sha256", secret).update(canonical).digest("hex");
}

async function platformRequest(pathname, { method = "GET", body = "" } = {}) {
  const timestamp = String(Date.now());
  const response = await fetch(base + pathname, {
    method,
    headers: {
      "content-type": "application/json",
      "x-v79-service-id": "v79-hub",
      "x-v79-timestamp": timestamp,
      "x-v79-signature": signature(method, pathname, timestamp, body),
    },
    body: body || undefined,
  });
  const payload = await response.json().catch(() => ({}));
  return { response, payload };
}

async function provision(organizationId, name, hubUserId, email) {
  const body = JSON.stringify({
    organization: { id: organizationId, name, slug: name.toLowerCase().replace(/[^a-z0-9]+/g, "-") },
    user: { id: hubUserId, email, name: "Shared Owner" },
    role: "owner",
    plan: "hub",
  });
  const result = await platformRequest("/api/platform/provision", { method: "POST", body });
  assert.equal(result.response.status, 200, JSON.stringify(result.payload));
  assert.equal(result.payload.provisioned, true);
  assert.equal(result.payload.organizationId, organizationId);
  assert.equal(result.payload.ownerHubUserId, hubUserId);
  assert.ok(result.payload.accountId);
  assert.ok(result.payload.userId);
  return result.payload;
}

async function deprovisionMember(organizationId, hubUserId) {
  const body = JSON.stringify({ organizationId, user: { id: hubUserId } });
  return platformRequest("/api/platform/members/deprovision", { method: "POST", body });
}

async function provisionMember(organizationId, name, hubUserId, email, role) {
  const body = JSON.stringify({
    organization: { id: organizationId, name, slug: name.toLowerCase().replace(/[^a-z0-9]+/g, "-") },
    user: { id: hubUserId, email, name: `${role} Member` },
    role,
    plan: "hub",
  });
  const result = await platformRequest("/api/platform/members/provision", { method: "POST", body });
  assert.equal(result.response.status, 200, JSON.stringify(result.payload));
  assert.equal(result.payload.provisioned, true);
  assert.equal(result.payload.organizationId, organizationId);
  assert.equal(result.payload.hubUserId, hubUserId);
  assert.equal(result.payload.localRole, "Member");
  assert.ok(Array.isArray(result.payload.permissions));
  assert.ok(result.payload.accountId);
  assert.ok(result.payload.userId);
  return result.payload;
}

function memberToken(member, email) {
  return jwt.sign(
    { id: member.userId, email, account_id: member.accountId },
    jwtSecret,
    { expiresIn: "10m" }
  );
}

async function memberRequest(pathname, token, { method = "GET", body } = {}) {
  return fetch(base + pathname, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

(async () => {
  assert.ok(secret.length >= 32, "V79_PLATFORM_SHARED_SECRET must be configured for platform tests");

  const email = "shared-owner@example.test";
  const a = await provision("hub-org-a-1234", "Tiquet Business A", "hub-user-a-1234", email);
  const b = await provision("hub-org-b-1234", "Tiquet Business B", "hub-user-b-1234", email);

  assert.notEqual(a.accountId, b.accountId, "separate Hub workspaces must get separate Tiquet accounts");
  assert.notEqual(a.userId, b.userId, "separate Hub workspaces must get separate Tiquet users");
  assert.ok(jwtSecret.length >= 32, "JWT_SECRET must be configured for platform permission tests");

  const managerEmail = "manager-a@example.test";
  const manager = await provisionMember(
    "hub-org-a-1234",
    "Tiquet Business A",
    "hub-manager-a-1234",
    managerEmail,
    "manager"
  );
  assert.deepEqual(
    new Set(manager.permissions),
    new Set(["dashboard", "jobs", "clients", "invoices", "files", "new-request"])
  );
  const managerJwt = memberToken(manager, managerEmail);
  assert.equal((await memberRequest("/api/jobs", managerJwt)).status, 200);
  assert.equal((await memberRequest("/api/clients", managerJwt)).status, 200);
  assert.equal((await memberRequest("/api/files", managerJwt)).status, 200);
  assert.equal((await memberRequest("/api/users", managerJwt)).status, 403);
  assert.equal((await memberRequest("/api/settings", managerJwt, { method: "PUT", body: { name: "Nope" } })).status, 403);

  // Exercise the actual API and PostgreSQL through the existing disposable CI instance.
  // No external email, gateway or payment request is issued.
  const quoteJobId = crypto.randomUUID();
  const createdQuote = await memberRequest("/api/jobs", managerJwt, {
    method:"POST", body:{id:quoteJobId,title:"Synthetic quote gate",client:"Synthetic CI",status:"request",amount:100}
  });
  assert.equal(createdQuote.status,201,"synthetic job created");
  const quote = await createdQuote.json();
  assert.ok(quote.secureToken,"synthetic portal link");
  const approvePath = "/api/portal/"+encodeURIComponent(quote.secureToken)+"/approve-quote";
  const approveQuote = () => fetch(base+approvePath,{method:"POST",headers:{"content-type":"application/json"},body:"{}"});
  const rejectedQuote = await approveQuote();
  assert.equal(rejectedQuote.status,409,"approval must require explicit deposit policy");
  assert.equal((await rejectedQuote.json()).code,"DEPOSIT_POLICY_REQUIRED");
  const quotePolicyPath = "/api/jobs/"+quoteJobId+"/quote-deposit-policy";
  const foreignOwner = memberToken(b,email);
  assert.equal((await memberRequest(quotePolicyPath,foreignOwner,{method:"POST",body:{policy:"twenty_percent"}})).status,404);
  const forgedApproval=await memberRequest("/api/jobs/"+quoteJobId,managerJwt,{method:"PUT",body:{quoteApproved:true}});
  assert.equal(forgedApproval.status,409,"generic ticket edit cannot manufacture customer approval");
  assert.equal((await forgedApproval.json()).code,"QUOTE_APPROVAL_WORKFLOW_REQUIRED");
  const forgedDeposit=await memberRequest("/api/jobs/"+quoteJobId,managerJwt,{method:"PUT",body:{depositPaid:true}});
  assert.equal(forgedDeposit.status,409,"generic ticket edit cannot manufacture deposit evidence");
  assert.equal((await memberRequest(quotePolicyPath,managerJwt,{method:"POST",body:{policy:"twenty_percent"}})).status,200);
  assert.equal((await approveQuote()).status,200,"approved quote with explicit terms");
  const alteredValue=await memberRequest("/api/jobs/"+quoteJobId,managerJwt,{method:"PUT",body:{amount:101}});
  assert.equal(alteredValue.status,409,"accepted quote amount cannot be silently altered");

  assert.equal((await memberRequest(quotePolicyPath,managerJwt,{method:"POST",body:{policy:"waived"}})).status,409,"approved terms cannot be changed");
  const afterQuote = await memberRequest("/api/jobs",managerJwt);
  assert.equal(afterQuote.status,200);
  const saved = (await afterQuote.json()).find(job=>job.id===quoteJobId);
  assert.ok(saved,"approved synthetic quote remains visible");
  assert.equal(saved.status,"request","approval alone cannot advance work");
  assert.equal(Number(saved.depositPaid),0,"approval alone cannot mark deposit paid");
  console.log("Synthetic authenticated quote policy and cross-tenant gate: PASS");

  // Record synthetic manual evidence only. The disposable CI runner has
  // no payment provider/gateway configured, and never sends money.
  const dbTarget = new URL(process.env.DATABASE_URL||"postgresql://invalid/invalid");
  assert.ok(["127.0.0.1","localhost"].includes(dbTarget.hostname) &&
    dbTarget.pathname==="/tiquet_test" && process.env.GITHUB_ACTIONS==="true",
    "financial fixture may run only on the GitHub Actions disposable database");
  assert.ok(!process.env.FFPRO_PLANNING_GATEWAY_URL,"external planning gateway must be disabled");
  const bankRef = "CI-SYNTH-"+crypto.randomUUID();
  const paymentBody = {jobId:quoteJobId,amount:10,method:"bank_transfer",reference:bankRef};
  const postPayment = (body) => memberRequest("/api/payments",managerJwt,{method:"POST",body});
  const noCurrency=await postPayment(paymentBody);
  assert.equal(noCurrency.status,409,"payment must not assume a currency");
  assert.equal((await noCurrency.json()).code,"CURRENCY_REQUIRED");
  const ownerJwt=memberToken(a,email);
  const configured=await memberRequest("/api/settings",ownerJwt,{method:"PUT",body:{
    name:"Tiquet Business A",address:"Synthetic CI",email:"synthetic@example.test",phone:"",
    logoUrl:"",website:"",paymentTerms:"Net 30",currency:"XCD",taxRate:0
  }});
  assert.equal(configured.status,200,"owner configures actual workspace currency");
  const partial=await postPayment(paymentBody);
  const partialPayload=await partial.json();
  assert.equal(partial.status,201,"partial synthetic deposit recorded: "+(partialPayload.code||"unexpected response"));

  const replay = await postPayment(paymentBody);
  assert.equal(replay.status,200,"same bank evidence is idempotent");
  assert.equal((await replay.json()).alreadyRecorded,true);
  const balance = await postPayment({...paymentBody,reference:bankRef+"-B"});
  assert.equal(balance.status,201,"deposit reaches 20 percent");
  const depositJob = (await balance.json()).job;
  assert.equal(Number(depositJob.depositPaid),1);
  assert.equal(depositJob.status,"request","deposit does not bypass FFPRO acknowledgement");
  const prematureStage=await memberRequest("/api/jobs/"+quoteJobId,managerJwt,{method:"PUT",body:{status:"in-progress"}});
  assert.equal(prematureStage.status,409,"generic stage edit cannot bypass FFPRO acknowledgement");

  console.log("Synthetic partial, duplicate and qualifying deposit: PASS");
  const adjustmentPath="/api/jobs/"+quoteJobId+"/payment-adjustments";
  const adjustmentBody={requestId:crypto.randomUUID(),kind:"refund",paymentId:partialPayload.payment.id,
    amountMinor:100,currency:"XCD",evidenceReference:"SYNTHETIC-CI-REFUND",reason:"Synthetic evidence only"};
  assert.equal((await memberRequest(adjustmentPath,managerJwt,{method:"POST",body:adjustmentBody})).status,403,
    "manager cannot propose financial adjustment");
  assert.equal((await memberRequest(adjustmentPath,foreignOwner,{method:"POST",body:adjustmentBody})).status,404,
    "owner from another workspace cannot propose adjustment");
  const proposal=await memberRequest(adjustmentPath,ownerJwt,{method:"POST",body:adjustmentBody});
  assert.equal(proposal.status,201,"linked owner can propose synthetic adjustment");
  const pending=await proposal.json();
  assert.equal(pending.state,"pending");
  const selfApproval=await memberRequest(adjustmentPath+"/"+pending.adjustmentId+"/approve",ownerJwt,
    {method:"POST",body:{fingerprint:pending.fingerprint}});
  assert.equal(selfApproval.status,403,"proposer cannot approve own adjustment");
  assert.equal((await selfApproval.json()).code,"SEPARATION_OF_DUTIES");
  const financeState=await memberRequest(adjustmentPath,ownerJwt);
  assert.equal(financeState.status,200);
  const state=await financeState.json();
  assert.equal(state.position.paidMinor,2000,"pending adjustment does not change actual ledger");
  assert.equal(state.adjustments[0].state,"pending");
  console.log("Synthetic financial adjustment authorization and separation of duties: PASS");

  // Exercise canonical automatic stage advancement against disposable PostgreSQL.
  // Timer segments, stage assignment and activity audit must survive FFPRO confirmation.
  const lifecycleJobId=crypto.randomUUID();
  const lifecycleCreate=await memberRequest("/api/jobs",managerJwt,{method:"POST",body:{
    id:lifecycleJobId,title:"Synthetic FFPRO lifecycle preservation",client:"Synthetic CI",
    status:"request",amount:100,assignedTo:"",stageAssignments:{"in-progress":"Synthetic Lifecycle Owner"}
  }});
  assert.equal(lifecycleCreate.status,201,"synthetic lifecycle job created");
  const lifecycleDb=new PgClient({connectionString:process.env.DATABASE_URL});
  const priorTimer=new Date(Date.now()-15*60*1000).toISOString();
  const priorLogs=[{id:"CI-PRIOR-TIMER",employeeId:"Synthetic Prior Owner",startTime:new Date(Date.now()-45*60*1000).toISOString(),endTime:priorTimer,status:"estimation"}];
  await lifecycleDb.connect();
  try{
    await lifecycleDb.query("UPDATE jobs SET status='request',quoteApproved=1,depositPolicy='waived',depositPaid=0,stageAssignments=$1,timeLogs=$2,timerStartedAt=$3,financereviewstatus='clear' WHERE id=$4 AND account_id=$5",
      [JSON.stringify({"in-progress":"Synthetic Lifecycle Owner"}),JSON.stringify(priorLogs),priorTimer,lifecycleJobId,manager.accountId]);
    await lifecycleDb.query("INSERT INTO tiquet_planning_outbox(account_id,job_id,event_id,approved_at,status,project_id,delivered_at) VALUES($1,$2,$3,$4,'sent',$5,$6)",
      [manager.accountId,lifecycleJobId,"CI-LIFECYCLE-"+crypto.randomUUID(),new Date().toISOString(),"CI-LIFECYCLE-PROJECT-"+crypto.randomUUID(),new Date().toISOString()]);
  }finally{await lifecycleDb.end();}
  const advanced=await memberRequest("/api/jobs/"+lifecycleJobId,managerJwt,{method:"PUT",body:{status:"in-progress"}});
  assert.equal(advanced.status,200,"eligible FFPRO-confirmed job advances through canonical lifecycle");
  const lifecycleRead=new PgClient({connectionString:process.env.DATABASE_URL});
  await lifecycleRead.connect();
  try{
    const row=(await lifecycleRead.query("SELECT status,assignedTo,timeLogs,timerStartedAt FROM jobs WHERE id=$1 AND account_id=$2",[lifecycleJobId,manager.accountId])).rows[0];
    assert.equal(row.status,"in-progress");
    assert.equal(row.assignedto,"Synthetic Lifecycle Owner","stage assignment is preserved");
    const logs=typeof row.timelogs==="string"?JSON.parse(row.timelogs):row.timelogs;
    assert.ok(logs.some(entry=>entry.id==="CI-PRIOR-TIMER"),"existing timer segments remain intact");
    assert.ok(logs.some(entry=>entry.status==="request"&&entry.endTime),"previous stage timer is closed and retained");
    assert.ok(row.timerstartedat,"new stage timer starts");
    const audit=await lifecycleRead.query("SELECT action,\"user\" FROM activity_logs WHERE account_id=$1 AND job_id=$2 AND action LIKE 'Stage advanced to in-progress%'",[manager.accountId,lifecycleJobId]);
    assert.equal(audit.rowCount,1,"one lifecycle audit event is written");
    assert.match(audit.rows[0].action,/Stage advanced to in-progress/);
    assert.equal(audit.rows[0].user,managerEmail,"manual stage transition records the authenticated staff actor");
  }finally{await lifecycleRead.end();}
  console.log("Synthetic FFPRO lifecycle timer, assignment and audit preservation: PASS");

  // End-to-end delivery acceptance and invoice approval in the disposable CI database only.
  const commercialJobId=crypto.randomUUID();
  const commercialCreate=await memberRequest("/api/jobs",managerJwt,{method:"POST",body:{
    id:commercialJobId,title:"Synthetic delivery acceptance",client:"Synthetic CI Customer",
    clientEmail:"customer@example.test",status:"review",amount:125.50
  }});
  assert.equal(commercialCreate.status,201,"synthetic governed Review job created");
  const commercialJob=await commercialCreate.json();
  assert.ok(commercialJob.secureToken,"customer portal credential returned only to the creating staff session");
  const testDbUrl=new URL(process.env.DATABASE_URL||"postgresql://invalid/invalid");
  assert.ok(process.env.GITHUB_ACTIONS==="true" && ["127.0.0.1","localhost"].includes(testDbUrl.hostname) &&
    testDbUrl.pathname==="/tiquet_test","commercial workflow fixture is restricted to disposable GitHub PostgreSQL");
  const testDb=new PgClient({connectionString:process.env.DATABASE_URL});
  await testDb.connect();
  try{
    await testDb.query("UPDATE jobs SET quoteApproved=1,depositPolicy='twenty_percent' WHERE id=$1 AND account_id=$2",
      [commercialJobId,manager.accountId]);
    const planningAt=new Date().toISOString();
    const deliveredAt=new Date().toISOString();
    await testDb.query("INSERT INTO tiquet_planning_outbox(account_id,job_id,event_id,approved_at,status,project_id,delivered_at) VALUES($1,$2,$3,$4,'sent',$5,$6)",
      [manager.accountId,commercialJobId,"CI-PLAN-"+crypto.randomUUID(),planningAt,"CI-PROJECT-"+crypto.randomUUID(),deliveredAt]);
  }finally{await testDb.end();}
  const deliverySubmission=await memberRequest("/api/jobs/"+commercialJobId+"/delivery-submission",managerJwt,
    {method:"POST",body:{evidenceReference:"CI-DELIVERY-"+crypto.randomUUID()}});
  assert.equal(deliverySubmission.status,201,"staff can submit governed delivery evidence");
  const deliveryPayload=await deliverySubmission.json();
  assert.ok(deliveryPayload.submissionId);
  const noAcceptance=await memberRequest("/api/jobs/"+commercialJobId+"/invoice-draft",managerJwt,{method:"POST",body:{}});
  assert.equal(noAcceptance.status,409,"invoice draft cannot be prepared before customer acceptance");
  const prematureInvoice=await memberRequest("/api/jobs/"+commercialJobId,managerJwt,
    {method:"PUT",body:{status:"invoiced"}});
  assert.equal(prematureInvoice.status,409,"job cannot be invoiced before customer delivery acceptance");
  const customerAccept=await fetch(base+"/api/portal/"+encodeURIComponent(commercialJob.secureToken)+"/accept-delivery",{
    method:"POST",headers:{"content-type":"application/json"},
    body:JSON.stringify({submissionId:deliveryPayload.submissionId})
  });
  assert.equal(customerAccept.status,200,"customer portal acceptance is recorded against the exact submission");
  const preparedInvoice=await memberRequest("/api/jobs/"+commercialJobId+"/invoice-draft",managerJwt,{method:"POST",body:{}});
  assert.equal(preparedInvoice.status,200,"current invoice draft can be prepared after customer acceptance");
  const preparedPayload=await preparedInvoice.json();
  const selfInvoiceApproval=await memberRequest("/api/jobs/"+commercialJobId+"/approve-invoice-draft",managerJwt,
    {method:"POST",body:{fingerprint:preparedPayload.fingerprint}});
  assert.equal(selfInvoiceApproval.status,403,"invoice preparer cannot approve own draft");
  const prematureInvoiceAfterAcceptance=await memberRequest("/api/jobs/"+commercialJobId,managerJwt,
    {method:"PUT",body:{status:"invoiced"}});
  assert.equal(prematureInvoiceAfterAcceptance.status,409,"customer acceptance alone cannot bypass independent invoice approval");
  const independentApproval=await memberRequest("/api/jobs/"+commercialJobId+"/approve-invoice-draft",ownerJwt,
    {method:"POST",body:{fingerprint:preparedPayload.fingerprint}});
  assert.equal(independentApproval.status,200,"separate workspace owner approves the unchanged invoice draft");
  const invoiced=await memberRequest("/api/jobs/"+commercialJobId,managerJwt,{method:"PUT",body:{status:"invoiced"}});
  assert.equal(invoiced.status,200,"invoice stage advances only after both customer acceptance and independent approval");
  const invoicePdf=await fetch(base+"/api/jobs/"+commercialJobId+"/invoice.pdf",{headers:{authorization:"Bearer "+managerJwt}});
  assert.equal(invoicePdf.status,200,"approved invoice PDF is available after the guarded stage transition");
  assert.match(invoicePdf.headers.get("content-type")||"",/application\/pdf/);
  console.log("Synthetic customer delivery acceptance and independent invoice approval: PASS");

  const viewerEmail = "viewer-a@example.test";
  const viewer = await provisionMember(
    "hub-org-a-1234",
    "Tiquet Business A",
    "hub-viewer-a-1234",
    viewerEmail,
    "viewer"
  );
  assert.deepEqual(viewer.permissions, ["dashboard"]);
  const viewerJwt = memberToken(viewer, viewerEmail);
  const viewerMe = await memberRequest("/api/auth/me", viewerJwt);
  assert.equal(viewerMe.status, 200);
  const viewerMeBody = await viewerMe.json();
  assert.equal(viewerMeBody.role, "Member");
  assert.deepEqual(viewerMeBody.permissions, ["dashboard"]);
  assert.equal((await memberRequest("/api/jobs", viewerJwt)).status, 200, "viewer may read dashboard job feed");
  assert.equal((await memberRequest("/api/jobs", viewerJwt, {
    method: "POST",
    body: { title: "Should fail", client: "No access" },
  })).status, 403);
  assert.equal((await memberRequest("/api/clients", viewerJwt)).status, 403);
  assert.equal((await memberRequest("/api/files", viewerJwt)).status, 403);
  assert.equal((await memberRequest("/api/payroll", viewerJwt)).status, 403);
  assert.equal((await memberRequest("/api/users", viewerJwt)).status, 403);
  assert.equal((await memberRequest("/api/settings", viewerJwt, { method: "PUT", body: { name: "Nope" } })).status, 403);

  const wrongAccountJwt = jwt.sign(
    { id: viewer.userId, email: viewerEmail, account_id: b.accountId },
    jwtSecret,
    { expiresIn: "10m" }
  );
  assert.equal((await memberRequest("/api/jobs", wrongAccountJwt)).status, 401);

  const wrongWorkspaceRemoval = await deprovisionMember("hub-org-b-1234", "hub-viewer-a-1234");
  assert.equal(wrongWorkspaceRemoval.response.status, 200, JSON.stringify(wrongWorkspaceRemoval.payload));
  assert.equal(wrongWorkspaceRemoval.payload.alreadyAbsent, true);
  assert.equal((await memberRequest("/api/auth/me", viewerJwt)).status, 200, "wrong-workspace deprovision must not affect the member");

  const ownerRemoval = await deprovisionMember("hub-org-a-1234", "hub-user-a-1234");
  assert.equal(ownerRemoval.response.status, 409, "Hub team revocation must never remove the Tiquet owner/admin");

  const removedViewer = await deprovisionMember("hub-org-a-1234", "hub-viewer-a-1234");
  assert.equal(removedViewer.response.status, 200, JSON.stringify(removedViewer.payload));
  assert.equal(removedViewer.payload.deprovisioned, true);
  assert.equal(removedViewer.payload.organizationId, "hub-org-a-1234");
  assert.equal((await memberRequest("/api/auth/me", viewerJwt)).status, 401, "existing JWT must stop working immediately after deprovision");

  const repeatedRemoval = await deprovisionMember("hub-org-a-1234", "hub-viewer-a-1234");
  assert.equal(repeatedRemoval.response.status, 200);
  assert.equal(repeatedRemoval.payload.alreadyAbsent, true);

  const repeatedA = await provision("hub-org-a-1234", "Tiquet Business A", "hub-user-a-1234", email);
  assert.equal(repeatedA.accountId, a.accountId, "provisioning must be idempotent for the same workspace");
  assert.equal(repeatedA.userId, a.userId, "owner identity must be stable for the same workspace");

  const summaryA = await platformRequest("/api/platform/summary/hub-org-a-1234");
  const summaryB = await platformRequest("/api/platform/summary/hub-org-b-1234");
  assert.equal(summaryA.response.status, 200, JSON.stringify(summaryA.payload));
  assert.equal(summaryB.response.status, 200, JSON.stringify(summaryB.payload));
  assert.equal(summaryA.payload.account.name, "Tiquet Business A");
  assert.equal(summaryB.payload.account.name, "Tiquet Business B");
  assert.notEqual(summaryA.payload.subjectId, summaryB.payload.subjectId);

  const unsigned = await fetch(base + "/api/platform/provision", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(unsigned.status, 401);

  console.log("Tiquet platform provisioning isolation: PASS");
})().catch(error => {
  console.error(error);
  process.exit(1);
});
