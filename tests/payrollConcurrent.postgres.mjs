// Disposable real-schema PostgreSQL regression for the exact employee PUT handler.
// Auth middleware is not exercised: accounts below are synthetic verified contexts.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {sanitizeObject,badRequest} from '../server/security.js';
import {validEmployeeHourlyRatePatch} from '../server/employeeRateValidation.mjs';
const url=new URL(process.env.DATABASE_URL||'invalid:');
assert.equal(process.env.V79_QA_DISPOSABLE,'yes');
assert.equal(url.hostname,'127.0.0.1');
assert.equal(url.pathname,'/payrollqa');
assert.equal(url.username,'payrollqa');
assert.equal(process.env.NODE_ENV,'test');
const {default:db}=await import('../server/db.js');
const source=readFileSync(new URL('../server/index.js',import.meta.url),'utf8');
const prefix='app.put("/api/employees/:id", authenticateToken, requireAnyPagePermission("payroll"), ';
const start=source.indexOf(prefix);
assert.ok(start>=0);
const end=source.indexOf('\n});',start);
assert.ok(end>start);
const exactHandler=source.slice(start+prefix.length,end+2);
let readCount=0;
let releaseReads;
const readsTogether=new Promise(resolve=>{releaseReads=resolve;});
const wrappedDb={
 prepare(sql){
  const statement=db.prepare(sql);
  return {...statement,async get(...args){
   const result=await statement.get(...args);
   if(sql==='SELECT * FROM employees WHERE id = ? AND account_id = ?'&&args[0]==='synthetic-staff-a'&&args[1]==='synthetic-account-a'&&readCount<2){
    readCount++;if(readCount===2)releaseReads();await readsTogether;
   }
   return result;
  }};
 },
 query:(...args)=>db.query(...args)
};
const handler=runInNewContext('('+exactHandler+')',{db:wrappedDb,sanitizeObject,badRequest,validEmployeeHourlyRatePatch,isProduction:true});
const account='synthetic-account-a',other='synthetic-account-b',id='synthetic-staff-a';
async function call(accountId,employeeId,body){
 let code=200,payload;
 const res={status(n){code=n;return this},json(v){payload=v;return this}};
 await handler({params:{id:employeeId},body,accountId},res);
 return {code,payload};
}
try{
 assert.equal((await db.query('SELECT current_database() AS name')).rows[0].name,'payrollqa');
 await db.query('INSERT INTO accounts(id,name,createdAt) VALUES(?,?,?),(?,?,?)',[account,'Synthetic A','2026-12-09',other,'Synthetic B','2026-12-09']);
 await db.query('INSERT INTO employees(id,name,role,hourlyRate,hoursWorked,workerType,paymentMethod,status,account_id,timeCards) VALUES(?,?,?,?,?,?,?,?,?,?)',[id,'Synthetic Employee','QA',70,5,'hourly','bank_transfer','active',account,'[]']);
 const [rate,hours]=await Promise.all([call(account,id,{hourlyRate:90}),call(account,id,{hoursWorked:12,timeCards:[{id:'synthetic-card'}]})]);
 assert.equal(rate.code,200);assert.equal(hours.code,200);
 const row=await db.prepare('SELECT * FROM employees WHERE id = ? AND account_id = ?').get(id,account);
 console.log('CONCURRENT_RESULT',JSON.stringify({hourlyRate:row.hourlyRate,hoursWorked:row.hoursWorked,timeCards:row.timeCards,initialReads:readCount}));
 assert.equal((await call(other,id,{hourlyRate:999})).code,404);
 assert.equal((await call(account,id,{hourlyRate:70.001})).code,400);
 assert.equal((await call(account,'missing-staff',{hourlyRate:90})).code,404);
 assert.deepEqual(JSON.parse(row.timeCards),[{id:'synthetic-card'}]);
 assert.equal(row.hourlyRate,90,'Concurrent disjoint rate patch must survive');
 assert.equal(row.hoursWorked,12,'Concurrent disjoint hours patch must survive');
 const noChange=await call(account,id,{hourlyRate:null});
 assert.equal(noChange.code,200);assert.equal(noChange.payload.hourlyRate,90);assert.equal(noChange.payload.hoursWorked,12);
 console.log('PAYROLL_CONCURRENT_PARTIAL_PATCH_PASS: disjoint updates preserved; cross-tenant/missing denied; invalid rate rejected; omitted/null retained; timeCards retained.');
}finally{if(db.pool)await db.pool.end();}
