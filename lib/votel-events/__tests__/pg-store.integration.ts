// pgEventStore end-to-end harness. OPT-IN: runs only with PG_STORE_IT=1 and a target the guard positively identifies
// (disposable local `pgstore_it_*` database, or the exact staging project). See docs/votel/PGSTORE-STAGING-TEST-PLAN.md.
//   local:   scripts/pgstore-it/local-pg.sh start   -> export PG_STORE_IT=1 PG_STORE_IT_URL=<printed url>
//   run:     node --experimental-strip-types --disable-warning=ExperimentalWarning --test lib/votel-events/__tests__/pg-store.integration.ts
// Only SYNTHETIC tenants (random uuids, name `pgit-<run>`) are created; cleanup is `delete from schools where id = <synthetic>`
// (the event tables cascade), and other tenants' row counts are asserted unchanged before/after. Existing rows are never read or written.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { createPgEventStore, type DbLike, type QueryFn } from '../pg-store-impl.ts';
import { MemoryStore } from './memory-store.ts';
import { assertProbe, classifyTarget } from './pg-it-guard.ts';
import type { NormalizedEvent } from '../envelope.ts';
import type { EventStore } from '../store.ts';

const enabled = process.env.PG_STORE_IT === '1';
const RUN = randomUUID().slice(0, 8);
const created: string[] = [];                                   // the ONLY school ids this run may delete
let pool: pg.Pool; let store: EventStore; let others = '';

const q: QueryFn = (t, p) => pool.query(t, p as never) as never;
const db: DbLike = {
  query: q,
  async withTransaction(fn) { const c = await pool.connect(); try { await c.query('BEGIN'); const r = await fn(((t: string, p?: unknown[]) => c.query(t, p as never)) as QueryFn); await c.query('COMMIT'); return r; } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); } },
};
async function tenant(status: 'active' | 'disabled' = 'active'): Promise<string> {
  const id = randomUUID(); created.push(id);
  await q('insert into schools (id, name) values ($1, $2)', [id, `pgit-${RUN}`]);
  await q('insert into votel_event_endpoint (school_id, secret_ref, status) values ($1, $2, $3)', [id, 'VOTEL_EVENT_SECRET_PGIT', status]);
  return id;
}
const ev = (school: string, o: Partial<NormalizedEvent> & { eventId: string }): NormalizedEvent => ({ schoolId: school, objectType: 'student', objectId: 'stu-1', op: 'upsert', versionKind: 'seq', versionNum: 1, versionText: String(o.versionNum ?? 1), data: { first_name: 'Ana' }, ...o });
const state = async (school: string, id = 'stu-1') => (await q<any>('select version_kind, version_num::text, status, data, last_event_id from votel_object_state where school_id=$1 and object_id=$2', [school, id])).rows[0];
const inbox = async (school: string, eventId: string) => (await q<any>('select status, last_error, processed_at from votel_event_inbox where school_id=$1 and event_id=$2', [school, eventId])).rows;
const otherCounts = async () => { const ids = created.length ? created : [randomUUID()];
  const r = await q<any>(`select (select count(*) from schools where id <> all($1::uuid[])) s, (select count(*) from votel_event_endpoint where school_id <> all($1::uuid[])) e, (select count(*) from votel_event_inbox where school_id <> all($1::uuid[])) i, (select count(*) from votel_object_state where school_id <> all($1::uuid[])) o`, [ids]); return JSON.stringify(r.rows[0]); };

