import test from "node:test";
import assert from "node:assert/strict";
import {createInternalLabourRates} from "../server/internal-labour-rates.mjs";
const actor={accountId:"account",organizationId:"org",hubUserId:"owner",localUserId:"local"};
const input={staffId:"founder",hourlyRateXcd:"70",effectiveFrom:"2026-11-30",requestId:"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"};
function fixture({mapping=true,rows=[],prior=null,latest=null}={}){
 const calls=[];
 const tx={async query(sql,args){calls.push({sql,args});
 if(sql.startsWith("SELECT a.id"))return {rows:mapping?[{id:"account",local_user_id:"local"}]:[]};
 if(sql.startsWith("SELECT id,name"))return {rows:[]};
 if(sql.includes("AND request_id="))return {rows:prior?[prior]:[]};
 if(sql.includes("AND staff_id="))return {rows:latest?[latest]:[]};
 if(sql.startsWith("SELECT COUNT"))return {rows:[{count:rows.length}]};
 if(sql.startsWith("SELECT staff_id"))return {rows};
 if(sql.startsWith("INSERT"))return {rows:[]};
 throw Error("Unexpected SQL");
 }};
 return {calls,service:createInternalLabourRates({db:{transaction:fn=>()=>fn(tx)},ownerOrganizationId:"org",ownerHubUserId:"owner",now:()=>new Date("2026-11-30T20:00:00Z")})};
}
test("owner and tenant identity required before DB access",async()=>{const {service,calls}=fixture();for(const a of [{...actor,hubUserId:"admin"},{...actor,organizationId:"other"}])await assert.rejects(service.read(a),{status:403});assert.equal(calls.length,0);});
test("live owner mapping required",async()=>{await assert.rejects(fixture({mapping:false}).service.read(actor),{status:403});});
test("append exact internal XCD rate under account lock",async()=>{const {service,calls}=fixture();const result=await service.append(actor,input);assert.equal(result.duplicate,false);assert.ok(calls[0].sql.includes("FOR UPDATE"));const insert=calls.at(-1);assert.equal(insert.args[4],7000);assert.equal(insert.args[6],"owner");assert.ok(!insert.sql.includes("employees"));});
test("reject unsafe inputs and backdates",async()=>{for(const x of [{hourlyRateXcd:"0"},{hourlyRateXcd:"70.001"},{effectiveFrom:"2026-11-29"},{staffId:"other"}])await assert.rejects(fixture().service.append(actor,{...input,...x}));});
test("reject overlapping and historical effective dates",async()=>{await assert.rejects(fixture({latest:{effective_from:"2026-12-01"}}).service.append(actor,input),{status:409});});
test("idempotent replay; reject conflicting request identifier",async()=>{const prior={staff_id:"founder",rate_id:"r1",effective_from:"2026-11-30",rate_minor:7000};assert.deepEqual(await fixture({prior}).service.append(actor,input),{rateId:"r1",duplicate:true});await assert.rejects(fixture({prior}).service.append(actor,{...input,hourlyRateXcd:"71"}),{status:409});});
test("read immutable history with exclusive end date",async()=>{const rows=[{staff_id:"founder",rate_id:"r1",effective_from:"2026-11-30",rate_minor:7000,staff_name_snapshot:"Founder"},{staff_id:"founder",rate_id:"r2",effective_from:"2026-12-01",rate_minor:8000,staff_name_snapshot:"Founder"}];const r=await fixture({rows}).service.read(actor);assert.equal(r.rates[0].effectiveTo,"2026-12-01");assert.equal(r.rates[0].hourlyRateXcd,"70.00");assert.equal(r.rates[1].effectiveTo,null);});
