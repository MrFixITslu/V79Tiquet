import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {validEmployeeHourlyRate,validEmployeeHourlyRatePatch} from "../server/employeeRateValidation.mjs";
test("accepts exact positive compensation rates",()=>{
 for(const v of [70,250,0.01,70.25,99999999.99])assert.equal(validEmployeeHourlyRate(v),true,String(v));
});
test("rejects malformed, negative and fractional-cent rates",()=>{
 for(const v of [null,undefined,"70",NaN,Infinity,-70,0,70.001,100000000,{},[]])assert.equal(validEmployeeHourlyRate(v),false,String(v));
});

test("optional full-row payroll updates preserve absent hourly rates",()=>{
 for(const value of [null,undefined,70])assert.equal(validEmployeeHourlyRatePatch(value),true);
 for(const value of ["70",0,-1,Infinity,70.001])assert.equal(validEmployeeHourlyRatePatch(value),false);
});

// Source contract: both mutation handlers must validate before their first DB write.
// This is not an authenticated API or PostgreSQL acceptance test.
test("employee create and update both validate a supplied hourly rate before database writes",()=>{
 const source=readFileSync(new URL("../server/index.js",import.meta.url),"utf8");
 for(const [method,path] of [["post","/api/employees"],["put","/api/employees/:id"]]){
  const start=source.indexOf('app.'+method+'("'+path+'"');
  assert.ok(start>=0);
  const end=source.indexOf("\n});",start);
  assert.ok(end>start);
  const handler=source.slice(start,end);
  assert.ok(handler.includes('authenticateToken, requireAnyPagePermission("payroll")'));
  const guard=handler.indexOf("!validEmployeeHourlyRatePatch(hourlyRate)");
  const database=handler.indexOf("await db.prepare");
  assert.ok(guard>=0&&database>guard);
 }
});
