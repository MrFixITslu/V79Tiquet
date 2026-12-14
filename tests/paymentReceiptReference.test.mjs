import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {paymentReceiptReference} from "../src/paymentReceiptReference.js";
test("receipt reference is generated deterministically from the complete stored identifier",()=>{
 const id="11111111-2222-4333-8444-555555555555";
 assert.equal(paymentReceiptReference(id),"PAY-"+id);
 assert.notEqual(paymentReceiptReference(id),paymentReceiptReference(id.slice(0,-1)+"6"));
 assert.equal(paymentReceiptReference(id),paymentReceiptReference(id));
});
test("empty identifiers do not yield invented references",()=>{assert.equal(paymentReceiptReference(""),"");assert.equal(paymentReceiptReference(null),"")});
test("receipt is displayed separately from external transaction evidence",()=>{
 const ui=readFileSync(new URL("../src/components/Invoices.tsx",import.meta.url),"utf8");
 const api=readFileSync(new URL("../server/index.js",import.meta.url),"utf8");
 assert.ok(ui.includes("Automatically generated when the payment is recorded."));
 assert.ok(ui.includes("paymentReceiptReference(result.payment.id)"));
 assert.ok(ui.includes("paymentReceiptReference(payment.id)"));
 assert.ok(ui.includes('required={method==="bank_transfer"}'));
 assert.ok(api.includes('method==="bank_transfer"&&!reference'));
 assert.ok(api.includes("PAYMENT_REFERENCE_CONFLICT"));
});
