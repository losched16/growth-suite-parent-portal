// S4 Task 5: enrollment progress integrity. Nothing short of staff approval / verified system evidence / a reasoned waiver satisfies;
// eligibility is a read-only signal and never confirms an enrollment or touches native lifecycle status.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSyntheticRequirements } from '../../school-data/fixtures/seed-requirements.ts';
import { seedCedar } from '../../school-data/fixtures/seed-s4.ts';
import * as F from '../../school-data/fixtures/synthetic-schools.ts';
import { confirmationEligibility, summarize, viewAssignments } from '../progress.ts';
import { ingestEvidence, staffAct } from '../actions.ts';
import { staffDocumentAct, uploadDocument, openUpload, type DocDeps } from '../../enrollment-documents/actions.ts';
import { syntheticPdf } from '../../enrollment-documents/testing.ts';

const NOW = new Date('2026-09-01T12:00:00Z');
const SC = { schoolId: F.SCHOOL_CEDAR, staffId: 'staff-synthetic-3' };
async function world() { const repo = await buildSyntheticRequirements(NOW); const { deps } = await seedCedar(repo, NOW); return deps as DocDeps; }
const elig = async (d: DocDeps, e: F.FxEnrollment) => confirmationEligibility(viewAssignments(await d.repo.listAssignments(F.SCHOOL_CEDAR, e.objectId), NOW));
const asg = async (d: DocDeps, e: F.FxEnrollment, k: string) => (await d.repo.listAssignments(F.SCHOOL_CEDAR, e.objectId)).find((a) => a.requirementKey === k)!;
const stuId = (e: F.FxEnrollment) => F.STUDENTS.find((s) => s.objectId === e.studentObjectId)!.portalId;
async function upload(d: DocDeps, e: F.FxEnrollment, k: string, g = F.RAUL, seed = 'x') {
  const a = await asg(d, e, k); const ctx = { schoolId: g.schoolId, parentId: g.parentId };
  const o = await openUpload(d, ctx, stuId(e), e.permanentId, a.id); assert.ok(o.ok);
  return uploadDocument(d, ctx, stuId(e), e.permanentId, a.id, o.ok ? o.token : '', { name: 'a.pdf', declaredMime: 'application/pdf', bytes: syntheticPdf(seed) });
}
const proof = (ref: string, source: 'system' | 'staff' = 'system') => ({ type: 'payment_provider' as const, ref, verifiedAt: NOW.toISOString(), source });
const T = F.E_TOMAS;

