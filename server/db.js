/**
 * server/db.js — PostgreSQL Database Layer for V79Tiquet
 *
 * Fully replaces SQLite (better-sqlite3) with PostgreSQL 16 (pg).
 * Features:
 * - Connection pooling via pg.Pool
 * - Environment configuration (DATABASE_URL or discrete credentials)
 * - Safe parameterised queries ($1, $2, ...)
 * - Automatic schema migration and verification
 * - Seamless camelCase mapping for existing data models
 * - Clean async API: db.prepare(sql).get/all/run, db.query, db.exec, db.transaction
 */

import fs from 'fs';
import path from 'path';
import pg from 'pg';
import bcrypt from 'bcryptjs';
import { v4 as uuidv4 } from 'uuid';
import { runMigration } from '../scripts/migrate-sqlite-to-pg.js';

const { Pool } = pg;

// Parse PostgreSQL BIGINT (type 20) as JavaScript numbers
pg.types.setTypeParser(20, (val) => (val === null ? null : parseInt(val, 10)));

export const dbDir = path.resolve('data');
if (!fs.existsSync(dbDir)) fs.mkdirSync(dbDir, { recursive: true });

// Mapping of PostgreSQL lowercase column names back to original camelCase model names
const CAMEL_MAP = {
  createdat: 'createdAt',
  duedate: 'dueDate',
  clientemail: 'clientEmail',
  securetoken: 'secureToken',
  securetokenexpires: 'secureTokenExpires',
  securetokenrevokedat: 'secureTokenRevokedAt',
  clientid: 'clientId',
  depositpaid: 'depositPaid',
  timerstartedat: 'timerStartedAt',
  stageassignments: 'stageAssignments',
  timelogs: 'timeLogs',
  quoteapproved: 'quoteApproved',
  lineitems: 'lineItems',
  ffprosyncstatus: 'ffproSyncStatus',
  ffproeventid: 'ffproEventId',
  intakeeventid: 'intakeEventId',
  cancellationreason: 'cancellationReason',
  cancelledat: 'cancelledAt',
  cancelledby: 'cancelledBy',
  invoiceissuedat: 'invoiceIssuedAt',
  invoicesentat: 'invoiceSentAt',
  invoicesentto: 'invoiceSentTo',
  invoicesendingat: 'invoiceSendingAt',
  isread: 'isRead',
  uploadedat: 'uploadedAt',
  uploadedby: 'uploadedBy',
  jobid: 'jobId',
  logourl: 'logoUrl',
  paymentterms: 'paymentTerms',
  invoicecopyemail: 'invoiceCopyEmail',
  websiteackstatus: 'websiteAckStatus',
  websiteacksentat: 'websiteAckSentAt',
  websiteackattempts: 'websiteAckAttempts',
  websiteackretryat: 'websiteAckRetryAt',
  websiteackleaseat: 'websiteAckLeaseAt',
  websiteackerror: 'websiteAckError',
  contactoutcome: 'contactOutcome',
  contactnotes: 'contactNotes',
  contactat: 'contactAt',
  contactby: 'contactBy',
  crmsyncstatus: 'crmSyncStatus',
  crmsyncleaseat: 'crmSyncLeaseAt',
  crmleadid: 'crmLeadId',
  crmcustomerid: 'crmCustomerId',

  taxrate: 'taxRate',
  twofactorsecret: 'twoFactorSecret',
  twofactorenabled: 'twoFactorEnabled',
  hourlyrate: 'hourlyRate',
  hoursworked: 'hoursWorked',
  workertype: 'workerType',
  paymentmethod: 'paymentMethod',
  receivedat: 'receivedAt',
  recordedat: 'recordedAt',
  recordedby: 'recordedBy',
  voidedat: 'voidedAt',
  voidedby: 'voidedBy',
  ischeckedin: 'isCheckedIn',
  lastcheckin: 'lastCheckIn',
  timecards: 'timeCards',
  industryid: 'industryId',
  newsletteroptin: 'newsletterOptIn',
  newsletteroptintoken: 'newsletterOptInToken',
  newsletteroptedinat: 'newsletterOptedInAt',
  leadsource: 'leadSource',
  leadstatus: 'leadStatus',
  updatedat: 'updatedAt',
  contentsnapshot: 'contentSnapshot',
  recipientcount: 'recipientCount',
  sentat: 'sentAt',
  sentby: 'sentBy',
  htmlbody: 'htmlBody',
  employeeid: 'employeeId',
  employeename: 'employeeName',
  suspendedat: 'suspendedAt',
  trialendsat: 'trialEndsAt',
  stripecustomerid: 'stripeCustomerId',
  huborganizationid: 'hubOrganizationId',
  depositpolicy: 'depositPolicy',
  financereviewstatus: 'financeReviewStatus',
  financereviewrevision: 'financeReviewRevision',
  hubuserid: 'hubUserId'
};

