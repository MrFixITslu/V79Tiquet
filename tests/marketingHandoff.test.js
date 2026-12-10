import test from 'node:test';
import assert from 'node:assert/strict';
import {manualMarketingReference,claimMarketingHandoff} from '../server/marketingHandoff.js';
const reference='cust-123e4567-e89b-42d3-a456-426614174000';
test('manual reference is bounded and canonical; no guessed identity',()=>{
 assert.equal(manualMarketingReference(' '+reference.toUpperCase()+' '),reference);
 assert.equal(manualMarketingReference(undefined),null);
 for(const v of ['Marketing enquiry: '+reference,'../a',{},'cust-fake'])assert.throws(()=>manualMarketingReference(v),{statusCode:400});
});
test('claim is scoped to account and cannot be repeated after deletion',async()=>{
 const calls=[],params={accountId:'a1',reference,jobId:'j1',clientId:'c1',userId:'u1',now:'fixture'};
 let claimed=false;
 const tx={prepare:sql=>({get:async(...p)=>{calls.push([sql,p]);return sql.includes('SELECT job_id')&&claimed?{job_id:'j1'}:undefined;},
 run:async(...p)=>{calls.push([sql,p]);claimed=true;}})};
 await claimMarketingHandoff(tx,params);
 assert.deepEqual(calls[2][1],['a1',reference,'j1','c1','u1','fixture']);
 await assert.rejects(claimMarketingHandoff(tx,{...params,jobId:'j2'}),{statusCode:409});
 assert.equal(calls.filter(([sql])=>sql.startsWith('INSERT')).length,1);
});
