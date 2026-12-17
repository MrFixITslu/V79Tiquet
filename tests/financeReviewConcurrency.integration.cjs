const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const {Pool}=require('pg');
if(!process.env.DATABASE_URL)throw new Error('DATABASE_URL is required for finance-review PostgreSQL acceptance.');
const pool=new Pool({connectionString:process.env.DATABASE_URL,max:8,connectionTimeoutMillis:5000});
(async()=>{
 let appDb=null;
 const suffix=crypto.randomUUID(),accountId='finance-review-it-'+suffix,jobId='finance-review-job-'+suffix;
 const ownerId=crypto.randomUUID(),localAdminId=crypto.randomUUID(),managerId=crypto.randomUUID();
 const projectId=crypto.randomUUID(),planningEventId=crypto.randomUUID();
 try{
  const {default:db,ensureDbReady}=await import('../server/db.js');
  appDb=db;
  await ensureDbReady();
  const objects=(await pool.query("SELECT to_regclass('public.tiquet_finance_review_outbox') AS outbox,to_regclass('public.job_payment_positions_v2') AS position_view,to_regclass('public.payment_adjustments') AS adjustments")).rows[0];
  assert.ok(objects.outbox,'finance-review outbox migration must be applied');
  assert.ok(objects.position_view,'versioned payment-position view must remain present');
  assert.ok(objects.adjustments,'existing adjustment ledger must remain present');
  const columns=(await pool.query("SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='jobs' AND column_name IN ('financereviewstatus','financereviewrevision')")).rows.map(x=>x.column_name);
  assert.ok(columns.includes('financereviewstatus'));assert.ok(columns.includes('financereviewrevision'));
  await pool.query('INSERT INTO accounts(id,name,createdat,status,hub_organization_id) VALUES($1,$2,$3,$4,$5)',
   [accountId,'Finance Review Integration QA',new Date().toISOString(),'active','hub-org-'+suffix]);
  await pool.query("INSERT INTO users(id,name,email,role,account_id,oauth_provider,hub_user_id) VALUES($1,'Linked Owner',$2,'Admin',$3,'v79-hub',$4),($5,'Local Admin',$6,'Admin',$3,'password',NULL),($7,'Manager',$8,'Manager',$3,'v79-hub',$9)",
   [ownerId,'owner-'+suffix+'@example.test',accountId,'hub-owner-'+suffix,localAdminId,'local-'+suffix+'@example.test',managerId,'manager-'+suffix+'@example.test','hub-manager-'+suffix]);
  await pool.query("INSERT INTO settings(id,account_id,currency) VALUES($1,$2,'XCD')",
   [crypto.randomUUID(),accountId]);
  await pool.query("INSERT INTO jobs(id,title,client,status,createdat,priority,amount,account_id,depositpolicy,financereviewstatus,financereviewrevision) VALUES($1,'Synthetic finance review','QA Customer','in-progress',$2,'normal',500,$3,'waived','clear',0)",
   [jobId,new Date().toISOString(),accountId]);
  await pool.query("INSERT INTO tiquet_planning_outbox(account_id,job_id,event_id,approved_at,status,project_id,commercial_snapshot) VALUES($1,$2,$3,$4,'sent',$5,$6::jsonb)",
   [accountId,jobId,planningEventId,new Date().toISOString(),projectId,JSON.stringify({currency:'XCD',agreedValueMinor:50000,depositPolicy:'waived',depositMinor:0})]);
  const {queueTiquetFinanceReviewEvent}=await import('../server/tiquetFinanceReviewGateway.js');
  const {resolveTiquetFinanceReview}=await import('../server/paymentReconciliation.js');
  const queueOne=()=>db.transaction(tx=>queueTiquetFinanceReviewEvent(tx,{accountId,jobId,status:'review_required',reason:'Concurrent synthetic deposit review',actor:ownerId}));
  const queued=await Promise.all([queueOne(),queueOne(),queueOne()]);
  console.log('FINANCE_REVIEW_CONCURRENT_RESULTS',JSON.stringify(queued));
  assert.equal(queued.filter(x=>x.duplicate).length,2,'job row lock must serialise concurrent review creation');
  assert.equal(queued.filter(x=>!x.duplicate).length,1,'exactly one review event should be created');
  let state=(await pool.query('SELECT financereviewstatus,financereviewrevision FROM jobs WHERE id=$1',[jobId])).rows[0];
  assert.equal(state.financereviewstatus,'review_required');assert.equal(Number(state.financereviewrevision),1);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM tiquet_finance_review_outbox WHERE account_id=$1',[accountId])).rows[0].n,1);
  const resolution={accountId,jobId,evidenceReference:'https://example.test/evidence/'+suffix,reason:'Synthetic review resolved with evidence.'};
  await assert.rejects(()=>resolveTiquetFinanceReview(db,{...resolution,actor:localAdminId}),e=>e.statusCode===403&&e.code==='FORBIDDEN');
  await assert.rejects(()=>resolveTiquetFinanceReview(db,{...resolution,actor:managerId}),e=>e.statusCode===403&&e.code==='FORBIDDEN');
  const resolved=await resolveTiquetFinanceReview(db,{...resolution,actor:ownerId});
  assert.equal(resolved.status,'resolved');assert.equal(resolved.duplicate,false);
  const duplicate=await resolveTiquetFinanceReview(db,{...resolution,actor:ownerId});
  assert.equal(duplicate.duplicate,true);
  state=(await pool.query('SELECT financereviewstatus,financereviewrevision FROM jobs WHERE id=$1',[jobId])).rows[0];
  assert.equal(state.financereviewstatus,'resolved');assert.equal(Number(state.financereviewrevision),2);
  const events=(await pool.query('SELECT revision,review_status,delivery_status,actor FROM tiquet_finance_review_outbox WHERE account_id=$1 AND job_id=$2 ORDER BY revision',[accountId,jobId])).rows;
  assert.equal(events.length,2);assert.deepEqual(events.map(x=>Number(x.revision)),[1,2]);
  assert.deepEqual(events.map(x=>x.review_status),['review_required','resolved']);
  assert.ok(events.every(x=>x.delivery_status==='pending'));
  assert.equal(events[1].actor,ownerId);
  console.log('PASS PostgreSQL finance-review concurrency, revision ordering, tenant-scoped persistence, owner-only resolution and idempotency.');
 }finally{
  await pool.query('DELETE FROM tiquet_finance_review_outbox WHERE account_id=$1',[accountId]);
  await pool.query('DELETE FROM tiquet_planning_outbox WHERE account_id=$1',[accountId]);
  await pool.query('DELETE FROM activity_logs WHERE account_id=$1',[accountId]);
  await pool.query('DELETE FROM jobs WHERE id=$1 AND account_id=$2',[jobId,accountId]);
  await pool.query('DELETE FROM settings WHERE account_id=$1',[accountId]);
  await pool.query('DELETE FROM users WHERE account_id=$1',[accountId]);
  await pool.query('DELETE FROM accounts WHERE id=$1',[accountId]);
  await pool.end();
  if(appDb?.pool)await appDb.pool.end();
 }
})().catch(error=>{console.error(error);process.exitCode=1;});
