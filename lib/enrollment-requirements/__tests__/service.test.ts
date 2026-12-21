import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadChildren, loadEnrollmentView, pickCurrent } from '../service.ts';
import { materializeAssignments } from '../materialize.ts';
import { InMemoryRequirementRepo } from '../repo.ts';
import { transitionAssignment } from '../transition.ts';
import { createFixturePort } from '../../school-data/fixture-adapter.ts';
import { buildSyntheticRequirements, STAFF, SYSTEM } from '../../school-data/fixtures/seed-requirements.ts';
import * as F from '../../school-data/fixtures/synthetic-schools.ts';
import { SchoolDataError, type SchoolDataPort } from '../../school-data/port.ts';

const NOW = new Date('2026-09-01T12:00:00Z');
const fx = { students: F.STUDENTS, enrollments: F.ENROLLMENTS, guardians: F.GUARDIANS, accessRows: F.ACCESS_ROWS };
const port = createFixturePort(fx, () => NOW);
const ctx = (g: F.FxGuardian) => ({ schoolId: g.schoolId, parentId: g.parentId });
const repoP = buildSyntheticRequirements(NOW);
const view = async (g: F.FxGuardian, s: F.FxStudent, enr?: F.FxEnrollment) => loadEnrollmentView({ port, repo: await repoP, now: NOW }, ctx(g), s.portalId, enr?.permanentId ?? null);
const keys = (r: Awaited<ReturnType<typeof view>>) => (r.status === 'ok' ? r.requirements.map((v) => v.assignment.requirementKey).sort() : []);
const state = (r: Awaited<ReturnType<typeof view>>, k: string) => (r.status === 'ok' ? r.requirements.find((v) => v.assignment.requirementKey === k)!.assignment.state : null);

test('children page data: Ana sees two kids with current-year enrollment; Uma sees the empty state', async () => {
  const r = await loadChildren(port, ctx(F.ANA));
  assert.equal(r.status, 'ok'); if (r.status !== 'ok') return;
  assert.deepEqual(r.children.map((c) => c.student.firstName).sort(), ['Mateo', 'Sofia']);
  const sofia = r.children.find((c) => c.student.firstName === 'Sofia')!;
  assert.ok(sofia.enrollments.status === 'ok' && sofia.enrollments.count === 2 && sofia.enrollments.current?.academicYear === '2026-2027');
  assert.deepEqual(await loadChildren(port, ctx(F.UMA)), { status: 'empty' });
});

test('siblings have DIFFERENT requirements (new vs returning, grade-targeted)', async () => {
  const mateo = await view(F.ANA, F.MATEO), sofia = await view(F.ANA, F.SOFIA);
  assert.deepEqual(keys(mateo), ['application_fee', 'deposit', 'emergency_contact', 'enrollment_agreement', 'fa_application', 'handbook_ack', 'immunization_records', 'media_release', 'student_health', 'tuition_setup']);
  assert.deepEqual(keys(sofia), ['deposit', 'emergency_contact', 'enrollment_agreement', 'fa_application', 'grade_placement_verification', 'handbook_ack', 'media_release', 'reenrollment_contract', 'student_health', 'tuition_setup']);
  assert.ok(!keys(sofia).includes('application_fee') && !keys(mateo).includes('reenrollment_contract'));
});

test('one student, multiple academic-year enrollments: selection works, years are isolated', async () => {
  const cur = await view(F.ANA, F.SOFIA);                                  // default = latest year
  assert.ok(cur.status === 'ok' && cur.selected.academicYear === '2026-2027' && cur.enrollments.length === 2);
  const prior = await view(F.ANA, F.SOFIA, F.E_SOFIA_PRIOR);
  assert.ok(prior.status === 'ok' && prior.selected.academicYear === '2025-2026');
  assert.deepEqual(keys(prior), ['emergency_contact', 'enrollment_agreement']);
  assert.ok(prior.status === 'ok' && prior.progress.allRequiredSatisfied && prior.progress.percent === 100);
});

test('returning vs new student carry the right type, and facts drive requirements', async () => {
  const m = await view(F.ANA, F.MATEO), s = await view(F.ANA, F.SOFIA);
  assert.ok(m.status === 'ok' && m.selected.enrollmentType === 'new' && s.status === 'ok' && s.selected.enrollmentType === 'returning');
  assert.ok(s.status === 'ok' && s.selected.priorEnrollmentObjectId === F.E_SOFIA_PRIOR.objectId);
});

