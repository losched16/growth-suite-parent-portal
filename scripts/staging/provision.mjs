#!/usr/bin/env node
// HOSTED-STAGING bootstrap, run as part of the staging project's build (buildCommand). No-op unless STAGING_PROVISION is set.
// Applies schema + migrations + synthetic seed to the ISOLATED staging database ONCE (marker table), hardens RLS, and runs the pooler probe.
// Guards: GS_ENVIRONMENT=staging, STAGING_PROVISION=ack-isolated-staging, DB host in STAGING_DB_HOST_ALLOWLIST, DB user/host carries STAGING_EXPECTED_PROJECT_REF,
// database must be empty or contain only our synthetic schools. Never prints credentials.
import fs from 'node:fs'; import path from 'node:path'; import { spawnSync } from 'node:child_process'; import pg from 'pg';
if (process.env.STAGING_PROVISION !== 'ack-isolated-staging') { console.log('[provision] STAGING_PROVISION not set: skipping'); process.exit(0); }
const R = path.resolve(import.meta.dirname, '../..');
const fail = (m) => { console.error('[provision] REFUSING:', m); process.exit(1); };
if (process.env.GS_ENVIRONMENT !== 'staging') fail('GS_ENVIRONMENT must be staging');
if (process.env.VERCEL_ENV === 'production') fail('VERCEL_ENV=production');
const ref = process.env.STAGING_EXPECTED_PROJECT_REF ?? ''; const raw = process.env.DATABASE_URL ?? '';
if (!ref || !raw) fail('STAGING_EXPECTED_PROJECT_REF and DATABASE_URL required');
const u = new URL(raw); const allow = (process.env.STAGING_DB_HOST_ALLOWLIST ?? '').split(',').map((x) => x.trim()).filter(Boolean);
if (!allow.includes(u.hostname)) fail('DB host not in STAGING_DB_HOST_ALLOWLIST');
if (!(u.hostname.includes(ref) || decodeURIComponent(u.username).endsWith('.' + ref))) fail('connection does not carry the expected staging project ref');
const forbiddenRef = ['qrvmigltjtbpgwwlqfwk', 'yontbegixkdyjypkdntk']; if (forbiddenRef.some((f) => raw.includes(f))) fail('connection points at an existing Growth Suite project');
// provisioning uses the session-mode pooler (5432); the app itself uses the transaction pooler (6543)
const sess = new URL(raw); if (u.hostname.includes('pooler.supabase.com')) sess.port = '5432';
const txn = new URL(raw); if (u.hostname.includes('pooler.supabase.com')) txn.port = '6543';
const SSL = /^(127\.|localhost)/.test(u.hostname) ? false : { rejectUnauthorized: false };
const c = new pg.Client({ connectionString: sess.toString().replace(/[?&]sslmode=[^&]*/, ''), ssl: SSL });
try { await c.connect(); } catch (e) {
  console.error('[provision] connect failed:', e.message);
  // diagnostics (no real credentials): which pooler host knows this project ref? tenant-not-found vs auth-failed distinguishes them
  const regions = ['us-west-1', 'us-west-2', 'us-east-1', 'us-east-2', 'ca-central-1', 'eu-west-1', 'eu-west-2', 'eu-west-3', 'eu-central-1', 'eu-central-2', 'eu-north-1', 'ap-south-1', 'ap-southeast-1', 'ap-northeast-1', 'ap-northeast-2', 'ap-southeast-2', 'sa-east-1'];
  const probe = async (h, user, pw, port) => { const t = new pg.Client({ host: h, port, user, password: pw, database: 'postgres', ssl: { rejectUnauthorized: false }, connectionTimeoutMillis: 8000 }); t.on('error', () => {}); try { await t.connect(); await t.end(); return 'CONNECTED'; } catch (er) { return String(er.message).slice(0, 80); } };
  const out = await Promise.all(regions.flatMap((r) => [0, 1].map(async (n) => { const h = `aws-${n}-${r}.pooler.supabase.com`; return `${h} -> ${await probe(h, 'postgres.' + ref, 'diagnostic-wrong-password', 5432)}`; })));
  for (const l of out) if (!/tenant\/user .* not found|ENOTFOUND \(dns\)|getaddrinfo/i.test(l)) console.error('[probe]', l);
  console.error('[probe] hosts that said tenant-not-found:', out.filter((l) => /tenant\/user/.test(l)).length, 'of', out.length);
  for (const n of [0, 1]) console.error(`[control] aws-${n}-us-east-1 with unrelated ref urifknwzvoypslpycgvk ->`, await probe(`aws-${n}-us-east-1.pooler.supabase.com`, 'postgres.urifknwzvoypslpycgvk', 'diagnostic-wrong-password', 5432));
  for (const n of [0, 1]) console.error(`[control] aws-${n}-us-east-1 port 6543 own ref ->`, await probe(`aws-${n}-us-east-1.pooler.supabase.com`, 'postgres.' + ref, 'diagnostic-wrong-password', 6543));
  const dns = await import('node:dns/promises');
  for (const h of [`${ref}.pooler.supabase.com`, `db.${ref}.supabase.co`, `${ref}.supabase.co`, `${ref}.db.supabase.co`, `pooler.${ref}.supabase.co`]) {
    let a = []; try { a = [...(await dns.resolve4(h).catch(() => [])), ...(await dns.resolve6(h).catch(() => []))]; } catch { /* none */ }
    console.error('[dns]', h, a.length ? a.slice(0, 2).join(',') : 'no records');
    if (a.some((x) => !x.includes(':'))) for (const port of [5432, 6543]) console.error('[probe-v4]', h, port, await probe(h, 'postgres.' + ref, 'diagnostic-wrong-password', port));
  }
  console.error('[probe] direct db host ->', await probe(`db.${ref}.supabase.co`, decodeURIComponent(u.username).split('.')[0], decodeURIComponent(u.password), 5432));
  process.exit(1);
}
const id = (await c.query(`select current_user u, current_database() d, (select count(*)::int from information_schema.tables where table_schema='public') t`)).rows[0];
console.log(`[provision] connected as ${id.u} db=${id.d} public_tables=${id.t} host=${u.hostname}`);
const marker = (await c.query(`select to_regclass('public._gs_staging_provisioned') r`)).rows[0].r;
const sql = (f) => fs.readFileSync(f, 'utf8');
if (!marker) {
  if (id.t > 0) { const sc = (await c.query(`select to_regclass('public.schools') r`)).rows[0].r; if (!sc) fail('database has unknown tables'); const foreign = (await c.query(`select count(*)::int n from schools where slug not in ('maple','harbor')`)).rows[0].n; if (foreign) fail('database holds non-synthetic schools'); }
  if ((await c.query(`select to_regclass('public.schools') r`)).rows[0].r === null) {
    // staging/schema.sql = pg_dump --schema-only of a database built from the real migrations (tested end-to-end locally); the raw migration files contain production seed rows that fail on an empty DB
    try { await c.query(sql(path.join(R, 'staging/schema.sql'))); await c.query(`set search_path = public, extensions`); } catch (e) { fail(`schema.sql failed: ${e.message}`); }
    console.log('[provision] applied staging/schema.sql (migrations 001..117 + votel_001 equivalent)');
  }
  await c.end();
  process.env.DATABASE_URL = sess.toString(); process.env.STAGING_PROVISION = 'ack-isolated-staging';
  await import('../votel/e2e/seed.mjs');   // seeds synthetic data + applies votel_002 + sync_mode=off + require_staff_login=true
  const c2 = new pg.Client({ connectionString: sess.toString().replace(/[?&]sslmode=[^&]*/, ''), ssl: SSL }); await c2.connect();
  await c2.query(`create table if not exists _gs_staging_provisioned (at timestamptz default now(), note text)`);
  await c2.query(`insert into _gs_staging_provisioned (note) values ('schema+seed')`);
  // RLS hardening: deny-all for Data API roles (apps connect as the table owner)
  await c2.query(`do $$ declare t record; begin for t in select tablename from pg_tables where schemaname='public' loop execute format('alter table public.%I enable row level security', t.tablename); end loop;
    if exists (select 1 from pg_roles where rolname='anon') then revoke all on all tables in schema public from anon; end if;
    if exists (select 1 from pg_roles where rolname='authenticated') then revoke all on all tables in schema public from authenticated; end if; end $$`);
  console.log('[provision] seed complete; RLS enabled on all public tables'); await c2.end();
} else { console.log('[provision] already provisioned (marker present): schema/seed untouched'); await c.end(); }
// pooler probe: transaction pooler (6543) on the same host. Non-fatal when the port is unreachable (reported); a failing probe CASE is fatal.
if (process.env.POOLER_PROBE !== 'off') {
  const r = spawnSync(process.execPath, [path.join(R, 'scripts/votel/pooler-check.mjs')], { env: { ...process.env, POOLER_PROBE_URL: txn.toString(), POOLER_PROBE_ACK: 'staging-only' }, encoding: 'utf8' });
  console.log(`[provision] transaction-pooler probe (port ${txn.port}) exit=${r.status}:\n` + (r.stdout ?? '') + (r.stderr ?? '').slice(0, 1500));
  if (r.status === 1) { console.error('[provision] pooler probe FAILED cases'); process.exit(1); }
}