before(async () => {
  if (!enabled) return;
  const target = classifyTarget(process.env.PG_STORE_IT_URL, process.env);        // throws (fails the run) unless positively safe
  pool = new pg.Pool({ connectionString: process.env.PG_STORE_IT_URL, max: 10, ssl: target.kind === 'staging' ? { rejectUnauthorized: false } : false, connectionTimeoutMillis: 8000 });
  const p = (await pool.query(`select current_database() d, current_user u, (select count(*) from information_schema.tables where table_schema='public' and table_name in ('votel_event_endpoint','votel_event_inbox','votel_object_state')) t`)).rows[0];
  const schoolCount = Number((await pool.query('select count(*) c from schools')).rows[0].c);      // read-only probe: a count, no row content
  assertProbe(target, { currentDatabase: p.d, currentUser: p.u, hasVotelTables: Number(p.t) === 3, schoolCount });
  store = createPgEventStore(db); others = await otherCounts();
  console.log(`# target=${target.kind} (identity verified), run=${RUN}`);
});
after(async () => {
  if (!enabled || !pool) return;
  try {
    for (const id of created) await q('delete from schools where id = $1', [id]);            // scoped; cascades to this tenant's event rows only
    assert.equal(await otherCounts(), others, 'rows outside the synthetic tenants changed');
    const left = await q<any>('select (select count(*) from votel_event_inbox where school_id = any($1::uuid[])) i, (select count(*) from votel_object_state where school_id = any($1::uuid[])) o', [created]);
    assert.deepEqual(left.rows[0], { i: '0', o: '0' }, 'synthetic rows left behind');
  } finally { await pool.end(); }
});
const T = (name: string, fn: () => Promise<void>) => test(name, { skip: !enabled && 'set PG_STORE_IT=1 (see header)' }, fn);

