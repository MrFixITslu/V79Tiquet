import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const source=(path)=>readFileSync(new URL('../'+path,import.meta.url),'utf8');
test('new workspace settings default to XCD on fresh and existing schemas',()=>{
 const schema=source('server/schema.sql');
 const settings=schema.match(/CREATE TABLE IF NOT EXISTS settings \([\s\S]*?\);/)[0];
 assert.match(settings,/currency TEXT DEFAULT 'XCD'/);
 assert.match(schema,/ALTER TABLE settings ALTER COLUMN currency SET DEFAULT 'XCD';/);
 assert.doesNotMatch(schema,/UPDATE settings SET currency/i);
});
test('Hub provisioning creates XCD settings without changing existing currencies',()=>{
 const text=source('server/hubProvisioning.js');
 assert.equal((text.match(/INSERT INTO settings \(id, name, email, account_id, currency\) VALUES \(\?, \?, \?, \?, 'XCD'\)/g)||[]).length,2);
 assert.doesNotMatch(text,/UPDATE settings SET currency/i);
});
