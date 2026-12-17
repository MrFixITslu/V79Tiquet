import crypto from 'node:crypto';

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
    ...(row.commercialSnapshot ? {version:2, finance:row.commercialSnapshot} : {})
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
  const job=(await tx.query('SELECT j.amount::double precision AS amount,j.depositPolicy FROM jobs j WHERE j.id=$1 AND j.account_id=$2 FOR UPDATE OF j',[jobId,accountId])).rows[0];
  if(!job) throw Object.assign(new Error('Job not found'),{statusCode:404});
  const currencies=(await tx.query('SELECT DISTINCT UPPER(TRIM(currency)) AS currency FROM settings WHERE account_id=$1 AND currency IS NOT NULL AND TRIM(currency)<>\'\'',[accountId])).rows;
  if(currencies.length!==1) throw Object.assign(new Error('Workspace currency is missing or ambiguous.'),{statusCode:409});
  job.currency=currencies[0].currency;
  if(!job) throw Object.assign(new Error('Job not found'),{statusCode:404});
  const finance=snapshotCommercialTerms(job);
  await tx.query(
    'INSERT INTO tiquet_planning_outbox '+
    '(account_id,job_id,event_id,approved_at,status,attempts,commercial_snapshot)'+
    " VALUES($1,$2,$3,$4,'pending',0,$5::jsonb) "+
    'ON CONFLICT(account_id,job_id) DO NOTHING',
    [accountId,jobId,id,approvedAt,JSON.stringify(finance)]
  );
  return id;
}

export async function deliverPlanningApproval({db,fetchImpl=fetch,baseUrl,secret,row}) {
  if(!baseUrl||!secret||secret.length<32)return {kind:'disabled'};
  if(!/^https:\/\//.test(baseUrl))return {kind:'disabled'};
  const job=(await db.query('SELECT id,title,client,status,quoteApproved AS "quoteApproved",depositPolicy AS "depositPolicy",depositPaid AS "depositPaid",financeReviewStatus AS "financeReviewStatus" FROM jobs WHERE id=$1 AND account_id=$2',
    [row.jobId,row.accountId])).rows[0];
  const account=(await db.query('SELECT hub_organization_id FROM accounts WHERE id=$1',
    [row.accountId])).rows[0];
  if(!job)return {kind:'permanent',reason:'Ticket missing'};
  if(job.status==='cancelled')return {kind:'permanent',reason:'Ticket cancelled'};
  if(job.financeReviewStatus==='review_required'||!job.quoteApproved||
      !(job.depositPolicy==='waived'||(job.depositPolicy==='twenty_percent'&&job.depositPaid)))
    return {kind:'retry',reason:'Commercial approval or deposit requires reconciliation'};
  if(!account?.hub_organization_id)return {kind:'retry',reason:'Hub organisation not provisioned'};
  const payload=planningApprovalPayload(row,job,account.hub_organization_id);
  const response=await fetchImpl(baseUrl.replace(/\/$/,'')+
    '/api/gateway/webhooks/tiquet/planning/approved',{
      method:'POST',
      headers:{'Content-Type':'application/json','X-Tiquet-Planning-Secret':secret},
      body:JSON.stringify(payload),redirect:'error',signal:AbortSignal.timeout(8500)
    });
  if(response.ok){
    const body=await response.json();
    if(!body?.projectId)return {kind:'retry',reason:'FFPRO omitted project ID'};
    return {kind:'sent',projectId:body.projectId};
  }
  if(response.status===401||response.status===403||response.status===409)
    return {kind:'permanent',reason:'FFPRO rejected planning event ('+response.status+')'};
  return {kind:'retry',reason:'FFPRO not ready ('+response.status+')'};
}
