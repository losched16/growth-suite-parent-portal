import test from 'node:test';
import assert from 'node:assert/strict';
import { handleVotelEvent } from '../ingest.ts';
import { sign, verifySignature, TOLERANCE_SECONDS, SECRET_REF_RE } from '../signing.ts';
import { normalizeEvent, parseBody, parseVersion } from '../envelope.ts';
import { checkSnapshot, planReconcile, snapshotChecksum, type SnapshotItem } from '../reconcile.ts';
import { evaluateHealth } from '../health.ts';
import { MemoryStore } from './memory-store.ts';

const S = 'school-A', S2 = 'school-B';
const SECRET = 'a-long-test-secret-value-1234567890';
const OLD = 'previous-secret-value-0987654321';
const NOW = 1_800_000_000;
function setup() {
  const store = new MemoryStore();
  store.endpoints.set(S, { schoolId: S, status: 'active', secretRefs: ['VOTEL_EVENT_SECRET_A', 'VOTEL_EVENT_SECRET_A_PREV'] });
  store.endpoints.set(S2, { schoolId: S2, status: 'active', secretRefs: ['VOTEL_EVENT_SECRET_B'] });
  const env: Record<string, string> = { VOTEL_EVENT_SECRET_A: SECRET, VOTEL_EVENT_SECRET_A_PREV: OLD, VOTEL_EVENT_SECRET_B: 'school-b-secret-value-abcdefghijk' };
  return { store, deps: { store, resolveSecret: (r: string) => env[r] } };
}
const body = (o: Record<string, string>) => JSON.stringify({ event_id: 'e1', object_type: 'student', object_id: 'stu-1', op: 'upsert', version: '1', first_name: 'Ana', ...o });
const send = (ctx: ReturnType<typeof setup>, raw: string, o: { school?: string; secret?: string; t?: number; ct?: string | null; sig?: string | null } = {}) =>
  handleVotelEvent({ schoolId: o.school ?? S, rawBody: raw, contentType: o.ct === undefined ? 'application/json' : o.ct,
    signature: o.sig === undefined ? sign(o.secret ?? SECRET, o.t ?? NOW, raw) : o.sig, nowSec: NOW }, ctx.deps);

// ------------------------------------------------------------------ signing
test('signature: valid, previous-secret rotation, bad, missing, malformed, stale, future', () => {
  const raw = '{"a":"1"}';
  assert.deepEqual(verifySignature(sign(SECRET, NOW, raw), raw, [SECRET], NOW), { ok: true });
  assert.deepEqual(verifySignature(sign(OLD, NOW, raw), raw, [SECRET, OLD], NOW), { ok: true }, 'rotation: previous secret still verifies');
  assert.equal((verifySignature(sign('wrong-secret-value-0000000000', NOW, raw), raw, [SECRET], NOW) as { reason: string }).reason, 'bad_signature');
  assert.equal((verifySignature(sign(SECRET, NOW, raw), raw + ' ', [SECRET], NOW) as { reason: string }).reason, 'bad_signature', 'body tamper');
  assert.equal((verifySignature(null, raw, [SECRET], NOW) as { reason: string }).reason, 'missing');
  assert.equal((verifySignature('v1=zz', raw, [SECRET], NOW) as { reason: string }).reason, 'malformed');
  assert.equal((verifySignature(sign(SECRET, NOW - TOLERANCE_SECONDS - 1, raw), raw, [SECRET], NOW) as { reason: string }).reason, 'stale_timestamp');
  assert.equal((verifySignature(sign(SECRET, NOW + TOLERANCE_SECONDS + 1, raw), raw, [SECRET], NOW) as { reason: string }).reason, 'stale_timestamp');
  assert.equal((verifySignature(sign(SECRET, NOW, raw), raw, [], NOW) as { reason: string }).reason, 'no_secret');
  assert.equal((verifySignature(sign('short', NOW, raw), raw, ['short'], NOW) as { reason: string }).reason, 'no_secret', 'weak secrets are unusable');
  assert.ok(SECRET_REF_RE.test('VOTEL_EVENT_SECRET_MAPLE') && !SECRET_REF_RE.test('DATABASE_URL') && !SECRET_REF_RE.test('VOTEL_API_KEY'));
});

