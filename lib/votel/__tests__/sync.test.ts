import test from 'node:test';
import assert from 'node:assert/strict';
import { submitVotelForm } from '../submit.ts';
import { syncSubmission, reconcileDue, MAX_ATTEMPTS, BACKOFF_MS, STALE_IN_FLIGHT_MS, verify, diffPatch } from '../sync.ts';
import { ID, world, type WriteMode } from './fixtures.ts';

const submit = (w: ReturnType<typeof world>, k = 'idem-key-aaaaaaaaaaaa', answers: Record<string, unknown> = { n_s1a: 'Shellfish' }) =>
  submitVotelForm({ claims: w.claimsA, assignmentId: ID.assignFamily, idempotencyKey: k, answers }, w.deps);
const allergies = (w: ReturnType<typeof world>) => w.votel.leads.get(ID.contactA)!.custom_fields.custom_student_1_allergies;

// ---------------------------------------------------------------- R5: a failed CRM update is never reported as synchronized
test('R5 failure modes never produce `synced` unless the read-back proves it', async () => {
  const cases: Array<[WriteMode, string, string | RegExp]> = [
    ['http400',               'failed',     'write_http_400'],
    ['ok_but_ignored',        'failed',     'write_not_applied'],   // 200 OK but the value did not change
    ['http500_not_applied',   'failed',     'write_http_500'],
    ['ok_then_readback_fails','unverified', 'readback_failed'],     // applied, but we cannot prove it
    ['blocked',               'pending',    'writes_disabled'],     // production default: never attempted
  ];
  for (const [mode, status, err] of cases) {
    const w = world(); w.votel.mode = mode;
    const r = await submit(w);
    assert.equal(r.syncStatus, status, mode);
    assert.equal(r.syncError, err, mode);
    assert.notEqual(r.syncStatus, 'synced', mode);
    assert.equal(w.subs.rows.get(r.submissionId)!.verifiedAt, null, `${mode}: verifiedAt stays null`);
  }
});

test('R5b ambiguous outcomes (5xx / timeout AFTER the value landed) are settled by reading, not by guessing', async () => {
  for (const mode of ['http500_applied', 'timeout_applied'] as WriteMode[]) {
    const w = world(); w.votel.mode = mode;
    const r = await submit(w);
    assert.equal(r.syncStatus, 'synced', `${mode}: read-back proves it landed`);
    assert.equal(allergies(w), 'Shellfish');
    assert.equal(w.votel.writes.length, 1, 'still exactly one write attempt');
  }
});

test('R5c Votel read outage at sync time leaves the submission persisted and retryable', async () => {
  const w = world(); w.votel.failReads = true;
  const r = await submit(w);
  assert.equal(r.syncStatus, 'failed'); assert.match(r.syncError ?? '', /^read_http_503$/);
  assert.equal(w.subs.rows.size, 1, 'parent answers are not lost');
  assert.equal(w.votel.writes.length, 0);
});

// ---------------------------------------------------------------- R6: duplicate retries do not duplicate updates
test('R6 duplicate retry with the same key: one submission, one write', async () => {
  const w = world();
  const a = await submit(w, 'idem-key-same-000000');
  const b = await submit(w, 'idem-key-same-000000');
  const c = await submit(w, 'idem-key-same-000000');
  assert.equal(a.created, true); assert.equal(b.created, false); assert.equal(c.created, false);
  assert.equal(new Set([a.submissionId, b.submissionId, c.submissionId]).size, 1);
  assert.equal(w.subs.rows.size, 1); assert.equal(w.votel.writes.length, 1);
  assert.equal(b.syncStatus, 'synced');
});

test('R6b concurrent duplicates race: exactly one write', async () => {
  const w = world();
  const rs = await Promise.all(Array.from({ length: 8 }, () => submit(w, 'idem-key-race-000000')));
  assert.equal(w.subs.rows.size, 1); assert.equal(w.votel.writes.length, 1);
  assert.equal(rs.filter((r) => r.created).length, 1);
});

test('R6c concurrent sync workers on one row: CAS lets exactly one proceed', async () => {
  const w = world(); w.votel.mode = 'blocked';
  const r = await submit(w);                           // leaves it `pending`
  w.votel.mode = 'ok';
  const outs = await Promise.all(Array.from({ length: 6 }, () => syncSubmission(r.submissionId, w.deps)));
  assert.equal(w.votel.writes.length, 1);
  assert.ok(outs.some((o) => o.status === 'synced'));
});

test('R6d re-submitting after success does not re-write; reconciling a synced row is a no-op', async () => {
  const w = world();
  const r = await submit(w);
  await reconcileDue(w.deps); await reconcileDue(w.deps);
  assert.equal(w.votel.writes.length, 1);
  assert.deepEqual(await syncSubmission(r.submissionId, w.deps, { reconcile: true }), { status: 'synced', error: null });
});

