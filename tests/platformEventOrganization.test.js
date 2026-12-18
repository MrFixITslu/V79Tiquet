import test from 'node:test';
import assert from 'node:assert/strict';
import {canonicalEventOrganization, verifiedEventOrganization} from '../server/platformEventOrganization.js';
test('exact creation-time pin and current organisation are required',()=>{
 assert.equal(verifiedEventOrganization('hub-org-a','hub-org-a'),'hub-org-a');
 for(const pair of [[null,'hub-org-a'],['hub-org-a',null],[undefined,'hub-org-a'],['hub-org-a','hub-org-b'],['','hub-org-a'],[' hub-org-a','hub-org-a'],['hub-org-a','hub-org-a '],[42,42]])assert.equal(verifiedEventOrganization(...pair),null);
});
test('invalid mapping values cannot create a canonical pin',()=>{
 for(const v of [null,undefined,'','    ','abc',42,'x'.repeat(181),{},' hub-org-a'])assert.equal(canonicalEventOrganization(v),null);
 assert.equal(canonicalEventOrganization('hub-org-a'),'hub-org-a');
});
