import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {financialEventReview,EVENT_CURRENCY_REVIEW_REQUIRED} from '../server/platformEventCurrency.js';
test('explicit XCD and USD financial currency is preserved',()=>{
 for(const type of ['payment.recorded','job.paid'])for(const currency of ['XCD','USD'])
 assert.equal(financialEventReview(type,{currency}),null);
});
test('unknown financial currency is retained for manual review, never relabelled',()=>{
 for(const type of ['payment.recorded','job.paid'])for(const currency of [undefined,null,'','usd','EUR',['USD'],{},123])
 assert.equal(financialEventReview(type,{currency}),EVENT_CURRENCY_REVIEW_REQUIRED);
 assert.equal(financialEventReview('job.created',{}),null);
});
test('manual payment event uses transaction currency, with no USD fallback',()=>{
 const source=fs.readFileSync(new URL('../server/index.js',import.meta.url),'utf8');
 assert.doesNotMatch(source,/currency: settings\?\.currency \|\| "USD"/);
 assert.match(source,/currency:settings.currency,duplicate:false/);
 assert.match(source,/currency: result.currency,/);
 const worker=fs.readFileSync(new URL('../server/platformEvents.js',import.meta.url),'utf8');
 assert.match(worker,/review \? 'failed' : 'pending'/);
 assert.match(worker,/created_at, last_error/);
});