// ------------------------------------------------------------------ envelope
test('envelope: flat contract, school never read from payload, reserved/odd keys, bounds', () => {
  const ok = normalizeEvent(S, { event_id: 'e1', object_type: 'student', object_id: 's1', op: 'upsert', version: '7', first_name: 'Ana', school_id: 'EVIL', tenant_id: 'EVIL' });
  assert.ok(ok.ok && ok.event.schoolId === S && !('school_id' in ok.event.data) && !('tenant_id' in ok.event.data));
  const bad = (o: Record<string, string>) => { const r = normalizeEvent(S, { event_id: 'e1', object_type: 'student', object_id: 's1', op: 'upsert', version: '1', ...o }); return r.ok ? 'OK' : r.error; };
  assert.equal(bad({ object_type: 'contact' }), 'bad_object_type');
  assert.equal(bad({ op: 'delete' }), 'bad_op');
  assert.equal(bad({ version: 'latest' }), 'bad_version');
  assert.equal(bad({ event_id: 'a b' }), 'bad_event_id');
  assert.equal(bad({ object_id: '../x' }), 'bad_object_id');
  assert.equal(bad({ 'Bad-Key': 'x' }), 'bad_data_key');
  assert.equal(bad({ notes: 'x'.repeat(2001) }), 'value_too_long');
  assert.equal(normalizeEvent(S, { event_id: 'e1', object_type: 'student', object_id: 's1', op: 'upsert' }).ok, false);
  assert.equal(parseBody('{"a":{"b":1}}', 'application/json'), null, 'nested values rejected');
  assert.equal(parseBody('a=1&a=2', 'application/x-www-form-urlencoded'), null, 'duplicate keys rejected');
  assert.deepEqual(parseBody('event_id=e1&x=y', 'application/x-www-form-urlencoded'), { event_id: 'e1', x: 'y' });
  assert.equal(parseBody('x'.repeat(40_000), 'application/json'), null);
  assert.deepEqual(parseVersion('2026-12-20T10:00:00Z')?.kind, 'ts');
  assert.deepEqual(parseVersion('42')?.kind, 'seq');
  assert.equal(parseVersion('1e3'), null);
});

// ------------------------------------------------------------------ ingest
test('ingest: valid signed event is applied; response never echoes secrets or payload', async () => {
  const c = setup();
  const r = await send(c, body({}));
  assert.deepEqual(r, { status: 200, body: { ok: true, outcome: 'applied' } });
  assert.equal(c.store.state.get(`${S}|student|stu-1`)?.data.first_name, 'Ana');
});

test('ingest: unauthenticated and unroutable requests are rejected without detail', async () => {
  const c = setup();
  assert.equal((await send(c, body({}), { sig: null })).status, 401);
  assert.equal((await send(c, body({}), { secret: 'wrong-secret-value-0000000000' })).status, 401);
  assert.equal((await send(c, body({}), { t: NOW - 10_000 })).status, 401, 'old timestamp (replay of a captured request)');
  assert.equal((await send(c, body({}), { school: 'no-such-school' })).status, 404);
  c.store.endpoints.set(S, { schoolId: S, status: 'disabled', secretRefs: ['VOTEL_EVENT_SECRET_A'] });
  assert.equal((await send(c, body({}))).status, 404, 'disabled endpoint looks like not-found');
  assert.equal(c.store.state.size, 0, 'nothing applied by any of the above');
});

test('tenant isolation: school B secret cannot post into school A, and vice versa', async () => {
  const c = setup();
  const raw = body({});
  assert.equal((await send(c, raw, { school: S, secret: 'school-b-secret-value-abcdefghijk' })).status, 401);
  assert.equal((await send(c, raw, { school: S2, secret: SECRET })).status, 401);
  assert.equal((await send(c, raw, { school: S2, secret: 'school-b-secret-value-abcdefghijk' })).status, 200);
  assert.ok(c.store.state.has(`${S2}|student|stu-1`) && !c.store.state.has(`${S}|student|stu-1`), 'landed only in school B');
});