function normalizeRow(row) {
  if (!row || typeof row !== 'object') return row;
  const out = {};
  for (const [k, v] of Object.entries(row)) {
    out[k] = v;
    const camel = CAMEL_MAP[k.toLowerCase()];
    if (camel && camel !== k) {
      out[camel] = v;
    }
  }
  return out;
}

function getPgConfig() {
  if (process.env.DATABASE_URL) {
    return {
      connectionString: process.env.DATABASE_URL,
      max: parseInt(process.env.DB_POOL_MAX || '20', 10),
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 5000
    };
  }
  return {
    host: process.env.DB_HOST || 'tiquet-postgres',
    port: parseInt(process.env.DB_PORT || '5432', 10),
    database: process.env.DB_NAME || 'tiquet',
    user: process.env.DB_USER || 'tiquet_app',
    password: process.env.DB_PASSWORD,
    ssl: process.env.DB_SSL === 'true' ? { rejectUnauthorized: false } : false,
    max: parseInt(process.env.DB_POOL_MAX || '20', 10),
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 5000
  };
}

let poolInstance = null;
let isReadyPromise = null;

async function createPool() {
  const config = getPgConfig();
  const pool = new Pool(config);

  const maxAttempts = process.env.NODE_ENV === 'production' ? 40 : 10;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const client = await pool.connect();
      client.release();
      console.log(`[DB] Connected to PostgreSQL at ${config.host || 'connection string'}`);
      return pool;
    } catch (err) {
      const isStartup = err.code === '57P03' || err.message?.includes('starting up') || err.message?.includes('accepting connections');
      const isConnectionRefused = err.code === 'ECONNREFUSED' || err.code === 'ETIMEDOUT';

      if ((isStartup || isConnectionRefused) && attempt < maxAttempts) {
        console.warn(`[DB] PostgreSQL is starting up or recovering (attempt ${attempt}/${maxAttempts}): ${err.message}. Waiting 3s...`);
        await new Promise(res => setTimeout(res, 3000));
        continue;
      }

      console.error(`[DB] Could not connect to PostgreSQL at ${config.host || 'DATABASE_URL'}: ${err.message}`);
      console.error('[DB] V79Tiquet now requires PostgreSQL in every environment. Use docker compose for local development or set DATABASE_URL.');
      throw err;
    }
  }
}

export function convertSql(sql, params) {
  let paramIndex = 1;
  let converted = sql.replace(/\?/g, () => `$${paramIndex++}`);

  // Escape reserved keyword "user" when used as a column in column lists (e.g. activity_logs)
  converted = converted.replace(/(?<=[(,]\s*)user(?=\s*[,)])/gi, '"user"');

  // Transform SQLite datetime('now', ...) to PostgreSQL INTERVAL
  converted = converted.replace(/datetime\('now',\s*'(-?\d+)\s*(days?|hours?|minutes?|seconds?)'\)/gi, (_, num, unit) => {
    const abs = Math.abs(parseInt(num, 10));
    const sign = parseInt(num, 10) < 0 ? '-' : '+';
    return `(NOW() ${sign} INTERVAL '${abs} ${unit}')`;
  });
  converted = converted.replace(/datetime\('now'\)/gi, 'NOW()');

  // Transform INSERT OR IGNORE INTO ... to ON CONFLICT DO NOTHING
  if (/INSERT\s+OR\s+IGNORE\s+INTO/i.test(converted)) {
    converted = converted.replace(/INSERT\s+OR\s+IGNORE\s+INTO/i, 'INSERT INTO');
    if (!/ON\s+CONFLICT/i.test(converted)) {
      converted += ' ON CONFLICT DO NOTHING';
    }
  }

  // Transform INSERT OR REPLACE INTO settings ...
  if (/INSERT\s+OR\s+REPLACE\s+INTO\s+settings/i.test(converted)) {
    converted = converted.replace(/INSERT\s+OR\s+REPLACE\s+INTO\s+settings/i, 'INSERT INTO settings');
    if (!/ON\s+CONFLICT/i.test(converted)) {
      converted += ` ON CONFLICT (id) DO UPDATE SET 
        name = EXCLUDED.name, 
        address = EXCLUDED.address, 
        email = EXCLUDED.email, 
        phone = EXCLUDED.phone, 
        logoUrl = EXCLUDED.logoUrl, 
        paymentTerms = EXCLUDED.paymentTerms, 
        currency = EXCLUDED.currency, 
        taxRate = EXCLUDED.taxRate, 
        website = EXCLUDED.website`;
    }
  }

  // Support @named parameters
  if (params.length === 1 && params[0] !== null && typeof params[0] === 'object' && !Array.isArray(params[0])) {
    const obj = params[0];
    const actualParams = [];
    converted = converted.replace(/@([a-zA-Z0-9_]+)/g, (_, varName) => {
      actualParams.push(obj[varName] !== undefined ? obj[varName] : null);
      return `$${actualParams.length}`;
    });
    return { sql: converted, params: actualParams };
  }

  return { sql: converted, params };
}

