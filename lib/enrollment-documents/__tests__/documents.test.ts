// S4 Task 3 / 5 / 6: document upload requirements through the real enrollment requirement + evidence architecture.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { buildSyntheticRequirements } from '../../school-data/fixtures/seed-requirements.ts';
import { seedCedar, s4Deps } from '../../school-data/fixtures/seed-s4.ts';
import { createFixturePort } from '../../school-data/fixture-adapter.ts';
import * as F from '../../school-data/fixtures/synthetic-schools.ts';
import { InMemoryRequirementRepo, type CommitOp, type DocumentOp } from '../../enrollment-requirements/repo.ts';
import { staffAct, ingestEvidence } from '../../enrollment-requirements/actions.ts';
import { validatePacket } from '../../enrollment-requirements/packet.ts';
import { findOrphanBlobs, issueDownloadUrl, openUpload, recordScanResult, redeemDownload, staffDocumentAct, staffDocumentData, uploadDocument, type DocDeps } from '../actions.ts';
import { MemoryDocumentStore } from '../storage.ts';
import { EICAR, NotConfiguredScanner, TestDoubleScanner } from '../scanner.ts';
import { issueDownloadToken, issueUploadToken } from '../tokens.ts';
import { syntheticJpeg, syntheticPdf, syntheticPng } from '../testing.ts';

const NOW = new Date('2026-09-01T12:00:00Z');
const PDF = 'application/pdf', PNG = 'image/png';
let clock = NOW;
async function world(over: Partial<DocDeps> = {}) {
  clock = NOW;
  const repo = await buildSyntheticRequirements(NOW); const store = new MemoryDocumentStore();
  const { deps } = await seedCedar(repo, NOW, store);
  return { repo, store, d: { ...deps, now: () => clock, ...over } as DocDeps };
}
const stu = (e: F.FxEnrollment) => F.STUDENTS.find((s) => s.objectId === e.studentObjectId)!;
const ctxOf = (g: F.FxGuardian) => ({ schoolId: g.schoolId, parentId: g.parentId });
const asg = async (d: DocDeps, e: F.FxEnrollment, key: string) => (await d.repo.listAssignments(e.schoolId, e.objectId)).find((a) => a.requirementKey === key)!;
async function up(d: DocDeps, g: F.FxGuardian, e: F.FxEnrollment, key: string, bytes: Buffer, name = 'doc.pdf', mime = PDF) {
  const a = await asg(d, e, key); const o = await openUpload(d, ctxOf(g), stu(e).portalId, e.permanentId, a.id); assert.ok(o.ok, JSON.stringify(o));
  return { a, r: await uploadDocument(d, ctxOf(g), stu(e).portalId, e.permanentId, a.id, o.token, { name, declaredMime: mime, bytes }) };
}
const staff = F.STAFF_USERS.find((s) => s.schoolId === F.SCHOOL_CEDAR)!;
const SC = { schoolId: F.SCHOOL_CEDAR, staffId: staff.staffId };
const T = { g: F.RAUL, e: F.E_TOMAS, key: 'immunization_record' };       // a clean slate: nothing uploaded yet
const latest = async (d: DocDeps, aId: string) => (await d.repo.listDocumentVersions(F.SCHOOL_CEDAR, aId)).at(-1)!;

