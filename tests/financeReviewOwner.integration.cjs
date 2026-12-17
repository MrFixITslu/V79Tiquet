const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const {Pool}=require('pg');
if(!process.env.DATABASE_URL)throw new Error('DATABASE_URL is required for finance-owner PostgreSQL acceptance.');
const pool=new Pool({connectionString:process.env.DATABASE_URL});
(async()=>{
  const suffix=crypto.randomUUID();
  const accountId='finance-owner-it-'+suffix,jobId='finance-review-job-'+suffix;
  const ownerId=crypto.randomUUID(),localAdminId=crypto.randomUUID(),managerId=crypto.randomUUID();
  const paymentId=crypto.randomUUID(),planningEventId=crypto.randomUUID(),projectId=crypto.randomUUID();
  try{
    const objects=(await pool.query(
      "SELECT to_regclass('public.job_payment_positions') AS position_view,"+
      "to_regclass('public.payment_adjustments') AS adjustments,"+
      "to_regclass('public.verified_provider_payment_receipts') AS receipts"
    )).rows[0];
    assert.ok(objects.position_view,'payment-position view must be installed by the application schema');
    assert.ok(objects.adjustments,'payment-adjustment table must be installed by the application schema');
    assert.ok(objects.receipts,'verified provider receipt table must be installed by the application schema');
    const columns=(await pool.query(
      "SELECT table_name,column_name FROM information_schema.columns WHERE table_schema='public' AND "+
      "((table_name='tiquet_planning_outbox' AND column_name='commercial_snapshot') OR "+
      "(table_name='payments' AND column_name='payment_currency'))"
    )).rows;
    assert.ok(columns.some(x=>x.table_name==='tiquet_planning_outbox'&&x.column_name==='commercial_snapshot'));
    assert.ok(columns.some(x=>x.table_name==='payments'&&x.column_name==='payment_currency'));

    await pool.query('INSERT INTO accounts(id,name,createdat,status,hub_organization_id) VALUES($1,$2,$3,$4,$5)',
      [accountId,'Finance Owner Integration QA',new Date().toISOString(),'active','hub-org-'+suffix]);
    await pool.query(
      "INSERT INTO users(id,name,email,role,account_id,oauth_provider,hub_user_id) VALUES"+
      "($1,'Linked Finance Owner',$2,'Admin',$3,'v79-hub',$4),"+
      "($5,'Local Administrator',$6,'Admin',$3,'password',NULL),"+
      "($7,'Hub Manager',$8,'Manager',$3,'v79-hub',$9)",
      [ownerId,'owner-'+suffix+'@example.test',accountId,'hub-owner-'+suffix,
       localAdminId,'local-'+suffix+'@example.test',managerId,'manager-'+suffix+'@example.test','hub-manager-'+suffix]);
    await pool.query(
      "INSERT INTO jobs(id,title,client,status,createdat,priority,amount,account_id,depositpolicy,financereviewstatus,financereviewrevision) "+
      "VALUES($1,'Synthetic finance review','QA Customer','in-progress',$2,'normal',500,$3,'twenty_percent','review_required',1)",
      [jobId,new Date().toISOString(),accountId]);
    await pool.query(
      "INSERT INTO payments(id,jobid,amount,method,reference,receivedat,recordedat,recordedby,status,account_id,payment_currency) "+
      "VALUES($1,$2,100,'bank_transfer',$3,$4,$4,'QA fixture','recorded',$5,'XCD')",
      [paymentId,jobId,'qa-'+suffix,new Date().toISOString(),accountId]);
    await pool.query(
      "INSERT INTO tiquet_planning_outbox(account_id,job_id,event_id,approved_at,status,project_id) "+
      "VALUES($1,$2,$3,$4,'sent',$5)",
      [accountId,jobId,planningEventId,new Date().toISOString(),projectId]);

    const {default:db}=await import('../server/db.js');
    const {resolveTiquetFinanceReview}=await import('../server/paymentReconciliation.js');
    const resolution={accountId,jobId,evidenceReference:'https://example.test/finance-evidence/'+suffix,
      reason:'Synthetic qualifying deposit restored in isolated PostgreSQL test.'};

    await assert.rejects(
      ()=>resolveTiquetFinanceReview(db,{...resolution,actor:localAdminId}),
      error=>error.statusCode===403&&error.code==='FORBIDDEN',
      'a local administrator without linked Hub finance-owner identity must be rejected'
    );
    await assert.rejects(
      ()=>resolveTiquetFinanceReview(db,{...resolution,actor:managerId}),
      error=>error.statusCode===403&&error.code==='FORBIDDEN',
      'a linked Hub manager must not resolve a finance hold'
    );
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM tiquet_finance_review_outbox WHERE account_id=$1',[accountId])).rows[0].n,0,
      'unauthorised attempts must not create a resolution event');

    const resolved=await resolveTiquetFinanceReview(db,{...resolution,actor:ownerId});
    assert.equal(resolved.status,'resolved');
    assert.equal(resolved.duplicate,false);
    assert.equal(resolved.position.status,'settled');
    assert.equal(resolved.position.paidMinor,10000);

    const state=(await pool.query(
      'SELECT financereviewstatus,financereviewrevision FROM jobs WHERE id=$1 AND account_id=$2',[jobId,accountId]
    )).rows[0];
    assert.equal(state.financereviewstatus,'resolved');
    assert.equal(Number(state.financereviewrevision),2);
    const event=(await pool.query(
      "SELECT review_status,delivery_status,actor,reason,revision FROM tiquet_finance_review_outbox WHERE account_id=$1 AND job_id=$2",
      [accountId,jobId]
    )).rows[0];
    assert.equal(event.review_status,'resolved');
    assert.equal(event.delivery_status,'pending');
    assert.equal(event.actor,ownerId);
    assert.equal(Number(event.revision),2);
    assert.match(event.reason,/finance evidence/);

    const duplicate=await resolveTiquetFinanceReview(db,{...resolution,actor:ownerId});
    assert.equal(duplicate.status,'resolved');
    assert.equal(duplicate.duplicate,true);
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM tiquet_finance_review_outbox WHERE account_id=$1',[accountId])).rows[0].n,1);

    console.log('Finance-owner PostgreSQL acceptance passed: migration objects, linked Hub owner enforcement, local-admin/manager rejection, deposit restoration gate, audit/outbox persistence and idempotent resolution.');
  }finally{
    await pool.query('DELETE FROM tiquet_finance_review_outbox WHERE account_id=$1',[accountId]);
    await pool.query('DELETE FROM tiquet_planning_outbox WHERE account_id=$1',[accountId]);
    await pool.query('DELETE FROM activity_logs WHERE account_id=$1',[accountId]);
    await pool.query('DELETE FROM payments WHERE account_id=$1',[accountId]);
    await pool.query('DELETE FROM jobs WHERE id=$1 AND account_id=$2',[jobId,accountId]);
    await pool.query('DELETE FROM users WHERE account_id=$1',[accountId]);
    await pool.query('DELETE FROM accounts WHERE id=$1',[accountId]);
    await pool.end();
  }
})().catch(error=>{console.error(error);process.exitCode=1;});