test('enrollment with completed AND outstanding requirements; every state shown correctly', async () => {
  const m = await view(F.ANA, F.MATEO);
  assert.equal(state(m, 'emergency_contact'), 'not_started'); assert.equal(state(m, 'enrollment_agreement'), 'under_review');
  assert.equal(state(m, 'immunization_records'), 'corrections_required'); assert.equal(state(m, 'application_fee'), 'completed'); assert.equal(state(m, 'handbook_ack'), 'not_started');
  assert.ok(m.status === 'ok');
  if (m.status === 'ok') {
    assert.equal(m.progress.completed, 1); assert.equal(m.progress.inReview, 1); assert.equal(m.progress.correctionsRequired, 1); assert.equal(m.progress.allRequiredSatisfied, false);
    assert.equal(m.progress.overdue, 1);                                   // immunization due 5 days ago
    assert.deepEqual(m.requirements.find((v) => v.assignment.requirementKey === 'tuition_setup')!.blockedBy, ['enrollment_agreement']);
    assert.equal(m.requirements.find((v) => v.assignment.requirementKey === 'fa_application')!.assignment.template.required, false);
  }
  const s = await view(F.ANA, F.SOFIA);
  assert.deepEqual(['enrollment_agreement', 'student_health', 'emergency_contact', 'reenrollment_contract', 'deposit', 'grade_placement_verification'].map((k) => state(s, k)), ['completed', 'submitted', 'completed', 'completed', 'waived', 'expired']);
});

test('versioning: Noah stays on packet v1 after v2 is published; individual exception removes the deposit', async () => {
  const noah = await view(F.CARLA, F.NOAH);
  assert.ok(noah.status === 'ok' && noah.packetVersion === 1);
  assert.ok(!keys(noah).includes('deposit') && !keys(noah).includes('media_release') && !keys(noah).includes('grade_placement_verification'));
  assert.equal((await repoP).packets.filter((p) => p.schoolId === F.SCHOOL_MAPLE && p.academicYear === '2026-2027').map((p) => `${p.version}:${p.status}`).join(), '1:retired,2:published');
  const hand = noah.status === 'ok' ? noah.requirements.find((v) => v.assignment.requirementKey === 'handbook_ack')!.assignment.template.title : '';
  assert.match(hand, /2025 edition/);                                      // frozen snapshot of the v1 wording
  const sofia = await view(F.ANA, F.SOFIA);
  assert.ok(sofia.status === 'ok' && sofia.packetVersion === 2);
});

test('re-materializing is idempotent and refuses to mix packet versions on one enrollment', async () => {
  const repo = await repoP; const before = (await repo.listAssignments(F.SCHOOL_MAPLE, F.E_NOAH.objectId)).length;
  const v2 = await repo.getPublishedPacket(F.SCHOOL_MAPLE, '2026-2027');
  const base = { facts: { schoolId: F.SCHOOL_MAPLE, studentObjectId: F.NOAH.objectId, enrollmentObjectId: F.E_NOAH.objectId, academicYear: '2026-2027', program: 'Elementary', grade: '1', enrollmentType: 'returning' as const }, studentPermanentId: F.NOAH.permanentId, enrollmentPermanentId: F.E_NOAH.permanentId, now: NOW.toISOString() };
  const r = await materializeAssignments(repo, { ...base, packet: v2! });
  assert.deepEqual(r, { created: 0, issues: [{ code: 'enrollment_pinned_to_other_version', detail: '1' }] });
  assert.equal((await repo.listAssignments(F.SCHOOL_MAPLE, F.E_NOAH.objectId)).length, before);
  const v1 = await repo.getPacketVersion(F.SCHOOL_MAPLE, '2026-2027', 1);
  assert.equal((await materializeAssignments(repo, { ...base, packet: v1! })).issues[0].code, 'packet_not_published');   // retired
});

test('unauthorized / other family / other school / unknown / invalid references all look like not_found', async () => {
  for (const r of [await view(F.UMA, F.MATEO), await view(F.UMA, F.NOAH), await view(F.OMAR, F.MATEO), await view(F.ANA, F.PRIYA), await view(F.BEN, F.SOFIA), await view(F.ANA, F.GHOST)])
    assert.deepEqual(r, { status: 'not_found' });
  const bogus = await loadEnrollmentView({ port, repo: await repoP, now: NOW }, ctx(F.ANA), '00000000-0000-4000-8000-000000000000');
  assert.deepEqual(bogus, { status: 'not_found' });
  // Sofia's enrollment id requested under Mateo (cross-student) and an orphan/invalid enrollment id: not_found
  assert.deepEqual(await view(F.ANA, F.MATEO, F.E_SOFIA), { status: 'not_found' });
  assert.deepEqual(await view(F.ANA, F.MATEO, F.E_ORPHAN), { status: 'not_found' });
  assert.deepEqual(await view(F.OMAR, F.PRIYA, F.E_MATEO), { status: 'not_found' });
});

