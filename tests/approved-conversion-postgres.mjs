import test, {after,before} from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import db,{ensureDbReady} from "../server/db.js";
import {persistApprovedConversion, ConversionConflict} from "../server/approvedConversion.js";
const accountId="qa-conversion-a";
const otherAccount="qa-conversion-b";
const now=new Date().toISOString();
const fixture=(eventId="v79-crm-"+randomUUID(),a=accountId)=>({
 accountId:a,body:{source:"website-crm-approved",eventId},now,
 job:{id:randomUUID(),title:"Synthetic QA",description:"QA only",secureToken:randomUUID(),secureTokenExpires:now},
 client:{id:randomUUID(),name:"Synthetic QA",email:"qa@example.invalid",phone:"000",company:"QA",notes:"QA only"}
});
const count=async(table,a=accountId)=>Number((await db.prepare("SELECT count(*) AS n FROM "+table+" WHERE account_id = ?").get(a)).n);
before(async()=>{
 assert.equal(process.env.DB_HOST,"v79-conversion-qa-pg");
 assert.equal(process.env.DB_NAME,"workflowqa");
 await ensureDbReady();
 for(const a of [accountId,otherAccount]) await db.prepare("INSERT INTO accounts (id,name,createdAt) VALUES (?,?,?)").run(a,a,now);
});
after(async()=>{await db.pool?.end()});
test("unapproved requests are rejected without writes",async()=>{
 const f=fixture();f.body.source="website2026";
 await assert.rejects(persistApprovedConversion(db,f),TypeError);
 assert.equal(await count("jobs"),0);
 assert.equal(await count("clients"),0);
});
test("approved conversion writes job, client, tags, audit and receipt with exact identity",async()=>{
 const f=fixture();const r=await persistApprovedConversion(db,f);
 assert.deepEqual(r,{action:"created",jobId:f.job.id,clientId:f.client.id});
 const j=await db.prepare("SELECT clientId,status FROM jobs WHERE id=? AND account_id=?").get(r.jobId,accountId);
 assert.equal(j.clientId,r.clientId);assert.equal(j.status,"request");
 assert.equal((await db.prepare("SELECT leadStatus FROM clients WHERE id=?").get(r.clientId)).leadStatus,"Converted");
 for(const t of ["jobs","clients","job_tags","activity_logs","website_conversion_receipts"])assert.equal(await count(t),1);
});
test("concurrent retries return the exact same linked pair once",async()=>{
 const id="v79-crm-"+randomUUID();
 const r=await Promise.all(Array.from({length:6},()=>persistApprovedConversion(db,fixture(id))));
 assert.equal(r.filter(x=>x.action==="created").length,1);
 assert.equal(new Set(r.map(x=>x.jobId)).size,1);assert.equal(new Set(r.map(x=>x.clientId)).size,1);
 assert.equal(await count("jobs"),2);assert.equal(await count("clients"),2);
});
test("shared contact data never merges distinct approved prospects",async()=>{
 const a=await persistApprovedConversion(db,fixture());
 const b=await persistApprovedConversion(db,fixture());
 assert.notEqual(a.clientId,b.clientId);
 assert.equal(await count("jobs"),4);assert.equal(await count("clients"),4);
});
test("same event from another tenant is rejected without disclosure or writes",async()=>{
 const f=fixture();await persistApprovedConversion(db,f);
 await assert.rejects(persistApprovedConversion(db,fixture(f.body.eventId,otherAccount)),ConversionConflict);
 assert.equal(await count("jobs",otherAccount),0);
 assert.equal(await count("clients",otherAccount),0);
});
test("activity insert conflict rolls back client, job, tags and receipt",async()=>{
 const a=fixture();await persistApprovedConversion(db,a);
 const existing=await db.prepare("SELECT id FROM activity_logs WHERE job_id=?").get(a.job.id);
 const b=fixture();b.activityId=existing.id;
 const before=await Promise.all(["jobs","clients","job_tags","activity_logs","website_conversion_receipts"].map(t=>count(t)));
 await assert.rejects(persistApprovedConversion(db,b));
 assert.deepEqual(await Promise.all(["jobs","clients","job_tags","activity_logs","website_conversion_receipts"].map(t=>count(t))),before);
});
test("deleted job cannot be recreated by replay",async()=>{
 const f=fixture();await persistApprovedConversion(db,f);
 await db.prepare("DELETE FROM jobs WHERE id=? AND account_id=?").run(f.job.id,accountId);
 const n=await count("jobs"),c=await count("clients");
 await assert.rejects(persistApprovedConversion(db,fixture(f.body.eventId)),ConversionConflict);
 assert.equal(await count("jobs"),n);assert.equal(await count("clients"),c);
});
test("unlinked legacy conversion fails closed",async()=>{
 const f=fixture();await db.prepare("INSERT INTO jobs (id,title,client,status,createdAt,priority,account_id,intakeEventId) VALUES (?,?,?,?,?,?,?,?)").run(f.job.id,"Legacy QA","QA","request",now,"medium",accountId,f.body.eventId);
 const n=await count("jobs"),c=await count("clients");
 await assert.rejects(persistApprovedConversion(db,f),ConversionConflict);
 assert.equal(await count("jobs"),n);assert.equal(await count("clients"),c);
});
