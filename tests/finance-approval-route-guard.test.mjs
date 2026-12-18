import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const source=readFileSync(new URL('../server/index.js',import.meta.url),'utf8');
test('approval endpoint authenticates but delegates authorisation to finance service',()=>{
 const route=source.match(/app\.post\("\/api\/jobs\/:id\/payment-adjustments\/:adjustmentId\/approve"[^\n]*/g)||[];
 assert.equal(route.length,1);
 assert.match(route[0],/authenticateToken,async\(req,res\)/);
 assert.doesNotMatch(route[0],/requireAdmin/);
 assert.match(source,/approvePaymentAdjustment\(db,\{accountId:req\.accountId,jobId:req\.params\.id,actor:req\.user\.id/);
});
test('proposal endpoint remains admin-only',()=>{
 assert.match(source,/app\.post\("\/api\/jobs\/:id\/payment-adjustments",authenticateToken,requireAdmin,/);
});
test('finance service checks delegated permission and rejects self approval',()=>{
 const owner=readFileSync(new URL('../server/financeOwner.js',import.meta.url),'utf8');
 const payment=readFileSync(new URL('../server/paymentReconciliation.js',import.meta.url),'utf8');
 assert.match(owner,/finance\.adjustment\.approve/);
 assert.match(owner,/FOR SHARE OF u,a/);
 assert.match(payment,/assertAdjustmentApprover\(tx,accountId,actor\)/);
 assert.match(payment,/row\.proposed_by===actor/);
});