test('student with no enrollments, adapter without enrollment support, and adapter failure', async () => {
  const noEnr = createFixturePort({ ...fx, enrollments: [] }, () => NOW);
  const r = await loadEnrollmentView({ port: noEnr, repo: new InMemoryRequirementRepo(), now: NOW }, ctx(F.ANA), F.MATEO.portalId);
  assert.equal(r.status, 'no_enrollments');
  const unsupported: SchoolDataPort = { ...port, async listEnrollments() { throw new SchoolDataError('not_supported'); } };
  assert.deepEqual(await loadEnrollmentView({ port: unsupported, repo: await repoP, now: NOW }, ctx(F.ANA), F.MATEO.portalId), { status: 'not_supported' });
  const kids = await loadChildren(unsupported, ctx(F.ANA)); assert.ok(kids.status === 'ok' && kids.children.every((c) => c.enrollments.status === 'not_supported'));
  const broken: SchoolDataPort = { ...port, async listStudentsForGuardian() { throw new Error('boom'); }, async getStudent() { throw new Error('boom'); } };
  assert.deepEqual(await loadChildren(broken, ctx(F.ANA)), { status: 'error', code: 'load_failed' });
  assert.deepEqual(await loadEnrollmentView({ port: broken, repo: await repoP, now: NOW }, ctx(F.ANA), 'x'), { status: 'error', code: 'load_failed' });
});

test('cross-check: an enrollment whose native Student ref disagrees is dropped; mismatched assignments are dropped and reported', async () => {
  const liar: SchoolDataPort = { ...port, async listEnrollments(c, k) { const e = await port.listEnrollments(c, k); return [...e, { ...e[0], enrollmentId: 'ENR-2026-9999', votelObjectId: 'zzz', studentObjectId: F.SOFIA.objectId }]; } };
  const r = await loadEnrollmentView({ port: liar, repo: await repoP, now: NOW }, ctx(F.ANA), F.MATEO.portalId);
  assert.ok(r.status === 'ok' && r.enrollments.length === 1);
  const repo = new InMemoryRequirementRepo(); const real = await (await repoP).listAssignments(F.SCHOOL_MAPLE, F.E_MATEO.objectId);
  repo.assignments = [real[0], { ...real[1], studentObjectId: F.SOFIA.objectId }];      // an assignment pointing at another student
  const r2 = await loadEnrollmentView({ port, repo, now: NOW }, ctx(F.ANA), F.MATEO.portalId);
  assert.ok(r2.status === 'ok' && r2.requirements.length === 1 && r2.issues[0].code === 'assignment_identity_mismatch');
  // the repo is school-scoped: another school's assignments never load
  const r3 = await loadEnrollmentView({ port, repo: await repoP, now: NOW }, { schoolId: F.SCHOOL_HARBOR, parentId: F.OMAR.parentId }, F.PRIYA.portalId);
  assert.ok(r3.status === 'ok' && keys(r3).join() === 'enrollment_form,registration_fee');
});

test('audit trail: every transition has actor, time and reason; waiver is reasoned; evidence stored; parent attempts rejected', async () => {
  const repo = await repoP;
  const sofia = await repo.listAssignments(F.SCHOOL_MAPLE, F.E_SOFIA.objectId);
  const dep = sofia.find((a) => a.requirementKey === 'deposit')!;
  const h = await repo.listHistory(F.SCHOOL_MAPLE, dep.id);
  assert.equal(h.length, 1); assert.deepEqual([h[0].event, h[0].from, h[0].to, h[0].actorKind, h[0].actorId], ['waive', 'not_started', 'waived', 'staff', STAFF.id]);
  assert.match(h[0].reason!, /sibling/); assert.equal(dep.waiverReason, h[0].reason);
  const contract = sofia.find((a) => a.requirementKey === 'reenrollment_contract')!;
  assert.equal(contract.evidence[0].source, 'system'); assert.equal((await repo.listHistory(F.SCHOOL_MAPLE, contract.id))[0].actorKind, SYSTEM.kind);
  const ag = (await repo.listAssignments(F.SCHOOL_MAPLE, F.E_MATEO.objectId)).find((a) => a.requirementKey === 'enrollment_agreement')!;
  assert.deepEqual((await repo.listHistory(F.SCHOOL_MAPLE, ag.id)).map((x) => x.event), ['submit', 'begin_review']);
  // parent attempts via the ONLY write path are rejected and leave state + history untouched
  for (const event of ['approve', 'waive', 'staff_complete', 'verify_evidence'] as const) {
    const r = await transitionAssignment(repo, F.SCHOOL_MAPLE, F.E_MATEO.objectId, ag.id, event, { kind: 'guardian', id: F.ANA.parentId }, { at: NOW.toISOString(), reason: 'pls', evidence: { type: 'payment_provider', ref: 'x', verifiedAt: NOW.toISOString(), source: 'system' } });
    assert.equal(r.ok, false, event);
  }
  assert.equal((await repo.listHistory(F.SCHOOL_MAPLE, ag.id)).length, 2);
  assert.deepEqual(await transitionAssignment(repo, F.SCHOOL_HARBOR, F.E_MATEO.objectId, ag.id, 'begin_review', STAFF, { at: NOW.toISOString() }), { ok: false, error: 'not_found' });   // wrong school
});

test('pickCurrent is deterministic', () => {
  assert.equal(pickCurrent([]), null);
  const a = { enrollmentId: 'b', academicYear: '2026-2027' } as never, b = { enrollmentId: 'a', academicYear: '2026-2027' } as never;
  assert.equal(pickCurrent([a, b])!.enrollmentId, 'a');
});
