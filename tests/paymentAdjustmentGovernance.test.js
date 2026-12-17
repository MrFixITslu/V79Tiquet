import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const service=readFileSync(new URL('../server/paymentReconciliation.js',import.meta.url),'utf8');
const schema=readFileSync(new URL('../server/schema.sql',import.meta.url),'utf8');
const approval=service.slice(service.indexOf('export async function approvePaymentAdjustment'));
test('pending adjustment approval enforces proposer/approver separation',()=>{
 assert.match(approval,/row\.proposed_by===actor/);
 assert.match(approval,/SEPARATION_OF_DUTIES/);
 assert.ok(approval.indexOf("row.state==='approved'")<approval.indexOf('row.proposed_by===actor'),'idempotent approved retries must remain safe');
});
test('approved refund/credit that invalidates an activated deposit flags project finance review',()=>{
 assert.match(approval,/status='sent' AND project_id IS NOT NULL/);
 assert.match(approval,/queueTiquetFinanceReviewEvent/);
 assert.match(approval,/status:'review_required'/);
 assert.match(approval,/projectReviewRequired/);
});
test('finance review status is constrained and defaults to clear',()=>{
 assert.match(schema,/financeReviewStatus TEXT NOT NULL DEFAULT 'clear'/);
 assert.match(schema,/financeReviewStatus IN \('clear','review_required','resolved'\)/);
});
test('project review is audit logged without silently closing FFPRO project',()=>{
 assert.match(approval,/Finance review required: approved adjustment reduced deposit below policy after FFPRO activation/);
 assert.doesNotMatch(approval,/UPDATE tiquet_planning_outbox SET status='permanent'/);
});

test('payment adjustment and finance-review transaction callbacks are executed',()=>{
 const proposal=service.slice(service.indexOf('export async function proposePaymentAdjustment'),service.indexOf('export async function approvePaymentAdjustment'));
 const approval=service.slice(service.indexOf('export async function approvePaymentAdjustment'),service.indexOf('export async function resolveTiquetFinanceReview'));
 const resolution=service.slice(service.indexOf('export async function resolveTiquetFinanceReview'));
 for(const operation of [proposal,approval,resolution])assert.match(operation,/\\}\\)\\(\\);\\s*\\}\\s*$/);
});

test('finance review resolution is linked-owner only, requires evidence and restores qualifying deposit first',()=>{
 const resolution=service.slice(service.indexOf('export async function resolveTiquetFinanceReview'));
 assert.match(resolution,/assertLinkedFinanceOwner/);
 assert.match(resolution,/evidenceReference/);
 assert.match(resolution,/DEPOSIT_SHORTFALL/);
 assert.match(resolution,/queueTiquetFinanceReviewEvent/);
 assert.match(resolution,/status:'resolved'/);
});
