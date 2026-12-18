import test from 'node:test';
import assert from 'node:assert/strict';
import {approvePaymentAdjustment} from '../server/paymentReconciliation.js';

test('finance adjustment proposer cannot approve own request', async () => {
  let writes = 0;
  const tx = {
    prepare(sql) {
      return {get: async () => ({id:'job1',account_id:'account1'}),run: async () => {writes++;}};
    },
    query: async (sql) => {
      if (sql.includes('FROM users u JOIN accounts a')) return {rows:[{role:'Admin',hub_user_id:'hub1',oauth_provider:'v79-hub',status:'active',hub_organization_id:'org1'}]};
      if (sql.includes('finance.adjustment.approve')) return {rows:[{id:'owner1'}]};
      if (sql.includes('FROM payment_adjustments WHERE id=')) return {rows:[{id:'adjustment1',proposed_by:'owner1',fingerprint:'fp1',state:'pending'}]};
      throw Error('Unexpected SQL: '+sql);
    }
  };
  const db = {transaction: fn => () => fn(tx)};
  await assert.rejects(
    approvePaymentAdjustment(db,{accountId:'account1',jobId:'job1',actor:'owner1',adjustmentId:'adjustment1',expectedFingerprint:'fp1'}),
    {code:'SELF_APPROVAL_FORBIDDEN',statusCode:403}
  );
  assert.equal(writes,0);
});