export async function initDb() {
  if (!poolInstance) {
    poolInstance = await createPool();
  }

  // 1. Run schema DDL
  const schemaPath = path.resolve('server/schema.sql');
  if (fs.existsSync(schemaPath)) {
    const schemaSql = fs.readFileSync(schemaPath, 'utf8');
    await poolInstance.query(schemaSql);
  }
  if (process.env.V79_PRIVATE_PRICING_SECRET) {
    const pricingSchema = fs.readFileSync(path.resolve('server/internal-labour-rates.sql'), 'utf8');
    await poolInstance.query(pricingSchema);
  }

  // 2. Check if SQLite data needs to be migrated — this MUST run before we
  // touch the `accounts` table ourselves (see step 3 below). This app's
  // real production account has apparently always used the literal id
  // 'default_account' (from before it had proper multi-tenancy), so if we
  // insert our own placeholder account row for that id first, the
  // migration's own `INSERT ... ON CONFLICT (id) DO NOTHING` for that same
  // id silently no-ops — the real account's name (and createdAt) would
  // never actually migrate, permanently stuck as "Default Account" with no
  // error anywhere to indicate it. Running migration first lets the real
  // row win; nothing here depends on an accounts row existing beforehand —
  // migration creates its own (`accounts` is the first table it migrates,
  // ahead of anything that references account_id).
  let sqliteCandidate = process.env.DATABASE_PATH
    || (fs.existsSync(path.resolve('data/data.db')) ? path.resolve('data/data.db') : path.resolve('data.db'));

  if (!fs.existsSync(sqliteCandidate) && fs.existsSync(`${sqliteCandidate}.migrated`)) {
    sqliteCandidate = `${sqliteCandidate}.migrated`;
  }

  if (sqliteCandidate && fs.existsSync(sqliteCandidate)) {
    const jobsCountRes = await poolInstance.query('SELECT count(*) as c FROM jobs');
    const jobsCount = parseInt(jobsCountRes.rows[0].c, 10);
    if (jobsCount === 0) {
      console.log(`[DB] Found SQLite database at ${sqliteCandidate} and empty PostgreSQL jobs table. Initiating migration...`);
      try {
        await runMigration({ pool: poolInstance, sqlitePath: sqliteCandidate, archiveSqlite: false });
        console.log('[DB] Migration completed successfully.');
      } catch (migErr) {
        console.error('[DB] Migration error:', migErr.message);
      }
    }
  }

  // 3. Ensure a default account exists. Purely a fallback for a genuinely
  // fresh install with nothing to migrate — `ON CONFLICT (id) DO NOTHING`
  // means this never overwrites a real row migration may have just created
  // for the same id (see step 2's comment).
  await poolInstance.query(
    'INSERT INTO accounts (id, name, createdAt) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING',
    ['default_account', 'Default Account', new Date().toISOString()]
  );

  // 4. Seed super admin from environment if configured
  const saEmail = process.env.SUPER_ADMIN_EMAIL;
  const saPassword = process.env.SUPER_ADMIN_PASSWORD;
  if (saEmail && saPassword) {
    try {
      const saRes = await poolInstance.query('SELECT id FROM super_admins WHERE email = $1', [saEmail]);
      if (saRes.rows.length === 0) {
        const saHash = bcrypt.hashSync(saPassword, 12);
        await poolInstance.query(
          'INSERT INTO super_admins (id, email, password_hash, createdAt) VALUES ($1, $2, $3, $4)',
          [uuidv4(), saEmail, saHash, new Date().toISOString()]
        );
        console.log(`[DB] Super admin seeded: ${saEmail}`);
      }
    } catch (e) {
      console.error('[DB] Super admin seed error:', e.message);
    }
  }

  // 5. Seed default email templates
  try {
    const accs = await poolInstance.query('SELECT id FROM accounts');
    for (const acc of accs.rows) {
      await seedDefaultTemplatesForAccount(acc.id);
    }
  } catch (e) {
    console.error('[DB] Template seed error:', e.message);
  }

  return poolInstance;
}

export function ensureDbReady() {
  if (!isReadyPromise) {
    isReadyPromise = initDb();
  }
  return isReadyPromise;
}

// Immediately initiate DB ready promise
ensureDbReady().catch(err => console.error('[DB] initDb failure:', err));

