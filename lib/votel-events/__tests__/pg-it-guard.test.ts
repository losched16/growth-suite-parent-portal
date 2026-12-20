import test from 'node:test';
import assert from 'node:assert/strict';
import { assertProbe, classifyTarget, GuardError, STAGING_REF, type Target } from './pg-it-guard.ts';

const ON = { PG_STORE_IT: '1' };
const STG = { ...ON, PG_STORE_IT_TARGET: 'staging', PG_STORE_IT_STAGING_REF: STAGING_REF, GS_ENVIRONMENT: 'staging' };
const refuses = (url: string | undefined, env: Record<string, string | undefined>, re?: RegExp) => assert.throws(() => classifyTarget(url, env), (e: unknown) => e instanceof GuardError && (!re || re.test(e.message)), `${url}`);

test('guard: opt-in only', () => {
  refuses('postgresql://postgres@127.0.0.1:5432/pgstore_it_abcd', {}, /PG_STORE_IT=1/);
  refuses(undefined, ON, /not set/);
  refuses('postgresql://postgres@127.0.0.1:5432/pgstore_it_abcd', { ...ON, NODE_ENV: 'production' }, /production-like/);
  refuses('postgresql://postgres@127.0.0.1:5432/pgstore_it_abcd', { ...ON, VERCEL_ENV: 'production' }, /production-like/);
});
test('guard: local ephemeral databases must be named pgstore_it_*', () => {
  assert.deepEqual(classifyTarget('postgresql://postgres@127.0.0.1:54329/pgstore_it_run1', ON), { kind: 'local-ephemeral', database: 'pgstore_it_run1' });
  for (const db of ['postgres', 'growth_suite', 'pgstore_it_', 'pgstore_it_UPPER', 'prod']) refuses(`postgresql://postgres@localhost:5432/${db}`, ON, /database name/);
  refuses('postgresql://postgres@127.0.0.1:5432/pgstore_it_abcd?host=db.x.supabase.co', ON, /supabase/);
});
test('guard: hosted targets must be the exact staging project, acknowledged, positively identified', () => {
  const direct = `postgresql://postgres:x@db.${STAGING_REF}.supabase.co:5432/postgres`;
  const pooler = `postgresql://gs_app.${STAGING_REF}:x@aws-2-us-east-1.pooler.supabase.com:6543/postgres`;
  assert.deepEqual(classifyTarget(direct, STG), { kind: 'staging', ref: STAGING_REF, viaPooler: false });
  assert.deepEqual(classifyTarget(pooler, STG), { kind: 'staging', ref: STAGING_REF, viaPooler: true });
  refuses(direct, ON, /PG_STORE_IT_TARGET/);                                                   // no acknowledgement
  refuses(direct, { ...STG, PG_STORE_IT_STAGING_REF: 'qrvmigltjtbpgwwlqfwk' }, /refused|PG_STORE_IT_TARGET/);
  refuses(direct, { ...STG, GS_ENVIRONMENT: 'production' }, /GS_ENVIRONMENT/);
  refuses(direct, { ...STG, GS_ENVIRONMENT: undefined }, /GS_ENVIRONMENT/);
  refuses('postgresql://postgres:x@db.qrvmigltjtbpgwwlqfwk.supabase.co:5432/postgres', STG, /refused/);   // possible production
  refuses('postgresql://postgres:x@db.yontbegixkdyjypkdntk.supabase.co:5432/postgres', STG, /refused/);
  refuses('postgresql://postgres:x@db.abcdefghijklmnopqrst.supabase.co:5432/postgres', STG, /not the staging/); // any other project
  refuses(`postgresql://gs_app.abcdefghijklmnopqrst:x@aws-2-us-east-1.pooler.supabase.com:6543/postgres`, STG, /not the staging/);
  refuses(`postgresql://gs_app.${STAGING_REF}:x@db.abcdefghijklmnopqrst.supabase.co:5432/postgres`, STG, /not the staging/);   // mixed identity
  refuses(`postgresql://postgres:x@aws-2-us-east-1.pooler.supabase.com:6543/postgres`, STG, /no project ref/);              // pooler without ref
  refuses(`postgresql://postgres.${STAGING_REF}:x@db.example.com:5432/postgres`, STG, /not a Supabase/);                    // lookalike host
  refuses(`postgresql://postgres:x@db.${STAGING_REF}.supabase.co.evil.com:5432/postgres`, STG, /not a Supabase/);
  refuses('not a url', ON, /unparseable/); refuses('mysql://x@127.0.0.1/pgstore_it_abcd', ON, /not a postgres/);
});
test('guard: password text can never be mistaken for identity or leak into errors', () => {
  const url = `postgresql://postgres:qrvmigltjtbpgwwlqfwk@db.${STAGING_REF}.supabase.co:5432/postgres`;
  refuses(url, STG, /refused/);                                  // fail closed even on a coincidental token
  try { classifyTarget(url, STG); } catch (e) { assert.ok(!(e as Error).message.includes('postgres:qrvm')); }
});
test('probe: tables must exist; local db name must match; pooler role must carry the ref; populated databases are refused', () => {
  const local: Target = { kind: 'local-ephemeral', database: 'pgstore_it_a1b2' };
  const stg: Target = { kind: 'staging', ref: STAGING_REF, viaPooler: true };
  const ok = { currentDatabase: 'pgstore_it_a1b2', currentUser: 'postgres', hasVotelTables: true, schoolCount: 0 };
  assert.doesNotThrow(() => assertProbe(local, ok));
  assert.throws(() => assertProbe(local, { ...ok, hasVotelTables: false }), /tables absent/);
  assert.throws(() => assertProbe(local, { ...ok, currentDatabase: 'other' }), /differs/);
  assert.doesNotThrow(() => assertProbe(stg, { ...ok, currentDatabase: 'postgres', currentUser: `gs_app.${STAGING_REF}`, schoolCount: 2 }));
  assert.throws(() => assertProbe(stg, { ...ok, currentUser: 'gs_app.otherref', schoolCount: 2 }), /staging ref/);
  assert.throws(() => assertProbe(stg, { ...ok, currentUser: `gs_app.${STAGING_REF}`, schoolCount: 400 }), /populated/);
  assert.throws(() => assertProbe(stg, { ...ok, currentUser: `gs_app.${STAGING_REF}`, hasVotelTables: false }), /tables absent/);
});
