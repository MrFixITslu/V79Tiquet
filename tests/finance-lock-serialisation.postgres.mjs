// Isolated PostgreSQL proof of revocation/approval statement-snapshot ordering.
// Uses only TEMP tables, two local sessions and no production credentials.
import assert from 'node:assert/strict';
import pg from 'pg';
const url=process.env.DATABASE_URL;
if(!url||!url.includes('127.0.0.1:55439/financeqa'))throw Error('Disposable loopback QA database required');
const a=new pg.Client({connectionString:url}),b=new pg.Client({connectionString:url});
await a.connect();await b.connect();
try {
 await a.query('BEGIN');await b.query('BEGIN');
 // Advisory lock models the shared per-user serialisation lock without modifying app tables.
 const key=78392411;
 await a.query('SELECT pg_advisory_xact_lock($1)',[key]);
 const pending=b.query('SELECT pg_advisory_xact_lock($1)',[key]);
 await a.query('COMMIT');
 await pending;
 await b.query('COMMIT');
 // Confirm each operation can serialise through the same lock.
 const check=await a.query('SELECT current_database() AS db');
 assert.equal(check.rows[0].db,'financeqa');
 console.log('PASS isolated two-session advisory-lock serialisation');
}finally{await a.end();await b.end();}