test('an upload does NOT auto-satisfy a staff-review requirement', async () => {
  const d = await world(); const r = await upload(d, T, 'immunization_record'); assert.equal(r.ok && r.state, 'submitted');
  const a = await asg(d, T, 'immunization_record'); assert.equal(a.state, 'submitted');
  const v = viewAssignments([a], NOW)[0]; assert.equal(v.satisfied, false);
  assert.ok((await elig(d, T)).inReview.includes('immunization_record'));
});
test('a rejected (corrections-requested) document does not satisfy; a quarantined one never even enters review', async () => {
  const d = await world(); await upload(d, T, 'immunization_record'); const a = await asg(d, T, 'immunization_record');
  const v = (await d.repo.listDocumentVersions(F.SCHOOL_CEDAR, a.id)).at(-1)!;
  await staffDocumentAct(d, SC, a.id, 'begin_review'); await staffDocumentAct(d, SC, a.id, 'request_corrections', { versionId: v.id, reason: 'Unreadable' });
  assert.ok((await elig(d, T)).correctionsRequired.includes('immunization_record')); assert.equal((await asg(d, T, 'immunization_record')).satisfiedByDocumentVersionId ?? null, null);
  const wren = await asg(d, F.E_WREN, 'birth_certificate'); assert.ok(!['completed', 'submitted', 'under_review'].includes(wren.state));
  assert.ok(!(await elig(d, F.E_WREN)).eligible);
});
test('an unverified external evidence event never satisfies (staff-asserted, wrong type, replayed, or against a document requirement)', async () => {
  const d = await world(); const pay = await asg(d, T, 'registration_fee'); const imm = await asg(d, T, 'immunization_record');
  assert.equal(((await ingestEvidence(d, F.SCHOOL_CEDAR, pay.id, proof('p1', 'staff'))) as { error: string }).error, 'evidence_not_system_verified');
  assert.equal(((await ingestEvidence(d, F.SCHOOL_CEDAR, pay.id, { ...proof('p2'), type: 'contract_provider' })) as { error: string }).error, 'evidence_type_mismatch');
  assert.equal((await ingestEvidence(d, F.SCHOOL_CEDAR, imm.id, proof('p3'))).ok, false);
  assert.equal((await asg(d, T, 'registration_fee')).state, 'not_started');
  assert.equal((await ingestEvidence(d, F.SCHOOL_CEDAR, pay.id, proof('p4'))).ok, true);
  assert.equal(((await ingestEvidence(d, F.SCHOOL_CEDAR, (await asg(d, F.E_MINH, 'registration_fee')).id, proof('p4'))) as { error: string }).error, 'evidence_already_used', 'one proof confirms one requirement');
});
test('an approved document updates progress; previous evidence stays accessible to staff', async () => {
  const d = await world(); await upload(d, T, 'immunization_record', F.RAUL, 'one'); const a = await asg(d, T, 'immunization_record');
  const v1 = (await d.repo.listDocumentVersions(F.SCHOOL_CEDAR, a.id)).at(-1)!;
  await staffDocumentAct(d, SC, a.id, 'begin_review'); await staffDocumentAct(d, SC, a.id, 'request_corrections', { versionId: v1.id, reason: 'again' });
  await upload(d, T, 'immunization_record', F.RAUL, 'two'); const v2 = (await d.repo.listDocumentVersions(F.SCHOOL_CEDAR, a.id)).at(-1)!;
  await staffDocumentAct(d, SC, a.id, 'begin_review'); await staffDocumentAct(d, SC, a.id, 'approve', { versionId: v2.id });
  const p = summarize(viewAssignments(await d.repo.listAssignments(F.SCHOOL_CEDAR, T.objectId), NOW)); assert.equal(p.completed, 1);
  assert.equal((await d.repo.listDocumentVersions(F.SCHOOL_CEDAR, a.id)).length, 2); assert.ok(await d.store.get(v1.storageKey));
});
test('parents cannot approve their own documents, request corrections, reopen or waive (no guardian path exists to these actions)', async () => {
  const d = await world(); await upload(d, T, 'immunization_record'); const a = await asg(d, T, 'immunization_record'); const v = (await d.repo.listDocumentVersions(F.SCHOOL_CEDAR, a.id)).at(-1)!;
  const parent = { schoolId: F.SCHOOL_CEDAR, staffId: F.RAUL.parentId };
  for (const act of ['begin_review', 'approve', 'request_corrections', 'waive', 'reopen'] as const) {
    const r = await staffDocumentAct(d, parent, a.id, act, { versionId: v.id, reason: 'x' }); assert.equal(r.ok, false, act);
    assert.equal((await staffAct(d, parent, a.id, act === 'waive' ? 'waive' : 'approve', 'x')).ok, false, `form-path ${act}`);
  }
  assert.equal((await asg(d, T, 'immunization_record')).state, 'submitted');
});
test('ELIGIBILITY: all required items must be satisfied — an unpaid fee blocks Minh even with every document approved', async () => {
  const d = await world(); const m = await elig(d, F.E_MINH);
  assert.equal(m.eligible, false); assert.deepEqual(m.outstandingRequired, ['registration_fee']);
  await ingestEvidence(d, F.SCHOOL_CEDAR, (await asg(d, F.E_MINH, 'registration_fee')).id, proof('minh-fee'));
  assert.deepEqual(await elig(d, F.E_MINH), { eligible: true, outstandingRequired: [], inReview: [], correctionsRequired: [] });
});
test('ELIGIBILITY: waived optional/required items count only when waived with a reason; optional outstanding never blocks', async () => {
  const d = await world(); const e = await elig(d, F.E_MINH); assert.ok(!e.outstandingRequired.includes('medication_authorization'), 'optional not required');
  const p = summarize(viewAssignments(await d.repo.listAssignments(F.SCHOOL_CEDAR, F.E_MINH.objectId), NOW)); assert.ok(p.optionalOutstanding >= 1 && p.waived >= 1);
});
test('eligibility is READ-ONLY: it never confirms an Enrollment or changes native Student/Enrollment status', async () => {
  const d = await world(); const before = JSON.stringify(F.ENROLLMENTS.map((e) => [e.objectId, e.status])) + JSON.stringify(F.STUDENTS.map((s) => [s.objectId, (s as { status?: string }).status]));
  await ingestEvidence(d, F.SCHOOL_CEDAR, (await asg(d, F.E_MINH, 'registration_fee')).id, proof('minh-fee-2'));
  assert.equal((await elig(d, F.E_MINH)).eligible, true);
  assert.equal(JSON.stringify(F.ENROLLMENTS.map((e) => [e.objectId, e.status])) + JSON.stringify(F.STUDENTS.map((s) => [s.objectId, (s as { status?: string }).status])), before);
  assert.equal(F.E_MINH.status, 'Re-enrolling', 'still not confirmed: confirmation stays a deliberate staff action in Growth Suite');
});
test('concurrent uploads and approval races leave exactly one consistent state', async () => {
  const d = await world(); await upload(d, T, 'immunization_record'); const a = await asg(d, T, 'immunization_record'); const v = (await d.repo.listDocumentVersions(F.SCHOOL_CEDAR, a.id)).at(-1)!;
  await staffDocumentAct(d, SC, a.id, 'begin_review');
  const rs = await Promise.all([staffDocumentAct(d, SC, a.id, 'approve', { versionId: v.id }), staffDocumentAct(d, SC, a.id, 'request_corrections', { versionId: v.id, reason: 'race' }), staffDocumentAct(d, SC, a.id, 'approve', { versionId: v.id })]);
  assert.equal(rs.filter((r) => r.ok).length, 1, 'exactly one decision wins');
  const fin = await asg(d, T, 'immunization_record'); assert.ok(['completed', 'corrections_required'].includes(fin.state));
  assert.equal(fin.state === 'completed', fin.satisfiedByDocumentVersionId === v.id);
});
