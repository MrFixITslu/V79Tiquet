import test from "node:test";
import assert from "node:assert/strict";
import {projectSettlementDashboard,readSettlementDashboard} from "../server/settlementDashboard.js";
const row=(id,patch={})=>({job_id:id,status:"invoiced",currency:"XCD",currency_conflict:false,agreed_minor:"10000",gross_minor:"4000",refund_minor:"1000",credit_minor:"500",adjustment_revision:"2",dispatch_confirmed:false,dispatch_uncertain:false,...patch});
test("net receipts, adjusted invoice-stage amounts and balances reconcile without double counting",()=>{
 const r=projectSettlementDashboard([row("a",{dispatch_confirmed:true}),row("b",{currency:"USD",status:"review",gross_minor:"2000",refund_minor:"0",credit_minor:"0"}),row("c",{status:"cancelled",gross_minor:"500",refund_minor:"100",credit_minor:"0"})]);
 assert.equal(r.status,"complete");assert.equal(r.classifiedCount,3);
 const x=r.currencies.XCD;assert.equal(x.grossMinor,4500);assert.equal(x.refundMinor,1100);assert.equal(x.netReceivedMinor,3400);assert.equal(x.invoiceStageValueMinor,9500);assert.equal(x.invoiceStageOutstandingMinor,6500);assert.equal(x.dispatchConfirmedJobs,1);assert.equal(x.cancelledNetMinor,400);
 assert.equal(r.currencies.USD.preInvoiceNetMinor,2000);assert.equal(r.currencies.USD.invoiceStageValueMinor,0);
});
test("ambiguous currencies, conflicting ledger and uncertain dispatch are excluded",()=>{
 const r=projectSettlementDashboard([row("a"),row("b",{currency:null}),row("c",{currency_conflict:true}),row("d",{refund_minor:"5000"}),row("e",{dispatch_uncertain:true}),row("f",{status:"paid"})]);
 assert.equal(r.status,"partial");assert.equal(r.classifiedCount,1);assert.equal(r.reconciliationCount,5);assert.equal(r.currencies.XCD.netReceivedMinor,3000);assert.equal(r.currencies.USD,null);
});
test("overpayment remains separate from outstanding amounts",()=>{
 const r=projectSettlementDashboard([row("a",{gross_minor:"12000",refund_minor:"0",credit_minor:"0"})]);assert.equal(r.currencies.XCD.overpaidMinor,2000);assert.equal(r.currencies.XCD.invoiceStageOutstandingMinor,0);
});
test("duplicate identities, unsafe totals and invalid source data fail closed",()=>{
 assert.equal(projectSettlementDashboard([row("a"),row("a")]).status,"unavailable");
 assert.equal(projectSettlementDashboard([row("a",{agreed_minor:"9007199254740991"}),row("b",{agreed_minor:"9007199254740991"})]).status,"unavailable");
 assert.equal(projectSettlementDashboard(null).status,"unavailable");
 assert.equal(projectSettlementDashboard([row("a",{agreed_minor:"1.2"})]).classifiedCount,0);
});
test("empty scope is distinct from missing classified evidence",()=>{
 const e=projectSettlementDashboard([]);assert.equal(e.status,"complete");assert.equal(e.currencies.XCD.netReceivedMinor,0);
 const u=projectSettlementDashboard([row("a",{currency:null})]);assert.equal(u.status,"partial");assert.equal(u.currencies.XCD,null);
});
test("source query parameterises tenant and all joins, reads only one bounded snapshot",async()=>{
 let calls=0;
 const d={query:async(sql,args)=>{calls++;assert.deepEqual(args,["synthetic-tenant"]);assert.match(sql,/WHERE p\.account_id=\$1/);assert.match(sql,/j\.account_id=p\.account_id/);assert.match(sql,/x\.account_id=p\.account_id/);assert.match(sql,/a\.account_id=p\.account_id/);assert.match(sql,/d\.account_id=p\.account_id/);assert.match(sql,/LIMIT 10001/);assert.doesNotMatch(sql,/\b(INSERT|UPDATE|DELETE)\b/i);return {rows:[row("a")]};}};
 assert.equal((await readSettlementDashboard(d,"synthetic-tenant")).classifiedCount,1);assert.equal(calls,1);
});