const DEFAULT_WELCOME_SUBJECT = 'Welcome to {{company_name}}!';
const DEFAULT_WELCOME_BODY = `Welcome, {{client_name}}!

Thank you for choosing {{company_name}}. We're glad to have you with us.

Learn more about us at {{site_url}}.`;

export async function seedDefaultTemplatesForAccount(accountId, existingPool = null) {
  try {
    const pool = existingPool || poolInstance || await ensureDbReady();
    const hasWelcome = await pool.query(
      "SELECT id FROM email_templates WHERE account_id = $1 AND type = 'welcome'",
      [accountId]
    );
    if (hasWelcome.rows.length === 0) {
      await pool.query(
        `INSERT INTO email_templates (id, type, subject, body, updatedAt, account_id)
         VALUES ($1, 'welcome', $2, $3, $4, $5)`,
        [uuidv4(), DEFAULT_WELCOME_SUBJECT, DEFAULT_WELCOME_BODY, new Date().toISOString(), accountId]
      );
    }

    const hasNewsletter = await pool.query(
      "SELECT id FROM email_templates WHERE account_id = $1 AND type = 'newsletter'",
      [accountId]
    );
    if (hasNewsletter.rows.length === 0) {
      await pool.query(
        `INSERT INTO email_templates (id, type, subject, body, updatedAt, account_id)
         VALUES ($1, 'newsletter', '', '', $2, $3)`,
        [uuidv4(), new Date().toISOString(), accountId]
      );
    }
  } catch (e) {
    console.error('[DB] Email template seed error:', e.message);
  }
}

// Database wrapper interface compatible with both prepared statements and async execution
const db = {
  prepare(sql) {
    return {
      async get(...params) {
        const pool = await ensureDbReady();
        const converted = convertSql(sql, params);
        const res = await pool.query(converted.sql, converted.params);
        return res.rows.length > 0 ? normalizeRow(res.rows[0]) : undefined;
      },
      async all(...params) {
        const pool = await ensureDbReady();
        const converted = convertSql(sql, params);
        const res = await pool.query(converted.sql, converted.params);
        return res.rows.map(normalizeRow);
      },
      async run(...params) {
        const pool = await ensureDbReady();
        const converted = convertSql(sql, params);
        const res = await pool.query(converted.sql, converted.params);
        return {
          changes: res.rowCount || 0,
          lastInsertRowid: null
        };
      }
    };
  },

  async query(sql, params = []) {
    const pool = await ensureDbReady();
    const converted = convertSql(sql, params);
    const res = await pool.query(converted.sql, converted.params);
    return {
      ...res,
      rows: res.rows.map(normalizeRow)
    };
  },

  async exec(sql) {
    const pool = await ensureDbReady();
    return await pool.query(sql);
  },

  // Runs `fn` inside a single BEGIN/COMMIT/ROLLBACK. `fn` is called with a
  // `tx` handle — a db-shaped object (prepare/query/exec) bound to THIS
  // transaction's dedicated client — which it must use for every query it
  // wants covered by the transaction.
  //
  // NOTE: previously this checked out a client and ran BEGIN/COMMIT/ROLLBACK
  // on it, but `fn` itself called the module-level `db.prepare(...)`, which
  // always goes through the shared `pool` (a different connection per call)
  // — so none of the callback's queries were ever actually part of the
  // transaction. A failure partway through left whatever had already run
  // committed, with nothing to roll back. That's fixed here by handing `fn`
  // a client-bound `tx` object instead of relying on module-level state.
  transaction(fn) {
    return async (...args) => {
      const pool = await ensureDbReady();
      const client = await pool.connect();
      const tx = {
        prepare(sql) {
          return {
            async get(...params) {
              const converted = convertSql(sql, params);
              const res = await client.query(converted.sql, converted.params);
              return res.rows.length > 0 ? normalizeRow(res.rows[0]) : undefined;
            },
            async all(...params) {
              const converted = convertSql(sql, params);
              const res = await client.query(converted.sql, converted.params);
              return res.rows.map(normalizeRow);
            },
            async run(...params) {
              const converted = convertSql(sql, params);
              const res = await client.query(converted.sql, converted.params);
              return {
                changes: res.rowCount || 0,
                lastInsertRowid: null
              };
            }
          };
        },
        async query(sql, params = []) {
          const converted = convertSql(sql, params);
          const res = await client.query(converted.sql, converted.params);
          return {
            ...res,
            rows: res.rows.map(normalizeRow)
          };
        },
        async exec(sql) {
          return await client.query(sql);
        }
      };
      try {
        await client.query('BEGIN');
        const result = await fn(tx, ...args);
        await client.query('COMMIT');
        return result;
      } catch (e) {
        await client.query('ROLLBACK');
        throw e;
      } finally {
        client.release();
      }
    };
  },

  get pool() {
    return poolInstance;
  }
};

export default db;
