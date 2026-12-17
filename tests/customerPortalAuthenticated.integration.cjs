const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const {Pool}=require('pg');
const base=new URL(process.env.TIQUET_TEST_BASE_URL||'http://127.0.0.1:3000');
if(base.protocol!=='http:'||!['127.0.0.1','localhost'].includes(base.hostname))
  throw new Error('Refusing to run: customer portal integration target must be local HTTP loopback.');
if(!process.env.DATABASE_URL)throw new Error('DATABASE_URL is required for disposable customer portal acceptance.');
const pool=new Pool({connectionString:process.env.DATABASE_URL});
const request=async(path,options={})=>{
  const response=await fetch(new URL(path,base),{
    ...options,headers:{'content-type':'application/json',...(options.headers||{})},
    signal:AbortSignal.timeout(8000)
  });
  return {status:response.status,body:await response.json().catch(()=>({})),headers:response.headers};
};
(async()=>{
  const suffix=crypto.randomUUID();
  const accountId='portal-it-'+suffix,jobId='portal-job-'+suffix,userId='portal-user-'+suffix;
  const settingsId='portal-settings-'+suffix;
  const token=crypto.randomBytes(32).toString('base64url');
  const submissionId=crypto.randomUUID();
  try{
    await pool.query('INSERT INTO accounts(id,name,createdat,status,hub_organization_id) VALUES($1,$2,$3,$4,NULL)',
      [accountId,'Isolated Customer Portal QA',new Date().toISOString(),'active']);
    await pool.query('INSERT INTO users(id,name,email,role,account_id,oauth_provider) VALUES($1,$2,$3,$4,$5,NULL)',
      [userId,'Synthetic Portal Reviewer','portal-'+suffix+'@example.test','Admin',accountId]);
    await pool.query('INSERT INTO settings(id,name,currency,account_id) VALUES($1,$2,$3,$4)',
      [settingsId,'Vision79 QA','XCD',accountId]);
    await pool.query(
      'INSERT INTO jobs(id,title,client,description,status,createdat,priority,amount,account_id,securetoken,securetokenexpires,depositpolicy,quoteapproved,depositpaid) '+
      'VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,1,0)',
      [jobId,'Synthetic delivery acceptance','QA Customer','Synthetic data only','review',new Date().toISOString(),
        'normal',500,accountId,token,new Date(Date.now()+3600000).toISOString(),'twenty_percent']);
    await pool.query(
      'INSERT INTO job_delivery_acceptance(account_id,job_id,submission_id,evidence_reference,submitted_by,submitted_at) '+
      'VALUES($1,$2,$3,$4,$5,NOW())',
      [accountId,jobId,submissionId,'https://example.test/synthetic-delivery-evidence.pdf',userId]);

    const loaded=await request('/api/portal/'+token);
    assert.equal(loaded.status,200,'valid customer bearer token must load the portal');
    assert.equal(loaded.body.job.id,jobId);
    assert.equal(loaded.body.deliveryAcceptance.submissionId,submissionId);
    assert.equal(loaded.body.deliveryAcceptance.evidenceReference,'https://example.test/synthetic-delivery-evidence.pdf');
    assert.equal(loaded.body.job.secureToken,undefined,'portal response must not disclose its bearer token');
    assert.equal(loaded.body.job.account_id,undefined,'portal response must not disclose tenant internals');
    assert.equal(loaded.headers.get('cache-control'),'no-store');
    assert.equal(loaded.headers.get('referrer-policy'),'strict-origin-when-cross-origin');

    const accepted=await request('/api/portal/'+token+'/accept-delivery',{
      method:'POST',body:JSON.stringify({submissionId})
    });
    assert.equal(accepted.status,200,'valid customer token must record delivery acceptance');
    assert.ok(accepted.body.acceptedAt);
    const persisted=(await pool.query(
      'SELECT accepted_at,accepted_by FROM job_delivery_acceptance WHERE account_id=$1 AND job_id=$2',[accountId,jobId]
    )).rows[0];
    assert.ok(persisted.accepted_at,'acceptance timestamp must persist in PostgreSQL');
    assert.equal(persisted.accepted_by,'client-portal');

    const refreshed=await request('/api/portal/'+token);
    assert.equal(refreshed.status,200);
    assert.ok(refreshed.body.deliveryAcceptance.acceptedAt,'portal must show the persisted acceptance state');

    const invalid=await request('/api/portal/'+crypto.randomBytes(32).toString('base64url'));
    assert.equal(invalid.status,404,'unknown bearer token must not disclose a job');
    await pool.query('UPDATE jobs SET securetokenrevokedat=NOW() WHERE id=$1 AND account_id=$2',[jobId,accountId]);
    const revoked=await request('/api/portal/'+token);
    assert.equal(revoked.status,404,'revoked customer link must no longer authenticate');

    console.log('Authenticated customer portal PostgreSQL acceptance passed: token scope, safe response, evidence display, delivery acceptance persistence, refresh, invalid-token and revocation checks.');
  }finally{
    await pool.query('DELETE FROM job_delivery_acceptance WHERE account_id=$1',[accountId]);
    await pool.query('DELETE FROM activity_logs WHERE job_id=$1',[jobId]);
    await pool.query('DELETE FROM job_messages WHERE job_id=$1',[jobId]);
    await pool.query('DELETE FROM payments WHERE jobid=$1 AND account_id=$2',[jobId,accountId]);
    await pool.query('DELETE FROM jobs WHERE id=$1 AND account_id=$2',[jobId,accountId]);
    await pool.query('DELETE FROM users WHERE id=$1 AND account_id=$2',[userId,accountId]);
    await pool.query('DELETE FROM settings WHERE id=$1 AND account_id=$2',[settingsId,accountId]);
    await pool.query('DELETE FROM accounts WHERE id=$1',[accountId]);
    await pool.end();
  }
})().catch(error=>{console.error(error);process.exitCode=1;});
