import test from 'node:test';
import assert from 'node:assert/strict';
import { nextWindow, advanceWatermark, collectPages, shouldApply, planMissing, diffGuardianAssociations, syncHealth, upsertKey } from '../incremental.ts';

const S0 = { watermark: null, lastFullReconcileAt: null, lastSuccessAt: null };
test('initial sync is a full enumeration; later windows overlap the watermark', () => {
  assert.equal(nextWindow(S0, '2026-12-20T10:00:00Z').since, null);
  const w = nextWindow({ ...S0, watermark: '2026-12-20T09:00:00Z' }, '2026-12-20T10:00:00Z', 600);
  assert.equal(w.since, '2026-12-20T08:50:00.000Z');
});
test('watermark advances only after a fully paginated run', () => {
  assert.equal(advanceWatermark(S0, '2026-12-20T10:00:00Z', false).watermark, null);
  assert.equal(advanceWatermark(S0, '2026-12-20T10:00:00Z', true).watermark, '2026-12-20T10:00:00Z');
});
test('a boundary record updated inside the overlap is re-read, not missed', () => {
  const w = nextWindow({ ...S0, watermark: '2026-12-20T09:00:00Z' }, '2026-12-20T10:00:00Z', 600);
  assert.ok('2026-12-20T08:55:00Z' > w.since!);
});
test('pagination: duplicates and repeated cursors are detected; unique records survive', () => {
  const r = collectPages([{ cursor: 'c1', records: [{ id: 'a' }, { id: 'b' }] }, { cursor: 'c1', records: [{ id: 'b' }, { id: 'c' }] }]);
  assert.deepEqual(r.records.map((x) => x.id).sort(), ['a', 'b', 'c']);
  assert.deepEqual(r.duplicateIds, ['b']); assert.equal(r.cursorLoop, true);
});
test('upserts are keyed by tenant + native id and idempotent; stale copies are not applied', () => {
  assert.deepEqual(upsertKey('T1', { id: 'x' }), { tenantId: 'T1', objectId: 'x' });
  assert.equal(shouldApply({ updatedAt: '2026-12-20T10:00:00Z' }, { id: 'x', updatedAt: '2026-12-20T09:00:00Z' }), false);
  assert.equal(shouldApply({ updatedAt: '2026-12-20T10:00:00Z' }, { id: 'x', updatedAt: '2026-12-20T10:00:00Z' }), true);
  assert.equal(shouldApply(undefined, { id: 'x' }), true);
});
test('missing detection: needs a COMPLETE run and consecutive misses; never deletes; reappearance clears', () => {
  const partial = planMissing(['a', 'b'], new Set(['a']), {}, false);
  assert.deepEqual(partial.flagMissing, []);
  const r1 = planMissing(['a', 'b'], new Set(['a']), {}, true);
  assert.deepEqual(r1.flagMissing, [], 'one miss is not enough');
  const r2 = planMissing(['a', 'b'], new Set(['a']), r1.misses, true);
  assert.deepEqual(r2.flagMissing, ['b']);
  const r3 = planMissing(['a', 'b'], new Set(['a', 'b']), r2.misses, true);
  assert.deepEqual([r3.flagMissing, r3.cleared], [[], ['b']]);
});
test('guardian association drift is a review signal and never grants access', () => {
  const d = diffGuardianAssociations(new Set(['g1']), new Set(['g1', 'g2']));
  assert.deepEqual([d.newInCrm, d.goneFromCrm, d.grantsAccess], [['g2'], [], false]);
});
test('sync health', () => {
  const now = '2026-12-20T12:00:00Z';
  assert.equal(syncHealth(S0, now), 'never_synced');
  assert.equal(syncHealth({ watermark: 'x', lastFullReconcileAt: now, lastSuccessAt: '2026-12-20T11:00:00Z' }, now), 'stale_incremental');
  assert.equal(syncHealth({ watermark: 'x', lastFullReconcileAt: '2026-12-18T00:00:00Z', lastSuccessAt: '2026-12-20T11:50:00Z' }, now), 'reconcile_overdue');
  assert.equal(syncHealth({ watermark: 'x', lastFullReconcileAt: '2026-12-20T03:00:00Z', lastSuccessAt: '2026-12-20T11:50:00Z' }, now), 'ok');
});
