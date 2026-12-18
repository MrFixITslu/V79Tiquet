import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const api=readFileSync(new URL('../server/index.js',import.meta.url),'utf8');
const service=readFileSync(new URL('../server/financeApprovalDelegation.js',import.meta.url),'utf8');
const migration=readFileSync(new URL('../server/finance-approval-audit-migration.sql',import.meta.url),'utf8');
test('delegation route requires both authentication and live Admin authorisation',()=>{
 const lines=api.split('\n').filter(x=>x.includes('app.post("/api/finance/adjustment-approvers/:userId"'));
 assert.equal(lines.length,1);
 assert.match(lines[0],/authenticateToken,requireAdmin,async/);
});
test('delegation route accepts only explicit boolean, session identity and scoped account',()=>{
 assert.match(api,/typeof req\.body\?\.enabled!=="boolean"/);
 assert.match(api,/setFinanceAdjustmentApprover\(db,\{accountId:req\.accountId,actor:req\.user\.id,targetUserId:req\.params\.userId,enabled:req\.body\.enabled\}\)/);
});
test('delegation service independently validates owner and target identity',()=>{
 assert.match(service,/assertLinkedFinanceOwner\(tx,accountId,actor\)/);
 assert.match(service,/if\(actor===targetUserId\)fail\(\)/);
 assert.match(service,/u\.account_id=\$2/);
 assert.match(service,/u\.oauth_provider='v79-hub'/);
 assert.match(service,/a\.status='active'/);
});
test('delegation transaction persists audit and permission changes together',()=>{
 assert.match(service,/db\.transaction\(async tx=>/);
 assert.match(service,/DELETE FROM user_permissions/);
 assert.match(service,/INSERT INTO finance_permission_audit/);
 assert.match(migration,/CREATE TABLE IF NOT EXISTS finance_permission_audit/);
 assert.match(migration,/CHECK \(action IN \('grant','revoke'\)\)/);
});
