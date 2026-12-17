import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const src=readFileSync(new URL('../server/index.js',import.meta.url),'utf8');
const route=src.slice(src.indexOf('app.post("/api/payments",'),src.indexOf('app.post("/api/payments",')+7500);
test('manual payment endpoint requires staff authentication and invoice permission',()=>{
 assert.match(route,/authenticateToken, requireAnyPagePermission\("invoices"\)/);
});
test('manual payment whitelist excludes unverified external cards',()=>{
 const m=route.match(/const allowedMethods = new Set\(\[([^\]]+)\]\)/);
 assert.ok(m,'manual payment method whitelist exists');
 const methods=[...m[1].matchAll(/"([^"]+)"/g)].map(x=>x[1]);
 assert.deepEqual(methods,['cash','bank_transfer','cheque','other']);
 assert.ok(!methods.includes('card_external'));
 assert.match(route,/if \(!allowedMethods\.has\(method\)\) return badRequest\(res, "Invalid payment method"\)/);
});
test('manual payment remains atomic and account scoped',()=>{
 assert.match(route,/db\.transaction\(async tx/);
 assert.match(route,/SELECT \* FROM jobs WHERE id=\? AND account_id=\? FOR UPDATE/);
 assert.match(route,/queueTiquetPlanningApproval\(tx/);
});
test('manual bank transfer requires a verified reference and duplicate protection',()=>{
 assert.match(route,/method==="bank_transfer"&&!reference/);
 assert.match(route,/PAYMENT_REFERENCE_CONFLICT/);
});
