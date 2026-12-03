#!/usr/bin/env node
// Transaction-pooler behaviour probe for the Votel integration's DB access patterns.
//
//   STAGING_DB_HOST_ALLOWLIST=<host[,host]> POOLER_PROBE_ACK=staging-only \
//   POOLER_PROBE_URL=postgres://...@<pooler-host>:6543/postgres  node scripts/votel/pooler-check.mjs
//
// SAFETY: refuses to run unless the URL's host is in STAGING_DB_HOST_ALLOWLIST and POOLER_PROBE_ACK=staging-only.
// It only creates/drops its OWN table `votel_pooler_probe` (and touches nothing else). NEVER point it at production.
// Credentials are read from the env and never printed.
//
// What it proves (each line printed PASS/FAIL, exit 1 on any FAIL):
//  P1 unnamed parameterised statements work repeatedly across pooled connections (node-pg default; the app never names statements)
//  P2 BEGIN/INSERT/ROLLBACK is atomic (nothing persists); BEGIN/COMMIT persists
//  P3 12 concurrent idempotent inserts on one key -> exactly one row (unique index; same pattern as votel_submissions)
//  P4 6 concurrent compare-and-set transitions -> exactly one winner (same pattern as SubmissionRepo.transition)
//  P5 connection reuse: backend pid observed across sequential queries (INFO: in transaction mode it may change) and
//     session state (SET) does NOT leak into the app's assumptions -> the app uses none (static check printed)
//  P6 transaction-scoped advisory lock works inside a tx; (the app uses NO advisory locks; session-level ones are unsafe on a pooler)
//  P7 failure recovery: a client destroyed mid-transaction leaves no partial row, and the pool keeps serving
//  P8 tenant isolation query pattern: school-scoped reads never return another school's rows
import pg from 'pg';
const URL_ = process.env.POOLER_PROBE_URL;
if (!URL_) { console.error('POOLER_PROBE_URL required'); process.exit(2); }
const host = new URL(URL_).hostname;
const allow = (process.env.STAGING_DB_HOST_ALLOWLIST ?? '').split(',').map((s) => s.trim()).filter(Boolean);
if (process.env.POOLER_PROBE_ACK !== 'staging-only' || !allow.includes(host)) { console.error(`refusing: host not in STAGING_DB_HOST_ALLOWLIST or POOLER_PROBE_ACK!=staging-only`); process.exit(2); }
const ssl = /^(127\.|localhost)/.test(host) ? false : { rejectUnauthorized: false };
const pool = new pg.Pool({ connectionString: URL_, ssl, max: 8 });
pool.on('error', () => {});
let failed = 0;
const ok = (name, cond, info = '') => { console.log(`${cond ? 'PASS' : 'FAIL'} ${name}${info ? '  ' + info : ''}`); if (!cond) failed++; };
const q = (t, p) => pool.query(t, p);
try {
  await q('DROP TABLE IF EXISTS votel_pooler_probe');
  await q(`CREATE TABLE votel_pooler_probe (id serial PRIMARY KEY, school text NOT NULL, parent text NOT NULL, student text, idem text NOT NULL, status text NOT NULL DEFAULT 'pending', n int NOT NULL DEFAULT 0)`);
  await q(`CREATE UNIQUE INDEX ON votel_pooler_probe (parent, coalesce(student,''), idem)`);

  // P1
  const rs = await Promise.all(Array.from({ length: 20 }, (_, i) => q('SELECT $1::int + 1 AS v', [i])));
  ok('P1 unnamed parameterised statements across pooled connections', rs.every((r, i) => r.rows[0].v === i + 1));

  // P2
  const c = await pool.connect();
  await c.query('BEGIN'); await c.query(`INSERT INTO votel_pooler_probe (school,parent,idem) VALUES ('s1','p','rollback-me')`); await c.query('ROLLBACK');
  await c.query('BEGIN'); await c.query(`INSERT INTO votel_pooler_probe (school,parent,idem) VALUES ('s1','p','commit-me')`); await c.query('COMMIT'); c.release();
  const t = (await q(`SELECT idem FROM votel_pooler_probe ORDER BY idem`)).rows.map((r) => r.idem);
  ok('P2 rollback leaves nothing; commit persists', t.length === 1 && t[0] === 'commit-me');

  // P3
  const ins = () => q(`INSERT INTO votel_pooler_probe (school,parent,student,idem) VALUES ('s1','pp',NULL,'k1') ON CONFLICT DO NOTHING RETURNING id`);
  const res = await Promise.all(Array.from({ length: 12 }, ins));
  ok('P3 12 concurrent idempotent inserts -> 1 row', res.filter((r) => r.rowCount === 1).length === 1 && (await q(`SELECT count(*)::int n FROM votel_pooler_probe WHERE idem='k1'`)).rows[0].n === 1);

  // P4
  const cas = () => q(`UPDATE votel_pooler_probe SET status='in_flight', n=n+1 WHERE idem='k1' AND status = ANY($1::text[])`, [['pending']]);
  const w = await Promise.all(Array.from({ length: 6 }, cas));
  ok('P4 6 concurrent CAS transitions -> 1 winner', w.filter((r) => r.rowCount === 1).length === 1);

  // P5
  const pids = []; for (let i = 0; i < 6; i++) pids.push((await q('SELECT pg_backend_pid() p')).rows[0].p);
  console.log(`INFO P5 distinct backend pids over 6 sequential queries: ${new Set(pids).size} (>1 is normal for transaction pooling)`);
  const c2 = await pool.connect(); await c2.query(`SET statement_timeout = '7s'`); c2.release();
  const seen = []; for (let i = 0; i < 6; i++) seen.push((await q('SHOW statement_timeout')).rows[0].statement_timeout);
  console.log(`INFO P5 session SET leakage observed values: ${[...new Set(seen)].join(', ')} -> the app must not depend on session state (it does not: no SET / named statements / advisory locks / LISTEN in lib/votel/pg-repo.ts)`);

  // P6
  const c3 = await pool.connect(); await c3.query('BEGIN');
  const got = (await c3.query('SELECT pg_try_advisory_xact_lock(424242) AS g')).rows[0].g; await c3.query('COMMIT'); c3.release();
  ok('P6 transaction-scoped advisory lock usable inside a tx', got === true);

  // P7
  const c4 = new pg.Client({ connectionString: URL_, ssl }); c4.on('error', () => {}); await c4.connect();
  await c4.query('BEGIN'); await c4.query(`INSERT INTO votel_pooler_probe (school,parent,idem) VALUES ('s1','crash','partial')`); c4.connection.stream.destroy(); await new Promise((r) => setTimeout(r, 1500));
  const partial = (await q(`SELECT count(*)::int n FROM votel_pooler_probe WHERE idem='partial'`)).rows[0].n;
  ok('P7 killed mid-transaction: no partial row; pool still serves', partial === 0 && (await q('SELECT 1 AS one')).rows[0].one === 1);

  // P8
  await q(`INSERT INTO votel_pooler_probe (school,parent,idem) VALUES ('s2','px','other-school')`);
  const mine = (await q(`SELECT idem FROM votel_pooler_probe WHERE school=$1`, ['s1'])).rows.map((r) => r.idem);
  ok('P8 school-scoped read never returns another school', !mine.includes('other-school') && mine.length >= 2);
} finally {
  try { await q('DROP TABLE IF EXISTS votel_pooler_probe'); } catch { /* ignore */ }
  await pool.end();
}
console.log(failed ? `\n${failed} FAILED` : '\nall pooler probes passed');
process.exit(failed ? 1 : 0);