// ---------------------------------------------------------------------------------------------------------------- upload basics
test('an upload creates evidence and moves the requirement to SUBMITTED — it never completes it', async () => {
  const { d } = await world();
  const { a, r } = await up(d, T.g, T.e, T.key, syntheticPdf());
  assert.equal(r.ok, true, JSON.stringify(r)); assert.equal(r.ok && r.state, 'submitted');
  const after = await d.repo.getAssignment(F.SCHOOL_CEDAR, a.id); assert.equal(after!.state, 'submitted'); assert.equal(after!.satisfiedByDocumentVersionId ?? null, null);
  const v = await latest(d, a.id); assert.equal(v.version, 1); assert.equal(v.detectedType, 'pdf'); assert.match(v.storageKey, /^[0-9a-f]{32}$/); assert.equal(v.displayName, 'doc.pdf');
});
test('the requirement packet model forbids document requirements that complete on upload', () => {
  const t = { key: 'doc', kind: 'document_upload' as const, title: 'Doc', required: true, applies: {}, dependsOn: [] };
  assert.ok(validatePacket({ academicYear: '2026-2027', version: 1, items: [{ ...t, completionPolicy: 'auto_on_valid_submission' }] }).some((i) => i.code === 'policy_not_allowed_for_kind'));
  assert.deepEqual(validatePacket({ academicYear: '2026-2027', version: 1, items: [{ ...t, completionPolicy: 'staff_review' }] }), []);
});
test('per-requirement type policy: medication authorization accepts PDF only; invalid contents are refused and nothing is stored', async () => {
  const { d, store } = await world();
  const r1 = await up(d, T.g, T.e, 'medication_authorization', syntheticPng(), 'form.png', PNG);
  assert.deepEqual([r1.r.ok, (r1.r as { reject?: string }).reject], [false, 'type_not_allowed']);
  for (const [bytes, reject, name, mime] of [[Buffer.from('MZ' + 'x'.repeat(50)), 'content_unrecognized', 'a.pdf', PDF], [syntheticPdf('x', ' /JavaScript (x)'), 'active_content', 'a.pdf', PDF], [Buffer.alloc(0), 'empty', 'a.pdf', PDF]] as const) {
    const x = await up(d, T.g, T.e, T.key, bytes as Buffer, name, mime); assert.equal((x.r as { reject?: string }).reject, reject);
  }
  assert.equal((await store.keys()).filter((k) => k).length, (await d.repo.listSchoolDocumentVersions(F.SCHOOL_CEDAR)).length, 'rejected files are never stored');
});
test('oversized files are rejected (requirement cap, and never above the hard cap)', async () => {
  const { d } = await world();
  const huge = Buffer.concat([syntheticPdf(), Buffer.alloc(10 * 1024 * 1024 + 1, 0x20)]);
  assert.equal(((await up(d, T.g, T.e, T.key, huge)).r as { reject?: string }).reject, 'too_large');
});
// ---------------------------------------------------------------------------------------------------------------- authorization
test('authorization: view-only guardian, revoked guardian, other family, other school and forged ids are all refused uniformly', async () => {
  const { d } = await world();
  const a = await asg(d, F.E_LINH, 'birth_certificate');
  const tryUp = async (g: F.FxGuardian, student: string, enr: string, assignmentId: string, token?: string) => {
    const ctx = ctxOf(g); const t = token ?? issueUploadToken(d.tokenSecret, { a: assignmentId, g: g.parentId, b: 0 }, d.now().getTime());
    return uploadDocument(d, ctx, student, enr, assignmentId, t, { name: 'a.pdf', declaredMime: PDF, bytes: syntheticPdf('x' + Math.random()) });
  };
  assert.equal((await tryUp(F.SIMON, F.LINH.portalId, F.E_LINH.permanentId, a.id) as { error: string }).error, 'forbidden', 'view-only');
  const ines = await asg(d, F.E_INES, 'immunization_record');
  assert.equal((await tryUp(F.REVA, F.INES.portalId, F.E_INES.permanentId, ines.id) as { error: string }).error, 'not_found', 'revoked guardian');
  assert.equal((await tryUp(F.PAULA, F.INES.portalId, F.E_INES.permanentId, ines.id) as { error: string }).error, 'not_found', 'cross-student');
  assert.equal((await tryUp(F.ANA, F.INES.portalId, F.E_INES.permanentId, ines.id) as { error: string }).error, 'not_found', 'cross-school guardian');
  assert.equal((await tryUp(F.PAULA, F.LINH.portalId, F.E_LINH.permanentId, ines.id) as { error: string }).error, 'not_found', 'forged assignment id for another student');
  assert.equal((await tryUp(F.PAULA, F.LINH.portalId, F.E_LINH.permanentId, '00000000-0000-4000-8000-000000000000') as { error: string }).error, 'not_found', 'forged/unknown id');
  assert.equal((await tryUp(F.PAULA, F.LINH.portalId, F.E_MINH.permanentId, a.id) as { error: string }).error, 'not_found', 'forged enrollment id');
  assert.equal((await d.repo.listDocumentVersions(F.SCHOOL_CEDAR, ines.id)).length, 1, 'only the seeded version exists: nothing was written');
});
test('revoked guardian: access removed AFTER opening the panel loses upload on the very next request', async () => {
  const { repo, store } = await world();
  const rows = F.ACCESS_ROWS.map((r) => ({ ...r })); const port = createFixturePort({ students: F.STUDENTS, enrollments: F.ENROLLMENTS, guardians: F.GUARDIANS, accessRows: rows }, () => NOW);
  const d = s4Deps(repo, () => NOW, { store, port });
  const a = await asg(d, T.e, T.key); const o = await openUpload(d, ctxOf(T.g), stu(T.e).portalId, T.e.permanentId, a.id); assert.ok(o.ok);
  rows.find((r) => r.parentId === T.g.parentId && r.studentId === stu(T.e).portalId)!.status = 'revoked';
  const r = await uploadDocument(d, ctxOf(T.g), stu(T.e).portalId, T.e.permanentId, a.id, o.ok ? o.token : '', { name: 'a.pdf', declaredMime: PDF, bytes: syntheticPdf() });
  assert.deepEqual([r.ok, (r as { error?: string }).error], [false, 'not_found']); assert.equal((await d.repo.listDocumentVersions(F.SCHOOL_CEDAR, a.id)).length, 0);
});
test('tokens: another guardian\'s / another requirement\'s / a download or garbage token never authorize an upload', async () => {
  const { d } = await world(); const a = await asg(d, T.e, T.key); const o = await asg(d, T.e, 'other_documents'); const t0 = d.now().getTime();
  const send = (tok: unknown) => uploadDocument(d, ctxOf(T.g), stu(T.e).portalId, T.e.permanentId, a.id, tok, { name: 'a.pdf', declaredMime: PDF, bytes: syntheticPdf() });
  for (const tok of [issueUploadToken(d.tokenSecret, { a: a.id, g: F.PAULA.parentId, b: 0 }, t0), issueUploadToken(d.tokenSecret, { a: o.id, g: T.g.parentId, b: 0 }, t0), issueDownloadToken(d.tokenSecret, { v: 'v', k: 'staff', p: 'p', s: 's' }, t0), 'garbage', undefined, issueUploadToken('wrong-secret', { a: a.id, g: T.g.parentId, b: 0 }, t0)])
    assert.equal(((await send(tok)) as { error: string }).error, 'bad_token');
  assert.equal(((await send(issueUploadToken(d.tokenSecret, { a: a.id, g: T.g.parentId, b: 0 }, t0 - 7_200_000))) as { error: string }).error, 'token_expired');
});
// ---------------------------------------------------------------------------------------------------------------- duplicates, replay, concurrency
test('duplicate upload attempts: same bytes again is refused; the same upload token replayed returns the original result without a second version', async () => {
  const { d, store } = await world();
  const a = await asg(d, T.e, T.key); const o = await openUpload(d, ctxOf(T.g), stu(T.e).portalId, T.e.permanentId, a.id); assert.ok(o.ok); if (!o.ok) return;
  const file = { name: 'a.pdf', declaredMime: PDF, bytes: syntheticPdf('same') };
  const r1 = await uploadDocument(d, ctxOf(T.g), stu(T.e).portalId, T.e.permanentId, a.id, o.token, file); const r2 = await uploadDocument(d, ctxOf(T.g), stu(T.e).portalId, T.e.permanentId, a.id, o.token, file);
  assert.equal(r1.ok, true); assert.equal(r2.ok && r2.replayed, true);
  assert.equal((await d.repo.listDocumentVersions(F.SCHOOL_CEDAR, a.id)).length, 1); const before = (await store.keys()).length;
  await d.repo.commit({ schoolId: F.SCHOOL_CEDAR, assignmentId: a.id, from: 'submitted', patch: { state: 'corrections_required', completedAt: null, completedByKind: null, waiverReason: 'x', evidence: [], satisfiedBySubmissionId: null }, history: { assignmentId: a.id, at: '', event: 'request_corrections', from: 'submitted', to: 'corrections_required', actorKind: 'staff', actorId: staff.staffId, reason: 'again' } });
  const r3 = await up(d, T.g, T.e, T.key, syntheticPdf('same')); assert.equal((r3.r as { error?: string }).error, 'duplicate_document');
  assert.equal((await store.keys()).length, before, 'a refused duplicate leaves no blob behind');
});
test('concurrent uploads: of N simultaneous uploads from the same opened panel exactly ONE wins; losers leave no version and no orphan blob', async () => {
  const { d, store } = await world();
  const a = await asg(d, T.e, T.key); const ctx = ctxOf(T.g);
  const opens = await Promise.all(Array.from({ length: 6 }, () => openUpload(d, ctx, stu(T.e).portalId, T.e.permanentId, a.id)));
  const rs = await Promise.all(opens.map((o, i) => uploadDocument(d, ctx, stu(T.e).portalId, T.e.permanentId, a.id, o.ok ? o.token : '', { name: 'a.pdf', declaredMime: PDF, bytes: syntheticPdf('concurrent-' + i) })));
  assert.equal(rs.filter((r) => r.ok).length, 1, JSON.stringify(rs.map((r) => (r.ok ? 'ok' : r.error))));
  assert.equal((await d.repo.listDocumentVersions(F.SCHOOL_CEDAR, a.id)).length, 1);
  const known = new Set((await d.repo.listSchoolDocumentVersions(F.SCHOOL_CEDAR)).map((v) => v.storageKey)); assert.deepEqual((await store.keys()).filter((k) => !known.has(k)), [], 'compensation removed every losing blob');
  const ev = await d.repo.listHistory(F.SCHOOL_CEDAR, a.id); assert.equal(ev.filter((h) => h.event === 'submit').length, 1);
});
test('concurrent uploads sharing ONE token: one version, replays reported', async () => {
  const { d } = await world(); const a = await asg(d, T.e, T.key); const o = await openUpload(d, ctxOf(T.g), stu(T.e).portalId, T.e.permanentId, a.id); assert.ok(o.ok); if (!o.ok) return;
  const rs = await Promise.all(Array.from({ length: 5 }, () => uploadDocument(d, ctxOf(T.g), stu(T.e).portalId, T.e.permanentId, a.id, o.token, { name: 'a.pdf', declaredMime: PDF, bytes: syntheticPdf('one') })));
  assert.ok(rs.every((r) => r.ok), JSON.stringify(rs)); assert.equal((await d.repo.listDocumentVersions(F.SCHOOL_CEDAR, a.id)).length, 1);
});
test('a stale panel (someone uploaded since it was opened) is refused rather than silently stacking versions', async () => {
  const { d } = await world(); const a = await asg(d, T.e, T.key); const o = await openUpload(d, ctxOf(T.g), stu(T.e).portalId, T.e.permanentId, a.id); assert.ok(o.ok); if (!o.ok) return;
  await up(d, T.g, T.e, T.key, syntheticPdf('first'));
  const r = await uploadDocument(d, ctxOf(T.g), stu(T.e).portalId, T.e.permanentId, a.id, o.token, { name: 'a.pdf', declaredMime: PDF, bytes: syntheticPdf('second') });
  assert.equal((r as { error: string }).error, 'stale_form');
});
// ---------------------------------------------------------------------------------------------------------------- quarantine and scanning
test('QUARANTINE: an infected upload is kept as evidence, never released, never reaches staff review, never approvable', async () => {
  const { d } = await world({ scanner: new TestDoubleScanner('clean') });
  const { a, r } = await up(d, T.g, T.e, T.key, syntheticPdf('x', ` ${EICAR}`));
  assert.deepEqual([r.ok, (r as { error?: string }).error], [false, 'file_quarantined']);
  assert.equal((await d.repo.getAssignment(F.SCHOOL_CEDAR, a.id))!.state, 'not_started', 'no review item is created');
  const v = await latest(d, a.id); const data = (await staffDocumentData(d, SC, a.id))!; const view = data.versions.at(-1)!;
  assert.equal(view.status.scan, 'infected'); assert.equal(view.status.review, 'security_rejected'); assert.equal(view.releasable, false);
  assert.equal(((await staffDocumentAct(d, SC, a.id, 'approve', { versionId: v.id })) as { error: string }).error, 'document_not_released');
  assert.equal((await issueDownloadUrl(d, { kind: 'staff', ...SC }, v.id) as { error: string }).error, 'document_not_released');
  assert.equal((await d.store.get(v.storageKey))?.length, v.sizeBytes, 'bytes are preserved for incident review');
});
test('NOT SCANNED is never reported as scanned: default scanner returns not_configured; hold policy blocks release, explicit opt-in allows staff review', async () => {
  const hold = await world({ scanner: new NotConfiguredScanner(), unscanned: 'hold' });
  const { a } = await up(hold.d, T.g, T.e, T.key, syntheticPdf());
  const v = await latest(hold.d, a.id); const view = (await staffDocumentData(hold.d, SC, a.id))!.versions[0];
  assert.deepEqual([view.status.scan, view.status.scanEngine, view.releasable], ['not_configured', 'none', false]);
  await staffDocumentAct(hold.d, SC, a.id, 'begin_review');
  assert.equal(((await staffDocumentAct(hold.d, SC, a.id, 'approve', { versionId: v.id })) as { error: string }).error, 'document_not_released');
  assert.equal((await redeemDownload(hold.d, ((await issueDownloadUrl(hold.d, { kind: 'staff', ...SC }, v.id)) as { token?: string }).token)).ok, false);
  const open = await world({ unscanned: 'allow_staff_review' }); const x = await up(open.d, T.g, T.e, T.key, syntheticPdf());
  assert.equal((await staffDocumentData(open.d, SC, x.a.id))!.versions[0].releasable, true);
});
test('scanner outage: a failing or throwing scanner holds the file (recorded as failed) until a clean result arrives; never auto-clean', async () => {
  for (const mode of ['fail', 'throw'] as const) {
    const { d } = await world({ scanner: new TestDoubleScanner(mode), unscanned: 'allow_staff_review' });
    const { a, r } = await up(d, T.g, T.e, T.key, syntheticPdf()); assert.equal(r.ok, true, mode);
    const v = await latest(d, a.id); assert.equal((await staffDocumentData(d, SC, a.id))!.versions[0].status.scan, 'failed');
    await staffDocumentAct(d, SC, a.id, 'begin_review');
    assert.equal(((await staffDocumentAct(d, SC, a.id, 'approve', { versionId: v.id })) as { error: string }).error, 'document_not_released');
    await recordScanResult(d, F.SCHOOL_CEDAR, v.id, { status: 'clean', engine: 'test-double (NOT a real malware scanner)' });
    assert.equal((await staffDocumentAct(d, SC, a.id, 'approve', { versionId: v.id })).ok, true, 'after a clean result the same reviewer can approve');
  }
});
test('a LATE infected result sends an in-review document back (system actor, parent-visible reason) and cannot complete or waive anything', async () => {
  const { d } = await world(); const { a } = await up(d, T.g, T.e, T.key, syntheticPdf()); const v = await latest(d, a.id);
  await staffDocumentAct(d, SC, a.id, 'begin_review');
  const x = await recordScanResult(d, F.SCHOOL_CEDAR, v.id, { status: 'infected', engine: 'late-scan' }); assert.deepEqual([x.ok, x.ok && x.state], [true, 'corrections_required']);
  const h = await d.repo.listHistory(F.SCHOOL_CEDAR, a.id); const last = h.at(-1)!; assert.deepEqual([last.event, last.actorKind], ['security_reject', 'system']); assert.match(last.reason ?? '', /security check/);
  const o = await openUpload(d, ctxOf(T.g), stu(T.e).portalId, T.e.permanentId, a.id); assert.ok(o.ok && o.correctionNote?.includes('security check') && o.canUpload);
  const r2 = await up(d, T.g, T.e, T.key, syntheticPdf('replacement')); assert.equal(r2.r.ok, true, 'a replacement is possible');
  assert.equal((await d.repo.listDocumentVersions(F.SCHOOL_CEDAR, a.id)).length, 2, 'infected v1 retained');
});
test('an APPROVED document later found infected keeps its decision but is flagged for staff — the system never silently reverses an approval', async () => {
  const { d } = await world(); const { a } = await up(d, T.g, T.e, T.key, syntheticPdf()); const v = await latest(d, a.id);
  await staffDocumentAct(d, SC, a.id, 'begin_review'); await staffDocumentAct(d, SC, a.id, 'approve', { versionId: v.id });
  const x = await recordScanResult(d, F.SCHOOL_CEDAR, v.id, { status: 'infected', engine: 'late-scan' });
  assert.deepEqual([x.ok, x.ok && x.state, x.ok && x.needsStaffAttention], [true, 'completed', true]);
  assert.equal((await redeemDownload(d, ((await issueDownloadUrl(d, { kind: 'staff', ...SC }, v.id)) as { token?: string }).token)).ok, false, 'but the file is no longer releasable');
});
// ---------------------------------------------------------------------------------------------------------------- staff review, corrections, replacement, history
test('FULL LIFECYCLE: upload -> review -> corrections -> REPLACEMENT -> approval; every version and event is preserved; only the approved version satisfies', async () => {
  const { d } = await world(); const { a } = await up(d, T.g, T.e, T.key, syntheticPng(), 'v1.png', PNG); const v1 = await latest(d, a.id);
  assert.equal((await staffDocumentAct(d, SC, a.id, 'begin_review')).ok, true);
  const bad = await staffDocumentAct(d, SC, a.id, 'request_corrections', { versionId: v1.id }); assert.equal((bad as { error: string }).error, 'reason_required');
  assert.equal((await staffDocumentAct(d, SC, a.id, 'request_corrections', { versionId: v1.id, reason: 'Too dark to read.', internalNote: 'blurry' })).ok, true);
  assert.equal((await d.repo.getAssignment(F.SCHOOL_CEDAR, a.id))!.satisfiedByDocumentVersionId ?? null, null, 'a rejected document satisfies nothing');
  const o = await openUpload(d, ctxOf(T.g), stu(T.e).portalId, T.e.permanentId, a.id); assert.ok(o.ok && o.correctionNote === 'Too dark to read.' && o.state === 'corrections_required');
  assert.equal(JSON.stringify(o).includes('blurry'), false, 'internal staff note never reaches the guardian projection');
  const r2 = await up(d, T.g, T.e, T.key, syntheticJpeg(), 'v2.jpg', 'image/jpeg'); assert.equal(r2.r.ok, true); const v2 = await latest(d, a.id); assert.equal(v2.version, 2);
  await staffDocumentAct(d, SC, a.id, 'begin_review');
  assert.equal(((await staffDocumentAct(d, SC, a.id, 'approve', { versionId: v1.id })) as { error: string }).error, 'stale_version', 'a decision is bound to the version the reviewer saw');
  assert.equal(((await staffDocumentAct(d, SC, a.id, 'approve', {})) as { error: string }).error, 'stale_version');
  assert.equal((await staffDocumentAct(d, SC, a.id, 'approve', { versionId: v2.id })).ok, true);
  const done = (await d.repo.getAssignment(F.SCHOOL_CEDAR, a.id))!; assert.deepEqual([done.state, done.satisfiedByDocumentVersionId], ['completed', v2.id]);
  const data = (await staffDocumentData(d, SC, a.id))!;
  assert.deepEqual(data.versions.map((v) => [v.version.version, v.status.superseded, v.status.review]), [[1, true, 'correction_requested'], [2, false, 'approved']]);
  assert.ok((await d.store.get(v1.storageKey)) && (await d.store.get(v2.storageKey)), 'both files are still stored');
  const types = data.events.map((e) => e.type); for (const t of ['uploaded', 'scan_recorded', 'superseded', 'correction_requested', 'approved']) assert.ok(types.includes(t as never), t);
  assert.deepEqual(data.history.map((h) => h.event), ['submit', 'begin_review', 'request_corrections', 'submit', 'begin_review', 'approve']);
  assert.equal(data.notes.length >= 1, true);
});
test('after approval a guardian cannot replace; staff reopen (reason required) allows a NEW version and the old approval stays in history', async () => {
  const { d } = await world(); const { a } = await up(d, T.g, T.e, T.key, syntheticPdf('one')); const v1 = await latest(d, a.id);
  await staffDocumentAct(d, SC, a.id, 'begin_review'); await staffDocumentAct(d, SC, a.id, 'approve', { versionId: v1.id });
  assert.equal(((await up(d, T.g, T.e, T.key, syntheticPdf('two'))).r as { error: string }).error, 'illegal_from_state');
  assert.equal(((await staffDocumentAct(d, SC, a.id, 'reopen')) as { error: string }).error, 'reason_required');
  assert.equal((await staffDocumentAct(d, SC, a.id, 'reopen', { reason: 'Record expired' })).ok, true);
  assert.equal((await d.repo.getAssignment(F.SCHOOL_CEDAR, a.id))!.satisfiedByDocumentVersionId ?? null, null);
  assert.equal((await up(d, T.g, T.e, T.key, syntheticPdf('three'))).r.ok, true); assert.equal((await d.repo.listDocumentVersions(F.SCHOOL_CEDAR, a.id)).length, 2);
  assert.equal((await staffDocumentData(d, SC, a.id))!.events.filter((e) => e.type === 'approved').length, 1, 'the earlier approval is still on record');
});
test('only staff of THIS school may review: guardians, other-school staff, unknown ids; the form-review path cannot approve documents', async () => {
  const { d } = await world(); const { a } = await up(d, T.g, T.e, T.key, syntheticPdf()); const v = await latest(d, a.id);
  for (const who of [{ schoolId: F.SCHOOL_CEDAR, staffId: T.g.parentId }, { schoolId: F.SCHOOL_CEDAR, staffId: 'staff-synthetic-1' }, { schoolId: F.SCHOOL_MAPLE, staffId: 'staff-synthetic-1' }, { schoolId: F.SCHOOL_CEDAR, staffId: 'nobody' }])
    for (const act of ['begin_review', 'approve', 'request_corrections', 'waive'] as const) assert.match((await staffDocumentAct(d, who, a.id, act, { versionId: v.id, reason: 'x' }) as { error: string }).error, /forbidden|not_found/, `${who.staffId}/${act}`);
  assert.equal(await staffDocumentData(d, { schoolId: F.SCHOOL_MAPLE, staffId: 'staff-synthetic-1' }, a.id), null);
  assert.match(((await staffDocumentAct(d, { schoolId: F.SCHOOL_MAPLE, staffId: 'staff-synthetic-1' }, a.id, 'approve', { versionId: v.id })) as { error: string }).error, /forbidden|not_found/);
  assert.equal((await staffAct(d, SC, a.id, 'approve')).ok, false); assert.equal(((await staffAct(d, SC, a.id, 'approve')) as { error: string }).error, 'document_review_required');
  assert.equal(((await staffAct(d, SC, a.id, 'request_corrections', 'x')) as { error: string }).error, 'document_review_required');
  assert.equal((await d.repo.getAssignment(F.SCHOOL_CEDAR, a.id))!.state, 'submitted', 'nothing changed');
});
test('staff may waive with a reason (guardians cannot); approval with no document, or of a form requirement, is refused', async () => {
  const { d } = await world(); const a = await asg(d, T.e, 'other_documents');
  assert.equal(((await staffDocumentAct(d, SC, a.id, 'approve', {})) as { error: string }).error, 'no_document');
  assert.equal(((await staffDocumentAct(d, SC, a.id, 'waive', {})) as { error: string }).error, 'reason_required');
  assert.equal((await staffDocumentAct(d, SC, a.id, 'waive', { reason: 'Not applicable' })).ok, true);
  const form = await asg(d, F.E_LINH, 'health_transport_intake'); assert.equal(((await staffDocumentAct(d, SC, form.id, 'approve', {})) as { error: string }).error, 'not_a_document_requirement');
});
// ---------------------------------------------------------------------------------------------------------------- downloads
test('short-lived authorized download: bytes only via a signed token, content type from the DETECTED type, nosniff-safe name, audited', async () => {
  const { d } = await world(); const { a } = await up(d, T.g, T.e, T.key, syntheticPng(), '../../x<script>.png', PNG); const v = await latest(d, a.id);
  assert.equal(v.displayName, 'xscript.png');
  const iss = await issueDownloadUrl(d, { kind: 'staff', ...SC }, v.id); assert.ok(iss.ok); if (!iss.ok) return; assert.equal(iss.expiresInSec, 120);
  const out = await redeemDownload(d, iss.token); assert.ok(out.ok); if (!out.ok) return;
  assert.deepEqual([out.contentType, out.fileName, out.bytes.length], ['image/png', 'xscript.png', v.sizeBytes]);
  const ev = (await d.repo.listDocumentEvents(F.SCHOOL_CEDAR, a.id)).map((e) => `${e.type}:${e.actorKind}`); assert.ok(ev.includes('url_issued:staff') && ev.includes('viewed:staff'));
  const g = await issueDownloadUrl(d, { kind: 'guardian', schoolId: F.SCHOOL_CEDAR, parentId: T.g.parentId }, v.id); assert.equal(g.ok, true, 'the family may see its own upload');
});
test('EXPIRED download authorization: refused after the ttl (default 2 min, max 5 min even if more is requested)', async () => {
  const { d } = await world(); const { a } = await up(d, T.g, T.e, T.key, syntheticPdf()); const v = await latest(d, a.id);
  const t1 = (await issueDownloadUrl(d, { kind: 'staff', ...SC }, v.id)) as { token: string }; const t2 = (await issueDownloadUrl(d, { kind: 'staff', ...SC }, v.id, 86_400_000)) as { token: string; expiresInSec: number };
  assert.equal(t2.expiresInSec, 300);
  clock = new Date(NOW.getTime() + 119_000); assert.equal((await redeemDownload(d, t1.token)).ok, true);
  clock = new Date(NOW.getTime() + 121_000); assert.deepEqual(await redeemDownload(d, t1.token), { ok: false, error: 'token_expired' });
  clock = new Date(NOW.getTime() + 299_000); assert.equal((await redeemDownload(d, t2.token)).ok, true);
  clock = new Date(NOW.getTime() + 301_000); assert.deepEqual(await redeemDownload(d, t2.token), { ok: false, error: 'token_expired' });
});
test('FORGED document references, cross-student and cross-school access are all "not found"', async () => {
  const { d } = await world(); const { a } = await up(d, T.g, T.e, T.key, syntheticPdf()); const v = await latest(d, a.id);
  const ines = await latest(d, (await asg(d, F.E_INES, 'birth_certificate')).id);
  const G = (g: F.FxGuardian) => ({ kind: 'guardian' as const, schoolId: g.schoolId, parentId: g.parentId });
  for (const [p, id, why] of [
    [{ kind: 'staff' as const, ...SC }, '00000000-0000-4000-8000-000000000001', 'unknown id'], [{ kind: 'staff' as const, ...SC }, 'not-a-uuid', 'malformed id'],
    [G(F.PAULA), v.id, 'other family (Tomas) — cross-student'], [G(F.RAUL), (await latest(d, (await asg(d, F.E_LINH, 'birth_certificate')).id)).id, 'other family — cross-student'],
    [G(F.ANA), v.id, 'guardian of another SCHOOL'], [G(F.REVA), ines.id, 'revoked guardian'],
    [{ kind: 'staff' as const, schoolId: F.SCHOOL_MAPLE, staffId: 'staff-synthetic-1' }, v.id, 'staff of another school'], [{ kind: 'staff' as const, schoolId: F.SCHOOL_CEDAR, staffId: 'staff-synthetic-1' }, v.id, 'staff id from another school claiming this one'],
    [{ kind: 'staff' as const, schoolId: F.SCHOOL_CEDAR, staffId: T.g.parentId }, v.id, 'a guardian id presented as staff'],
  ] as const) assert.deepEqual(await issueDownloadUrl(d, p, id), { ok: false, error: 'not_found' }, why);
  const good = (await issueDownloadUrl(d, { kind: 'staff', ...SC }, v.id)) as { token: string };
  const swapped = issueDownloadToken(d.tokenSecret, { v: ines.id, k: 'staff', p: SC.staffId, s: F.SCHOOL_MAPLE }, d.now().getTime());   // a validly signed token for the WRONG school
  assert.deepEqual(await redeemDownload(d, swapped), { ok: false, error: 'not_found' });
  assert.deepEqual(await redeemDownload(d, good.token.replace(/.$/, 'x')), { ok: false, error: 'bad_token' });
});
test('REVOKED guardian: a download URL issued before revocation stops working (authorization is re-checked on redemption)', async () => {
  const { repo, store } = await world();
  const rows = F.ACCESS_ROWS.map((r) => ({ ...r })); const d = s4Deps(repo, () => NOW, { store, port: createFixturePort({ students: F.STUDENTS, enrollments: F.ENROLLMENTS, guardians: F.GUARDIANS, accessRows: rows }, () => NOW) });
  const { a } = await up(d, T.g, T.e, T.key, syntheticPdf()); const v = await latest(d, a.id);
  const iss = (await issueDownloadUrl(d, { kind: 'guardian', schoolId: T.g.schoolId, parentId: T.g.parentId }, v.id)) as { token: string };
  rows.find((r) => r.parentId === T.g.parentId && r.studentId === stu(T.e).portalId)!.status = 'revoked';
  assert.deepEqual(await redeemDownload(d, iss.token), { ok: false, error: 'not_found' });
});
test('medical documents need view_medical: a view-only co-guardian can see a birth certificate but NOT an immunization record', async () => {
  const { d } = await world(); const S = { kind: 'guardian' as const, schoolId: F.SCHOOL_CEDAR, parentId: F.SIMON.parentId };
  const birth = await latest(d, (await asg(d, F.E_LINH, 'birth_certificate')).id), imm = await latest(d, (await asg(d, F.E_LINH, 'immunization_record')).id);
  assert.equal((await issueDownloadUrl(d, S, birth.id)).ok, true); assert.deepEqual(await issueDownloadUrl(d, S, imm.id), { ok: false, error: 'not_found' });
});
test('audit: no bytes without an audit row — if the "viewed" event cannot be recorded, the download is refused', async () => {
  const { d, repo } = await world(); const { a } = await up(d, T.g, T.e, T.key, syntheticPdf()); const v = await latest(d, a.id);
  const tok = (await issueDownloadUrl(d, { kind: 'staff', ...SC }, v.id)) as { token: string };
  const orig = repo.recordDocument.bind(repo); repo.recordDocument = async () => ({ ok: false, reason: 'conflict' });
  try { assert.deepEqual(await redeemDownload(d, tok.token), { ok: false, error: 'conflict' }); } finally { repo.recordDocument = orig; }
});
// ---------------------------------------------------------------------------------------------------------------- atomicity / recovery
test('ATOMIC: if the commit fails, no version, no state change and no blob remain (compensation); a storage outage commits nothing', async () => {
  const { d, repo, store } = await world(); const a = await asg(d, T.e, T.key);
  const orig = repo.commit.bind(repo); repo.commit = async (_op: CommitOp) => ({ ok: false, reason: 'conflict' });
  try { const r = await up(d, T.g, T.e, T.key, syntheticPdf('commit-fails')); assert.equal((r.r as { error?: string }).error, 'conflict'); } finally { repo.commit = orig; }
  assert.equal((await d.repo.getAssignment(F.SCHOOL_CEDAR, a.id))!.state, 'not_started'); assert.equal((await d.repo.listDocumentVersions(F.SCHOOL_CEDAR, a.id)).length, 0);
  assert.deepEqual(await findOrphanBlobs(d, [F.SCHOOL_CEDAR, F.SCHOOL_MAPLE, F.SCHOOL_HARBOR]), []);
  store.failNextPut = true; const o = await up(d, T.g, T.e, T.key, syntheticPdf('outage')); assert.equal((o.r as { error?: string }).error, 'storage_unavailable');
  assert.equal((await d.repo.listDocumentVersions(F.SCHOOL_CEDAR, a.id)).length, 0); assert.equal((await up(d, T.g, T.e, T.key, syntheticPdf('retry'))).r.ok, true, 'the same requirement is usable after the outage');
});
test('RECOVERABLE: a crash between "store" and "commit" leaves an orphan blob that the reconciler finds (and nothing in the database)', async () => {
  const { d, store } = await world(); const { newStorageKey } = await import('../file-validate.ts');
  const key = newStorageKey(); await store.put(key, syntheticPdf('crashed-before-commit'));
  assert.deepEqual(await findOrphanBlobs(d, [F.SCHOOL_CEDAR, F.SCHOOL_MAPLE, F.SCHOOL_HARBOR]), [key]);
  await (await import('../actions.ts')).findOrphanBlobs(d, [F.SCHOOL_CEDAR]);
  assert.equal((await d.repo.listSchoolDocumentVersions(F.SCHOOL_CEDAR)).some((v) => v.storageKey === key), false);
});
test('a quarantined/rejected record write is atomic too: a duplicate (assignment, version) is refused without events', async () => {
  const { d, repo } = await world(); const { a } = await up(d, T.g, T.e, T.key, syntheticPdf()); const v = await latest(d, a.id);
  const before = (await repo.listDocumentEvents(F.SCHOOL_CEDAR, a.id)).length;
  const dup: DocumentOp = { schoolId: F.SCHOOL_CEDAR, version: { ...v, id: '11111111-1111-4111-8111-111111111111', storageKey: 'a'.repeat(32), idempotencyKey: 'other-key-12345' }, events: [{ id: 'e1', schoolId: F.SCHOOL_CEDAR, assignmentId: a.id, versionId: v.id, at: '', type: 'uploaded', actorKind: 'guardian', actorId: 'x', detail: {} }] };
  assert.equal((await repo.recordDocument(dup)).ok, false); assert.equal((await repo.listDocumentEvents(F.SCHOOL_CEDAR, a.id)).length, before);
});
// ---------------------------------------------------------------------------------------------------------------- boundaries
test('documents never touch native Growth Suite objects or contact fields, and no public URL exists for stored bytes', () => {
  const dir = new URL('..', import.meta.url); const files = readdirSync(dir).filter((f) => f.endsWith('.ts'));
  for (const f of files) { const src = readFileSync(new URL(f, dir), 'utf8'); assert.equal(/votel\/(client|submit|sync)|ghl|custom_|supabase.*storage|createSignedUrl|getPublicUrl/i.test(src), false, `${f} must not reference native writes, GHL or hosted storage`); }
  assert.equal(readFileSync(new URL('../storage.ts', import.meta.url), 'utf8').includes('https://'), false);
});
test('unverified external evidence cannot satisfy a document requirement (policy: staff review only)', async () => {
  const { d } = await world(); const a = await asg(d, T.e, T.key);
  const r = await ingestEvidence(d, F.SCHOOL_CEDAR, a.id, { type: 'other_verified', ref: 'claim-1', verifiedAt: NOW.toISOString(), source: 'system' });
  assert.deepEqual([r.ok, (r as { error?: string }).error], [false, 'policy_mismatch']); assert.equal((await d.repo.getAssignment(F.SCHOOL_CEDAR, a.id))!.state, 'not_started');
});
