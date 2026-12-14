import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';

const read = path => readFileSync(new URL('../'+path,import.meta.url),'utf8');
const schema=read('server/schema.sql');
const view = name => {
 const start=schema.indexOf('CREATE OR REPLACE VIEW '+name+' AS');
 assert.ok(start>=0,'Missing view '+name);
 return schema.slice(start,schema.indexOf(';',start)+1);
};

test('legacy payment view keeps the exact original-image seven-column contract',()=>{
 assert.equal(createHash('sha256').update(view('job_payment_positions')).digest('hex'),
 '68276295d4422fb437e17b1b3aa6e5f20a992344b3b4b419039e07044e04c439');
 assert.equal((schema.match(/CREATE OR REPLACE VIEW job_payment_positions AS/g)||[]).length,1);
});

test('new payment view preserves the reviewed currency reconciliation contract independently',()=>{
 const canonical=view('job_payment_positions_v2').replace('job_payment_positions_v2 AS','job_payment_positions AS');
 assert.equal(createHash('sha256').update(canonical).digest('hex'),
 'fe76fe598053ad73b900790db12cea90d165cef069bdad0e986dd6884b3fba84');
 assert.equal((schema.match(/CREATE OR REPLACE VIEW job_payment_positions_v2 AS/g)||[]).length,1);
 assert.doesNotMatch(schema,/DROP\s+VIEW\s+(?:IF\s+EXISTS\s+)?job_payment_positions\b/i);
});

test('all guarded financial consumers use v2, not the legacy view',()=>{
 for(const path of ['server/dashboardPaymentSummary.js','server/index.js','server/jobCommercialSync.js','server/paymentReconciliation.js','server/settlementDashboard.js','server/tiquetPlanningClosure.js']){
  const source=read(path);
  assert.match(source,/\bjob_payment_positions_v2\b/,path);
  assert.doesNotMatch(source,/\bjob_payment_positions\b/,path);
 }
});
