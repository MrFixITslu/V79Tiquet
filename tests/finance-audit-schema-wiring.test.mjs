import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const db=readFileSync(new URL('../server/db.js',import.meta.url),'utf8');
const schema=readFileSync(new URL('../server/schema.sql',import.meta.url),'utf8');
const migration=readFileSync(new URL('../server/finance-approval-audit-migration.sql',import.meta.url),'utf8');
test('database initialisation executes the reviewed schema file',()=>{
 assert.match(db,/path\.resolve\('server\/schema\.sql'\)/);
 assert.match(db,/await poolInstance\.query\(schemaSql\)/);
});
test('finance audit migration is present exactly once in startup schema',()=>{
 const ddl=migration.slice(migration.indexOf('CREATE TABLE IF NOT EXISTS finance_permission_audit')).trim();
 assert.ok(ddl.length>100);
 assert.equal(schema.split('CREATE TABLE IF NOT EXISTS finance_permission_audit').length-1,1);
 assert.ok(schema.includes(ddl));
});
test('audit schema retains grant/revoke evidence without job foreign key',()=>{
 assert.match(migration,/account_id TEXT NOT NULL/);
 assert.match(migration,/actor_user_id TEXT NOT NULL/);
 assert.match(migration,/target_user_id TEXT NOT NULL/);
 assert.doesNotMatch(migration,/REFERENCES\s+jobs/i);
 assert.match(migration,/CREATE INDEX IF NOT EXISTS idx_finance_permission_audit_tenant_time/);
});
