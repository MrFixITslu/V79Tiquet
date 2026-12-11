import test from 'node:test';
import assert from 'node:assert/strict';
import {dashboardDisplayAmount} from '../src/dashboardCurrency.js';
import {readFileSync} from 'node:fs';
test('display conversion uses XCD default reference, preserves source and rejects unverified currency',()=>{
 assert.equal(dashboardDisplayAmount(270,'XCD','USD'),100);
 assert.equal(dashboardDisplayAmount(100,'USD','XCD'),270);
 assert.equal(dashboardDisplayAmount(270,'XCD','XCD'),270);
 assert.equal(dashboardDisplayAmount(-270,'XCD','USD'),-100);
 for(const value of [null,undefined,NaN,Infinity])assert.equal(dashboardDisplayAmount(value,'XCD','USD'),null);
 assert.equal(dashboardDisplayAmount(270,null,'USD'),null);
 assert.equal(dashboardDisplayAmount(270,'EUR','USD'),null);
 const ui=readFileSync(new URL('../src/components/Dashboard.tsx',import.meta.url),'utf8');
 assert.match(ui,/useState<"XCD"\|"USD">\("XCD"\)/);
 assert.match(ui,/onClick=\{\(\)=>setDisplayCurrency\(c\)\}/);
 assert.doesNotMatch(ui,/api\.(post|put|patch|delete)\(/);
});
