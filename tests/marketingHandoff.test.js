import test from 'node:test';
import assert from 'node:assert/strict';
import {manualMarketingReference,claimMarketingHandoff,manualHandoffFingerprint} from '../server/marketingHandoff.js';
const reference='cust-123e4567-e89b-42d3-a456-426614174000';
test('manual reference is bounded and canonical; no guessed identity',()=>{
 assert.equal(manualMarketingReference(' '+reference.toUpperCase()+' '),reference);
 assert.equal(manualMarketingReference(undefined),null);
 for(const v of ['Marketing enquiry: '+reference,'../a',{},'cust-fake'])assert.throws(()=>manualMarketingReference(v),{statusCode:400});
});
test('claim is scoped to account and cannot be repeated after deletion',async()=>{
 const calls=[],params={accountId:'a1',reference,jobId:'j1',clientId:'c1',userId:'u1',now:'fixture',fingerprint:'a'.repeat(64)};
 let claimed=false;
 const tx={prepare:sql=>({get:async(...p)=>{calls.push([sql,p]);return sql.includes('SELECT h.job_id')&&claimed?{job_id:'j1',client_id:'c1',recorded_by:'u1',request_fingerprint:params.fingerprint,existing_job_id:'j1'}:undefined;},
 run:async(...p)=>{calls.push([sql,p]);claimed=true;}})};
 await claimMarketingHandoff(tx,params);
 assert.deepEqual(calls[2][1],['a1',reference,'j1','c1','u1','fixture',params.fingerprint]);
 assert.deepEqual(await claimMarketingHandoff(tx,params),{replay:true});
 await assert.rejects(claimMarketingHandoff(tx,{...params,jobId:'j2'}),{statusCode:409});
 await assert.rejects(claimMarketingHandoff(tx,{...params,fingerprint:'b'.repeat(64)}),{statusCode:409});
 assert.equal(calls.filter(([sql])=>sql.startsWith('INSERT')).length,1);
});

test('request hash is canonical and sensitive to changed terms',()=>{
 assert.equal(manualHandoffFingerprint({b:1,a:2}),manualHandoffFingerprint({a:2,b:1}));
 assert.notEqual(manualHandoffFingerprint({a:1}),manualHandoffFingerprint({a:2}));
});
