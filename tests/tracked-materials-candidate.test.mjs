import test from 'node:test';
import assert from 'node:assert/strict';
import {validateTrackedAllocations,reconcileResolvedMaterials} from '../server/jobMaterials.js';
test('tracked allocation is canonical and rejects duplicate serials and lots',()=>{
 const a={serialIds:['qa-s2','qa-s1'],lots:[{lotId:'qa-l2',quantity:'1'},{lotId:'qa-l1',quantity:'0.5'}]};
 assert.deepEqual(validateTrackedAllocations(a),{serialIds:['qa-s1','qa-s2'],lots:[{lotId:'qa-l1',quantity:'0.5'},{lotId:'qa-l2',quantity:'1'}]});
 assert.throws(()=>validateTrackedAllocations({...a,serialIds:['qa-s1','qa-s1']}));
 assert.throws(()=>validateTrackedAllocations({...a,lots:[a.lots[0],a.lots[0]]}));
 assert.throws(()=>validateTrackedAllocations({...a,lots:[{lotId:'qa-l1',quantity:'-1'}]}));
});

test('all reserved material quantities reconcile exactly; consume requires signed finance receipt',()=>{
 const line={locationId:'loc',productVariantId:'product',quantity:'2.5'};
 const op=(id,command,receipt,finance_status='recorded')=>({operation_id:id,command:{operationId:id,...command},status:'sent',receipt:{currency:'XCD',...receipt},finance_status});
 const reserve=op('reserve-1',{action:'reserve',...line},{action:'reserve',reservationId:'res-1',quantity:'2.5',remaining:'2.5'});
 const consume=op('consume-1',{action:'consume',reservationId:'res-1',quantity:'1.25'},{action:'consume',reservationId:'res-1',quantity:'1.25',remaining:'1.25',costMinor:100,materialEventRaw:'synthetic signed receipt',materialSignature:'a'.repeat(64)});
 const release=op('release-1',{action:'release',reservationId:'res-1',quantity:'1.25'},{action:'release',reservationId:'res-1',quantity:'1.25',remaining:'0'});
 const state={plan:{lines:[line]},operations:[release,consume,reserve]};
 assert.equal(reconcileResolvedMaterials(state),true);
 assert.throws(()=>reconcileResolvedMaterials({...state,operations:[reserve,consume]}));
 assert.throws(()=>reconcileResolvedMaterials({...state,operations:[reserve,{...consume,finance_status:'pending'},release]}));
 assert.throws(()=>reconcileResolvedMaterials({...state,operations:[reserve,consume,{...release,receipt:{...release.receipt,remaining:'0.01'}}]}));
 assert.throws(()=>reconcileResolvedMaterials({...state,plan:{lines:[line,{...line,productVariantId:'missing'}]}}));
 assert.equal(reconcileResolvedMaterials({plan:{lines:[]},operations:[]}),true);
});