// ---------------------------------------------------------------- reconciliation
test('reconcile: failed write is retried only after backoff, then converges', async () => {
  const w = world(); let t = Date.now(); w.deps.now = () => new Date(t); w.subs.clock = () => new Date(t);
  w.votel.mode = 'http500_not_applied';
  const r = await submit(w);
  assert.equal(r.syncStatus, 'failed');
  w.votel.mode = 'ok';
  assert.equal((await reconcileDue(w.deps)).length, 0, 'not due yet');
  t += BACKOFF_MS[0] + 1;
  const out = await reconcileDue(w.deps);
  assert.equal(out.length, 1); assert.equal(out[0].status, 'synced');
  assert.equal(allergies(w), 'Shellfish');
});

test('reconcile: gives up after MAX_ATTEMPTS (failed_permanent) and stops writing', async () => {
  const w = world(); let t = Date.now(); w.deps.now = () => new Date(t); w.subs.clock = () => new Date(t);
  w.votel.mode = 'http400';
  await submit(w);
  for (let i = 0; i < MAX_ATTEMPTS + 3; i++) { t += 13 * 3_600_000; await reconcileDue(w.deps); }
  const row = [...w.subs.rows.values()][0];
  assert.equal(row.syncStatus, 'failed_permanent'); assert.equal(row.attempts, MAX_ATTEMPTS);
  assert.equal(w.votel.writes.length, MAX_ATTEMPTS);
});

test('reconcile: a write that actually landed earlier is detected by reading and NOT re-sent', async () => {
  const w = world(); let t = Date.now(); w.deps.now = () => new Date(t); w.subs.clock = () => new Date(t);
  w.votel.mode = 'ok_then_readback_fails';
  const r = await submit(w);
  assert.equal(r.syncStatus, 'unverified');
  w.votel.failReads = false; (w.votel as unknown as { readbackBroken: boolean }).readbackBroken = false;
  assert.equal((await reconcileDue(w.deps)).length, 1);
  assert.equal([...w.subs.rows.values()][0].syncStatus, 'unverified', 'not re-checked before the recheck delay');
  t += 2 * 3_600_000;
  const out = await reconcileDue(w.deps);
  assert.equal(out[0].status, 'synced'); assert.equal(w.votel.writes.length, 1, 'no second write');
});

test('reconcile never overwrites a value changed in Votel after the submission (conflict -> unverified)', async () => {
  const w = world(); let t = Date.now(); w.deps.now = () => new Date(t); w.subs.clock = () => new Date(t);
  w.votel.mode = 'http500_not_applied';
  await submit(w);                                              // snapshot says allergies was "Peanuts"
  w.votel.leads.get(ID.contactA)!.custom_fields.custom_student_1_allergies = 'Office-updated: Latex';
  w.votel.mode = 'ok'; t += BACKOFF_MS[0] + 1;
  const out = await reconcileDue(w.deps);
  assert.equal(out[0].status, 'unverified'); assert.match(out[0].error ?? '', /^conflict_changed_since_submit:custom_student_1_allergies$/);
  assert.equal(allergies(w), 'Office-updated: Latex');
  assert.equal(w.votel.writes.length, 1, 'only the original failed attempt');
});

test('reconcile refuses if the family contact mapping changed since submission', async () => {
  const w = world(); let t = Date.now(); w.deps.now = () => new Date(t); w.subs.clock = () => new Date(t);
  w.votel.mode = 'http500_not_applied';
  await submit(w);
  w.mapping.parents.get(ID.parentA)!.votelContactId = ID.contactB;     // remapped to a different contact
  w.votel.mode = 'ok'; t += BACKOFF_MS[0] + 1;
  const out = await reconcileDue(w.deps);
  assert.equal(out[0].status, 'failed_permanent'); assert.equal(out[0].error, 'contact_mapping_changed');
  assert.equal(w.votel.writes.filter((x) => x.contactId === ID.contactB).length, 0);
});

test('reconcile recovers a stale in_flight row (crashed worker) but leaves a fresh one alone', async () => {
  const w = world(); let t = Date.now(); w.deps.now = () => new Date(t); w.subs.clock = () => new Date(t);
  w.votel.mode = 'blocked';
  const r = await submit(w);
  await w.subs.transition(r.submissionId, ['pending'], 'in_flight', { attempts: 1 });
  w.votel.mode = 'ok';
  assert.equal((await syncSubmission(r.submissionId, w.deps, { reconcile: true })).status, 'in_flight', 'fresh in_flight is another worker');
  t += STALE_IN_FLIGHT_MS + 1;
  assert.equal((await syncSubmission(r.submissionId, w.deps, { reconcile: true })).status, 'synced');
});

test('pure helpers: diffPatch and verify', () => {
  assert.deepEqual(diffPatch({ a: 'x', b: null }, { a: 'x ', b: 'y' }), { b: 'y' });
  assert.deepEqual(verify({ a: '1', s: 'k' }, { a: '2', s: 'k' }, { a: '2' }), { applied: true, siblingsChanged: [] });
  assert.deepEqual(verify({ a: '1', s: 'k' }, { a: '1', s: 'k' }, { a: '2' }), { applied: false, siblingsChanged: [] });
  assert.deepEqual(verify({ a: '1', s: 'k' }, { a: '2', s: 'z' }, { a: '2' }), { applied: true, siblingsChanged: ['s'] });
});