test('a payload-supplied school_id cannot redirect the write', async () => {
  const c = setup();
  await send(c, body({ school_id: S2, tenant_id: S2 }));
  assert.ok(c.store.state.has(`${S}|student|stu-1`) && !c.store.state.has(`${S2}|student|stu-1`));
});

test('idempotency: duplicate event ids are no-ops, even with a different body', async () => {
  const c = setup();
  assert.equal((await send(c, body({}))).body.outcome, 'applied');
  assert.equal((await send(c, body({}))).body.outcome, 'duplicate');
  assert.equal((await send(c, body({ first_name: 'CHANGED' }))).body.outcome, 'duplicate');
  assert.equal(c.store.state.get(`${S}|student|stu-1`)?.data.first_name, 'Ana');
});

test('ordering: out-of-order and equal-version events never overwrite newer state', async () => {
  const c = setup();
  await send(c, body({ event_id: 'e2', version: '5', first_name: 'V5' }));
  assert.equal((await send(c, body({ event_id: 'e1', version: '3', first_name: 'V3' }))).body.outcome, 'stale');
  assert.equal((await send(c, body({ event_id: 'e3', version: '5', first_name: 'V5b' }))).body.outcome, 'stale', 'equal version is not newer');
  assert.equal(c.store.state.get(`${S}|student|stu-1`)?.data.first_name, 'V5');
  assert.equal((await send(c, body({ event_id: 'e4', version: '6', first_name: 'V6' }))).body.outcome, 'applied');
  assert.equal(c.store.state.get(`${S}|student|stu-1`)?.data.first_name, 'V6');
});

test('version kind is pinned per object: switching sequence<->timestamp is rejected, not mis-ordered', async () => {
  const c = setup();
  await send(c, body({ event_id: 'e1', version: '10' }));
  const r = await send(c, body({ event_id: 'e2', version: '2026-12-20T10:00:00Z' }));
  assert.deepEqual([r.status, r.body.error], [400, 'version_kind_mismatch']);
  assert.ok(c.store.rejects.some((x) => x.reason === 'version_kind_mismatch'));
});

test('deactivation is a versioned event; a newer upsert reactivates; old upsert cannot', async () => {
  const c = setup();
  await send(c, body({ event_id: 'e1', version: '1' }));
  await send(c, body({ event_id: 'e2', version: '2', op: 'deactivate' }));
  assert.equal(c.store.state.get(`${S}|student|stu-1`)?.status, 'deactivated');
  assert.equal((await send(c, body({ event_id: 'e3', version: '1', first_name: 'zombie' }))).body.outcome, 'stale');
  assert.equal(c.store.state.get(`${S}|student|stu-1`)?.status, 'deactivated');
  await send(c, body({ event_id: 'e4', version: '3' }));
  assert.equal(c.store.state.get(`${S}|student|stu-1`)?.status, 'active');
});

test('malformed but correctly-signed events are 400 and kept for audit, never applied', async () => {
  const c = setup();
  const r = await send(c, JSON.stringify({ event_id: 'e9', object_type: 'student', op: 'upsert', version: '1' }));
  assert.deepEqual([r.status, r.body.error], [400, 'missing_field']);
  assert.equal((await send(c, 'not json')).status, 400);
  assert.equal(c.store.state.size, 0);
  assert.ok(c.store.rejects.length >= 2);
});

test('failed delivery handling: a store outage returns 503 so Votel retries, and the retry then succeeds exactly once', async () => {
  const c = setup();
  c.store.failNext = true;
  assert.equal((await send(c, body({}))).status, 503);
  assert.equal(c.store.state.size, 0);
  assert.equal((await send(c, body({}))).body.outcome, 'applied');
  assert.equal((await send(c, body({}))).body.outcome, 'duplicate');
});

