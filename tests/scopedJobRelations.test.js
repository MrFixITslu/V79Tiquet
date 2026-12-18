import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import { createScopedJobRelations } from '../server/scopedJobRelations.mjs';
import { markNotificationRead } from '../server/notificationRead.mjs';

function fixture(t){
 const sqlite=new DatabaseSync(':memory:');
 t.after(()=>sqlite.close());
 sqlite.exec(`
 CREATE TABLE jobs(id TEXT PRIMARY KEY,account_id TEXT);
 CREATE TABLE job_tags(job_id TEXT REFERENCES jobs(id),tag TEXT,account_id TEXT);
 CREATE TABLE activity_logs(id TEXT PRIMARY KEY,job_id TEXT REFERENCES jobs(id),action TEXT,timestamp TEXT,account_id TEXT);
 CREATE TABLE job_messages(id TEXT PRIMARY KEY,job_id TEXT REFERENCES jobs(id),content TEXT,timestamp TEXT,account_id TEXT);
 CREATE TABLE notifications(id TEXT PRIMARY KEY,user_id TEXT,account_id TEXT,isRead INTEGER DEFAULT 0);
 INSERT INTO jobs VALUES('job-a','org-a');
 INSERT INTO job_tags VALUES('job-a','own','org-a'),('job-a','mismatched','org-b');
 INSERT INTO activity_logs VALUES('a1','job-a','own','1','org-a'),('a2','job-a','mismatched','2','org-b');
 INSERT INTO job_messages VALUES('m1','job-a','own','1','org-a'),('m2','job-a','mismatched','2','org-b');
 INSERT INTO notifications(id,user_id,account_id) VALUES('n1','user-a','org-a'),('n2','user-b','org-a'),('n3','user-a','org-b'),('n4',NULL,'org-a');
 `);
 const db={prepare(sql){const s=sqlite.prepare(sql);return {all:async(...args)=>s.all(...args),run:async(...args)=>s.run(...args)};}};
 const relation=createScopedJobRelations(db);
 const mark=(id,user,account)=>markNotificationRead(db,{id,userId:user,accountId:account});
 return {relation,mark,sqlite};
}
for(const [fn,field] of [['getJobTags',null],['getJobActivityLogs','action'],['getJobMessages','content']]){
 test(fn+' excludes inconsistent account rows and preserves own rows',async t=>{
  const {relation}=fixture(t);
  const rows=await relation[fn]('job-a','org-a');
  assert.deepEqual(field?rows.map(r=>r[field]):rows,['own']);
 });
}
test('private notification read state remains recipient scoped',async t=>{
 const {mark,sqlite}=fixture(t);
 await mark('n2','user-a','org-a');
 await mark('n3','user-a','org-a');
 await mark('n1','user-a','org-a');
 await mark('n4','user-a','org-a');
 const states=sqlite.prepare('SELECT id,isRead FROM notifications ORDER BY id').all().map(r=>[r.id,r.isRead]);
 assert.deepEqual(states,[['n1',1],['n2',0],['n3',0],['n4',1]]);
});

test('mark-all preserves private notifications of other recipients and workspaces',async t=>{
 const {mark,sqlite}=fixture(t);
 await mark(null,'user-a','org-a');
 assert.deepEqual(sqlite.prepare('SELECT isRead FROM notifications ORDER BY id').all().map(r=>r.isRead),[1,0,0,0]);
});
test('missing relation scope fails closed',async t=>{
 const {relation}=fixture(t);
 for(const method of Object.values(relation))await assert.rejects(method('job-a',undefined),/scope required/);
});