T('getEndpoint: active, disabled, unknown, malformed (no SQL), secret ordering', async () => {
  const a = await tenant('active'); const d = await tenant('disabled');
  assert.deepEqual(await store.getEndpoint(a), { schoolId: a, status: 'active', secretRefs: ['VOTEL_EVENT_SECRET_PGIT'] });
  assert.equal((await store.getEndpoint(d))!.status, 'disabled');
  await q('update votel_event_endpoint set previous_secret_ref=$2 where school_id=$1', [a, 'VOTEL_EVENT_SECRET_PGIT_PREV']);
  assert.deepEqual((await store.getEndpoint(a))!.secretRefs, ['VOTEL_EVENT_SECRET_PGIT', 'VOTEL_EVENT_SECRET_PGIT_PREV']);
  assert.equal(await store.getEndpoint(randomUUID()), null);
  assert.equal(await store.getEndpoint("x'; drop table schools;--"), null);
});
T('record: applied, then duplicate is idempotent (no second row, no state change)', async () => {
  const s = await tenant();
  assert.deepEqual(await store.record(ev(s, { eventId: 'e1', data: { first_name: 'Ana' } })), { outcome: 'applied' });
  assert.deepEqual(await inbox(s, 'e1').then((r) => r.map((x: any) => x.status)), ['applied']);
  assert.deepEqual(await store.record(ev(s, { eventId: 'e1', data: { first_name: 'CHANGED' }, versionNum: 9 })), { outcome: 'duplicate' });
  const st = await state(s); assert.equal(st.version_num, '1'); assert.deepEqual(st.data, { first_name: 'Ana' });
  assert.equal((await q<any>('select count(*) c from votel_event_inbox where school_id=$1', [s])).rows[0].c, '1');
});
T('record: version ordering, stale and equal-version rejection, newer applies', async () => {
  const s = await tenant();
  assert.equal((await store.record(ev(s, { eventId: 'v5', versionNum: 5, data: { n: 'five' } }))).outcome, 'applied');
  assert.equal((await store.record(ev(s, { eventId: 'v3', versionNum: 3, data: { n: 'three' } }))).outcome, 'stale');
  assert.equal((await store.record(ev(s, { eventId: 'v5b', versionNum: 5, data: { n: 'five-again' } }))).outcome, 'stale');
  assert.equal((await store.record(ev(s, { eventId: 'v6', versionNum: 6, data: { n: 'six' } }))).outcome, 'applied');
  const st = await state(s); assert.equal(st.version_num, '6'); assert.deepEqual(st.data, { n: 'six' }); assert.equal(st.last_event_id, 'v6');
  assert.deepEqual((await inbox(s, 'v3'))[0].status, 'stale'); assert.ok((await inbox(s, 'v3'))[0].processed_at);
});
T('record: mismatched version kind is rejected, audited, and leaves state untouched; retry is a duplicate', async () => {
  const s = await tenant();
  await store.record(ev(s, { eventId: 'k1', versionKind: 'seq', versionNum: 2 }));
  assert.equal((await store.record(ev(s, { eventId: 'k2', versionKind: 'ts', versionNum: 99, data: { x: 'evil' } }))).outcome, 'version_kind_mismatch');
  const st = await state(s); assert.equal(st.version_kind, 'seq'); assert.equal(st.version_num, '2'); assert.deepEqual(st.data, { first_name: 'Ana' });
  const row = (await inbox(s, 'k2'))[0]; assert.equal(row.status, 'rejected'); assert.equal(row.last_error, 'version_kind_mismatch');
  assert.equal((await store.record(ev(s, { eventId: 'k2', versionKind: 'ts', versionNum: 99 }))).outcome, 'duplicate');
});
T('record: deactivate keeps the last data; reappearance with a newer version reactivates', async () => {
  const s = await tenant();
  await store.record(ev(s, { eventId: 'd1', versionNum: 1, data: { keep: 'me' } }));
  await store.record(ev(s, { eventId: 'd2', versionNum: 2, op: 'deactivate', data: { ignored: 'x' } }));
  let st = await state(s); assert.equal(st.status, 'deactivated'); assert.deepEqual(st.data, { keep: 'me' });
  await store.record(ev(s, { eventId: 'd3', versionNum: 3, data: { back: 'yes' } }));
  st = await state(s); assert.equal(st.status, 'active'); assert.deepEqual(st.data, { back: 'yes' });
});
T('atomicity: a failure after the inbox insert rolls the whole event back (no inbox row, no state row)', async () => {
  const s = await tenant();
  await assert.rejects(store.record(ev(s, { eventId: 'boom', objectType: 'bogus' as never })));     // violates votel_object_state CHECK after the inbox insert
  assert.deepEqual(await inbox(s, 'boom'), []); assert.equal(await state(s), undefined);
  assert.equal((await store.record(ev(s, { eventId: 'boom', objectType: 'student' }))).outcome, 'applied', 'the same event_id can be retried after a rolled-back attempt');
});
T('concurrency: parallel duplicates of one event insert exactly once', async () => {
  const s = await tenant();
  const r = await Promise.all(Array.from({ length: 20 }, () => store.record(ev(s, { eventId: 'dup', versionNum: 1 }))));
  assert.equal(r.filter((x) => x.outcome === 'applied').length, 1); assert.equal(r.filter((x) => x.outcome === 'duplicate').length, 19);
  assert.equal((await inbox(s, 'dup')).length, 1);
});
T('concurrency: shuffled versions for ONE EXISTING object end at the maximum version', async () => {
  const s = await tenant(); await store.record(ev(s, { eventId: 'seed', versionNum: 1 }));
  const vs = [2, 9, 4, 7, 3, 8, 5, 6, 10, 12, 11].sort(() => Math.random() - 0.5);
  const r = await Promise.all(vs.map((v) => store.record(ev(s, { eventId: `c${v}`, versionNum: v, data: { v: String(v) } }))));
  const st = await state(s); assert.equal(st.version_num, '12'); assert.deepEqual(st.data, { v: '12' });
  const applied = r.filter((x) => x.outcome === 'applied').length; assert.ok(applied >= 1 && applied + r.filter((x) => x.outcome === 'stale').length === vs.length);
});
T('concurrency: shuffled versions for a BRAND-NEW object (no state row yet) still end at the maximum version', async () => {
  for (let round = 0; round < 5; round++) {                                         // repeated: the race window is small
    const s = await tenant(); const vs = [3, 9, 1, 7, 5].sort(() => Math.random() - 0.5);
    await Promise.all(vs.map((v) => store.record(ev(s, { eventId: `n${v}`, versionNum: v, data: { v: String(v) } }))));
    const st = await state(s); assert.equal(st.version_num, '9', `round ${round}: a stale event overwrote a newer one`); assert.deepEqual(st.data, { v: '9' });
  }
});
T('tenant isolation: same event/object ids in two tenants are independent; reads never cross', async () => {
  const a = await tenant(); const b = await tenant();
  assert.equal((await store.record(ev(a, { eventId: 'same', data: { who: 'A' } }))).outcome, 'applied');
  assert.equal((await store.record(ev(b, { eventId: 'same', data: { who: 'B' }, versionNum: 1 }))).outcome, 'applied');
  assert.deepEqual((await state(a)).data, { who: 'A' }); assert.deepEqual((await state(b)).data, { who: 'B' });
  await store.record(ev(a, { eventId: 'a2', objectId: 'stu-2' }));
  const ha = await store.health(a), hb = await store.health(b); assert.equal(ha.received, 2); assert.equal(hb.received, 1);
  assert.equal(await store.getEndpoint(b).then((e) => e!.schoolId), b);
});
T('reject + health: counts and timestamps', async () => {
  const s = await tenant(); const h0 = await store.health(s);
  assert.deepEqual([h0.received, h0.applied, h0.stale, h0.rejected, h0.lastReceivedAt, h0.lastAppliedAt, h0.oldestUnappliedAt], [0, 0, 0, 0, null, null, null]);
  await store.record(ev(s, { eventId: 'h1', versionNum: 2 })); await store.record(ev(s, { eventId: 'h2', versionNum: 1 }));
  await store.reject(s, { eventId: 'bad1', reason: 'bad_data_key' }); await store.reject(s, { eventId: 'bad1', reason: 'again' }); await store.reject(s, { reason: 'no_event_id' });
  const h = await store.health(s); assert.deepEqual([h.received, h.applied, h.stale, h.rejected], [4, 1, 1, 2 + 0 * 1]);
  assert.ok(h.lastReceivedAt instanceof Date && h.lastAppliedAt instanceof Date && h.oldestUnappliedAt === null);
  assert.equal((await inbox(s, 'bad1')).length, 1, 'repeated reject with the same event id is idempotent');
});
T('parity: the same scripted sequence yields the same outcomes, state and counts in MemoryStore and Postgres', async () => {
  const s = await tenant(); const mem = new MemoryStore(); mem.endpoints.set(s, { schoolId: s, status: 'active', secretRefs: [] });
  const seq: Array<Partial<NormalizedEvent> & { eventId: string }> = [
    { eventId: 'p1', versionNum: 1 }, { eventId: 'p1', versionNum: 1 }, { eventId: 'p2', versionNum: 3 }, { eventId: 'p3', versionNum: 2 }, { eventId: 'p4', versionNum: 3 },
    { eventId: 'p5', versionKind: 'ts', versionNum: 50 }, { eventId: 'p6', versionNum: 4, op: 'deactivate' }, { eventId: 'p7', versionNum: 5 },
    { eventId: 'p8', objectId: 'stu-2', versionNum: 1 }, { eventId: 'p9', objectType: 'application', objectId: 'app-1', versionNum: 7 }, { eventId: 'p5', versionKind: 'ts', versionNum: 50 },
  ];
  for (const e of seq) { const n = ev(s, e); assert.deepEqual(await store.record(n), await mem.record(n), `outcome for ${e.eventId}`); }
  for (const [type, id] of [['student', 'stu-1'], ['student', 'stu-2'], ['application', 'app-1']] as const) {
    const m = mem.state.get(`${s}|${type}|${id}`)!; const r = (await q<any>('select version_kind, version_num::text, status, data, last_event_id from votel_object_state where school_id=$1 and object_type=$2 and object_id=$3', [s, type, id])).rows[0];
    assert.deepEqual({ k: r.version_kind, n: Number(r.version_num), s: r.status, d: r.data, l: r.last_event_id }, { k: m.versionKind, n: m.versionNum, s: m.status, d: m.data, l: m.lastEventId }, `${type}/${id}`);
  }
  const [hp, hm] = [await store.health(s), await mem.health(s)];
  assert.deepEqual([hp.received, hp.applied, hp.stale, hp.rejected], [hm.received, hm.applied, hm.stale, hm.rejected]);
});