test('form-encoded key/value delivery (Votel webhook step) works', async () => {
  const c = setup();
  const raw = new URLSearchParams({ event_id: 'f1', object_type: 'enrollment', object_id: 'enr-1', op: 'upsert', version: '1', academic_year: '2026-27' }).toString();
  assert.equal((await send(c, raw, { ct: 'application/x-www-form-urlencoded; charset=utf-8' })).body.outcome, 'applied');
  assert.equal(c.store.state.get(`${S}|enrollment|enr-1`)?.data.academic_year, '2026-27');
});

// ------------------------------------------------------------------ reconcile
const snap = (...ids: Array<[string, number]>): SnapshotItem[] => ids.map(([objectId, versionNum]) => ({ objectId, versionNum, versionKind: 'seq' as const }));
const man = (items: SnapshotItem[], o: Partial<{ expectedCount: number; checksum: string }> = {}) => ({ runId: 'r1', objectType: 'student', expectedCount: items.length, checksum: snapshotChecksum(items), ...o });

test('reconcile: finds records never received, stale ones, and ones gone from Votel', () => {
  const items = snap(['a', 3], ['b', 2], ['c', 1]);
  const local = [
    { objectId: 'a', versionNum: 3, versionKind: 'seq' as const, status: 'active' as const },       // in sync
    { objectId: 'b', versionNum: 1, versionKind: 'seq' as const, status: 'active' as const },       // stale
    { objectId: 'z', versionNum: 9, versionKind: 'seq' as const, status: 'active' as const },       // not in Votel
    { objectId: 'old', versionNum: 4, versionKind: 'seq' as const, status: 'deactivated' as const }, // already inactive: not flagged
  ];
  const p = planReconcile(items, man(items), local);
  assert.deepEqual(p, { complete: true, missingLocally: ['c'], staleLocally: ['b'], unexpectedLocally: ['z'] });
});

test('reconcile never infers from an incomplete or tampered snapshot', () => {
  const items = snap(['a', 1], ['b', 1]);
  assert.equal(planReconcile(items.slice(0, 1), man(items), []).reason, 'count_mismatch');
  assert.equal(planReconcile(items, man(items, { checksum: 'x'.repeat(64) }), []).reason, 'checksum_mismatch');
  assert.equal(planReconcile([...items, items[0]], man(items, { expectedCount: 3 }), []).reason, 'duplicate_ids');
  const p = planReconcile(items.slice(0, 1), man(items), [{ objectId: 'b', versionNum: 1, versionKind: 'seq', status: 'active' }]);
  assert.deepEqual([p.complete, p.unexpectedLocally], [false, []], 'a partial snapshot must NOT mark b as gone');
  assert.deepEqual(checkSnapshot(items, man(items)), { complete: true });
});

test('reconcile: a record previously marked missing that reappears is re-applied', () => {
  const items = snap(['a', 2]);
  assert.deepEqual(planReconcile(items, man(items), [{ objectId: 'a', versionNum: 2, versionKind: 'seq', status: 'missing' }]).missingLocally, ['a']);
});

// ------------------------------------------------------------------ health
test('health: never-received, ok, silent, lagging, rejecting', () => {
  const now = new Date('2026-12-20T12:00:00Z');
  const base = { received: 5, applied: 5, stale: 0, rejected: 0, lastReceivedAt: new Date('2026-12-20T11:55:00Z'), lastAppliedAt: new Date('2026-12-20T11:55:00Z'), oldestUnappliedAt: null };
  assert.equal(evaluateHealth({ ...base, lastReceivedAt: null, lastAppliedAt: null, received: 0, applied: 0 }, now).status, 'never_received');
  assert.equal(evaluateHealth(base, now).status, 'ok');
  assert.equal(evaluateHealth({ ...base, lastReceivedAt: new Date('2026-12-20T09:00:00Z') }, now).status, 'silent');
  assert.equal(evaluateHealth({ ...base, oldestUnappliedAt: new Date('2026-12-20T11:30:00Z') }, now).status, 'lagging');
  assert.equal(evaluateHealth({ ...base, rejected: 2 }, now).status, 'rejecting');
});
