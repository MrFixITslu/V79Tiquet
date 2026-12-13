import crypto from 'node:crypto';
const ORG=/^[A-Za-z0-9._:-]{8,180}$/;
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function planningEventId(accountId,jobId) {
  const hash=crypto.createHash('sha256').update(JSON.stringify([accountId,jobId])).digest('hex');
  return 'tiquet-plan-'+hash.slice(0,48);
}

export function planningApprovalPayload(row,job,organizationId) {
  if(!organizationId||!job?.id||!job?.title||!job?.client)
    throw new Error('Planning event requires organisation, job and customer.');
  return {
    eventId:row.eventId,organizationId,jobId:job.id,
    ticketNumber:String(job.id),customerName:String(job.client),
    jobTitle:String(job.title),approvedAt:row.approvedAt,
    approval:'client-quote-approved',
    ...(row.commercialSnapshot ? (row.commercialSnapshot.commitment?{version:3,finance:Object.fromEntries(Object.entries(row.commercialSnapshot).filter(([k])=>k!=="commitment")),commitment:row.commercialSnapshot.commitment}:{version:2,finance:row.commercialSnapshot}) : {})
  };
}

export function snapshotCommercialTerms(job) {
  const value = job?.amount;
  if (value === null || value === undefined || typeof value !== 'number' || !Number.isFinite(value) || value < 0 ||
      !Number.isSafeInteger(Math.round(value*100)) || Math.abs(value*100-Math.round(value*100))>1e-5)
    throw Object.assign(new Error('Record the agreed quote amount before approval.'),{statusCode:422});
  const depositPolicy = job.depositPolicy || 'review_pending';
  if (!['review_pending','twenty_percent','waived'].includes(depositPolicy))
    throw Object.assign(new Error('Invalid deposit policy.'),{statusCode:409});
  // Revenue is not a cost budget. Leave it unknown until explicitly set.
  const currency=String(job.currency||'').toUpperCase();
  if(!['XCD','USD'].includes(currency)) throw Object.assign(new Error('Record the workspace currency before approval.'),{statusCode:422});
  return {currency,agreedValueMinor:Math.round(value*100),budgetMinor:null,
    depositPolicy,depositMinor:depositPolicy==='review_pending'?null:depositPolicy==='waived'?0:Math.round(value*20)};
}

export async function queueTiquetPlanningApproval(tx,{jobId,accountId,approvedAt}) {
  const id=planningEventId(accountId,jobId);
  const account=(await tx.query('SELECT hub_organization_id FROM accounts WHERE id=$1 FOR SHARE',[accountId])).rows[0];
  const rows=(await tx.query('SELECT j.amount,j.depositPolicy,j.intakeEventId,s.currency FROM jobs j LEFT JOIN settings s ON s.account_id=j.account_id WHERE j.id=$1 AND j.account_id=$2 FOR UPDATE OF j',[jobId,accountId])).rows;
  const job=rows[0];
  if(!job) throw Object.assign(new Error('Job not found'),{statusCode:404});
  if(rows.length!==1)throw Object.assign(Error('Workspace currency requires reconciliation'),{statusCode:409});
  if(!ORG.test(account?.hub_organization_id||'')) throw Object.assign(new Error('Verified Hub organisation required before approval.'),{statusCode:409});
  const finance=snapshotCommercialTerms(job);
  if(job.intakeEventId){
    const receipt=(await tx.query('SELECT commitment_id,commitment_digest,customer_organization_id,event_id,commitment_value_minor FROM website_conversion_receipts WHERE account_id=$1 AND job_id=$2 AND event_id=$3',[accountId,jobId,job.intakeEventId])).rows[0];
    // CRM conversions must retain their durable intake receipt. Legacy public
    // enquiry or Hub-help references are not CRM conversion identities.
    if(/^v79-crm-/i.test(job.intakeEventId)&&!receipt)
      throw Object.assign(Error("CRM conversion receipt missing; reconcile before approving planning."),{statusCode:409});
    if(receipt&&!receipt.commitment_id&&(receipt.commitment_digest||receipt.customer_organization_id||receipt.commitment_value_minor!=null))
      throw Object.assign(Error("Incomplete commitment provenance; reconcile before approving planning."),{statusCode:409});
    if(receipt?.commitment_id){
      if(receipt.commitment_value_minor==null||Number(receipt.commitment_value_minor)!==finance.agreedValueMinor||finance.currency!=="XCD"||!receipt.commitment_digest||!receipt.customer_organization_id)throw Object.assign(Error("Commitment provenance requires reconciliation."),{statusCode:409});
      finance.commitment={commitmentId:receipt.commitment_id,commitmentDigest:receipt.commitment_digest,customerOrganizationId:receipt.customer_organization_id,eventId:receipt.event_id};
    }
  }
  await tx.query(
    'INSERT INTO tiquet_planning_outbox '+
    '(account_id,job_id,event_id,approved_at,status,attempts,commercial_snapshot,hub_organization_id)'+
    " VALUES($1,$2,$3,$4,'pending',0,$5::jsonb,$6) "+
    'ON CONFLICT(account_id,job_id) DO NOTHING',
    [accountId,jobId,id,approvedAt,JSON.stringify(finance),account.hub_organization_id]
  );
  return id;
}

export async function deliverPlanningApproval({db,fetchImpl=fetch,baseUrl,secret,row}) {
  if(!baseUrl||!secret||secret.length<32)return {kind:'disabled'};
  if(!/^https:\/\//.test(baseUrl))return {kind:'disabled'};
  const job=(await db.query('SELECT id,title,client FROM jobs WHERE id=$1 AND account_id=$2',
    [row.jobId,row.accountId])).rows[0];
  const account=(await db.query('SELECT hub_organization_id FROM accounts WHERE id=$1',
    [row.accountId])).rows[0];
  if(!job)return {kind:'permanent',reason:'Ticket missing'};
  if(!ORG.test(row.pinnedOrganizationId||'')||account?.hub_organization_id!==row.pinnedOrganizationId)return {kind:'permanent',reason:'Approval organisation requires explicit reconciliation'};
  const payload=planningApprovalPayload(row,job,row.pinnedOrganizationId);
  const response=await fetchImpl(baseUrl.replace(/\/$/,'')+
    '/api/gateway/webhooks/tiquet/planning/approved',{
      method:'POST',
      headers:{'Content-Type':'application/json','X-Tiquet-Planning-Secret':secret},
      body:JSON.stringify(payload),redirect:'error',signal:AbortSignal.timeout(8500)
    });
  if(response.ok){
    const body=await response.json();
    if(body?.ok!==true||!UUID.test(body?.projectId||''))return {kind:'retry',reason:'FFPRO acknowledgement invalid'};
    return {kind:'sent',projectId:body.projectId};
  }
  if(response.status===401||response.status===403||response.status===409)
    return {kind:'permanent',reason:'FFPRO rejected planning event ('+response.status+')'};
  return {kind:'retry',reason:'FFPRO not ready ('+response.status+')'};
}
