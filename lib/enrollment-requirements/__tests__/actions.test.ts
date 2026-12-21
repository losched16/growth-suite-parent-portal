import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ingestEvidence, openForm, saveDraft, staffAct, staffReviewData, startRequirement, submitRequirement, type ActionDeps } from '../actions.ts';
import { issueFormToken, verifyFormToken } from '../form-token.ts';
import { SYNTHETIC_NATIVE_FORMS, prepareForm, syntheticNativeCatalog, validateNativeSubmission, type NativeFormCatalog, type NativeFormEntry } from '../native-forms.ts';
import { materializeAssignments } from '../materialize.ts';
import { loadEnrollmentView } from '../service.ts';
import { publishPacket } from '../packet.ts';
import { createFixturePort } from '../../school-data/fixture-adapter.ts';
import { buildSyntheticRequirements, DEFAULT_ANSWERS, SEED_SECRET } from '../../school-data/fixtures/seed-requirements.ts';
import * as F from '../../school-data/fixtures/synthetic-schools.ts';
import type { AdaptedBlock } from '../../votel/form-adapter.ts';

const NOW = new Date('2026-09-01T12:00:00Z');
const PATEL = { schoolId: F.SCHOOL_MAPLE, staffId: 'staff-synthetic-1' };

async function setup(catalog: NativeFormCatalog = syntheticNativeCatalog) {
  const accessRows = [...F.ACCESS_ROWS];                                   // mutable copy: tests revoke access mid-session
  const repo = await buildSyntheticRequirements(NOW);
  const d: ActionDeps = { port: createFixturePort({ students: F.STUDENTS, enrollments: F.ENROLLMENTS, guardians: F.GUARDIANS, accessRows }, () => NOW), repo, forms: catalog, now: () => NOW, tokenSecret: SEED_SECRET, staffDirectory: F.isSyntheticStaff };
  const ctx = (g: F.FxGuardian) => ({ schoolId: g.schoolId, parentId: g.parentId });
  const find = async (e: F.FxEnrollment, key: string) => (await repo.listAssignments(e.schoolId, e.objectId)).find((a) => a.requirementKey === key)!;
  /** open + post exactly what the page posts (all prefilled values + typed answers) */
  const post = async (g: F.FxGuardian, s: F.FxStudent, e: F.FxEnrollment, key: string, over: Record<string, any> = {}, tokenOver?: unknown) => {
    const a = await find(e, key); const o = await openForm(d, ctx(g), s.portalId, e.permanentId, a.id);
    if (!o.ok) return { open: o, result: null as never, a };
    const raw: Record<string, string> = {}; for (const [id, p] of Object.entries(o.prefill)) raw[id] = p.value;
    const def = { ...(DEFAULT_ANSWERS[a.template.ref!.formRef] ?? {}) }; if (a.template.ref!.formRef === 'parent-handbook-ack') def.n_signed_name = g.name;
    const result = await submitRequirement(d, ctx(g), s.portalId, e.permanentId, a.id, tokenOver ?? o.token, { ...raw, ...def, ...over });
    return { open: o, result, a };
  };
  return { d, repo, ctx, find, post, accessRows };
}
const state = async (s: Awaited<ReturnType<typeof setup>>, e: F.FxEnrollment, k: string) => (await s.find(e, k)).state;

// ---------- native form reuse, prefill, identity ----------
test('forms go through the EXISTING native adapter; the requirement pins a form VERSION + schema hash', async () => {
  const s = await setup(); const a = await s.find(F.E_MATEO, 'student_health');
  assert.deepEqual(Object.keys(a.template.ref!).sort(), ['formRef', 'formVersion', 'schemaHash']); assert.equal(a.template.ref!.formVersion, '1.2');
  for (const [k, e] of Object.entries(SYNTHETIC_NATIVE_FORMS)) { const p = prepareForm(e); assert.ok(p.ok, k); if (p.ok) { assert.equal(p.form.report.ok, true); assert.ok(p.form.report.version); } }
  assert.equal(syntheticNativeCatalog('student-health', '9.9'), null);                // unknown version is not served
});

test('prefill comes from the authorized Student + Enrollment + signed-in guardian through SchoolDataPort (never Student 1-4 slots)', async () => {
  const s = await setup();
  const a = await s.find(F.E_MATEO, 'emergency_contact'); const o = await openForm(s.d, s.ctx(F.ANA), F.MATEO.portalId, F.E_MATEO.permanentId, a.id);
  assert.ok(o.ok); if (!o.ok) return;
  const v = (id: string) => o.prefill[id];
  assert.deepEqual([v('n_stu_first').value, v('n_stu_last').value, v('n_stu_dob').value, v('n_ay').value], ['Mateo', 'Rivera', '2021-03-14', '2026-2027']);
  assert.ok(v('n_stu_first').locked && v('n_stu_dob').locked && v('n_ay').locked); assert.ok(!v('n_g_phone').locked);
  assert.deepEqual([v('n_g_name').value, v('n_g_email').value, v('n_g_phone').value], ['Ana Rivera', 'ana.rivera@example.test', F.ANA.phone]);
  const ben = await openForm(s.d, s.ctx(F.BEN), F.MATEO.portalId, F.E_MATEO.permanentId, a.id);     // same child, different guardian => that guardian's own profile
  assert.ok(ben.ok && ben.prefill.n_g_name.value === 'Ben Rivera' && ben.prefill.n_stu_first.value === 'Mateo');
  const h = await openForm(s.d, s.ctx(F.ANA), F.SOFIA.portalId, F.E_SOFIA.permanentId, (await s.find(F.E_SOFIA, 'student_health')).id);
  assert.ok(h.ok && h.prefill.n_grade.value === '3' && h.prefill.n_prog.value === 'Elementary' && h.prefill.n_stu_dob.value === '2017-11-02');
  const prior = await openForm(s.d, s.ctx(F.ANA), F.SOFIA.portalId, F.E_SOFIA_PRIOR.permanentId, (await s.find(F.E_SOFIA_PRIOR, 'emergency_contact')).id);
  assert.ok(prior.ok && prior.prefill.n_ay.value === '2025-2026');                                   // enrollment-specific, not student-global
});

test('A. emergency contact: invalid values rejected with field errors; valid auto-completes with full evidence; progress updates', async () => {
  const s = await setup(); const before = (await loadEnrollmentView({ port: s.d.port, repo: s.repo, now: NOW }, s.ctx(F.ANA), F.MATEO.portalId, F.E_MATEO.permanentId)) as any;
  const bad = await s.post(F.ANA, F.MATEO, F.E_MATEO, 'emergency_contact', { n_ec_name: '', n_ec_rel: 'Pirate', n_ec_phone: 'abc', n_g_email: 'not-an-email' });
  assert.ok(!bad.result.ok && bad.result.error === 'invalid_submission_fields');
  assert.deepEqual(Object.keys((bad.result as any).fieldErrors).sort(), ['n_ec_name', 'n_ec_phone', 'n_ec_rel', 'n_g_email']);
  assert.equal(await state(s, F.E_MATEO, 'emergency_contact'), 'not_started'); assert.equal(s.repo.submissions.filter((x) => x.assignmentId === bad.a.id).length, 0);
  const ok = await s.post(F.ANA, F.MATEO, F.E_MATEO, 'emergency_contact');
  assert.ok(ok.result.ok && ok.result.state === 'completed');
  const [sub] = await s.repo.listSubmissions(F.SCHOOL_MAPLE, ok.a.id); const done = await s.find(F.E_MATEO, 'emergency_contact');
  assert.equal(done.satisfiedBySubmissionId, sub.id); assert.equal(done.completedByKind, 'guardian');
  assert.deepEqual([sub.studentObjectId, sub.studentPermanentId, sub.enrollmentObjectId, sub.enrollmentPermanentId, sub.submittedBy], [F.MATEO.objectId, F.MATEO.permanentId, F.E_MATEO.objectId, F.E_MATEO.permanentId, F.ANA.parentId]);
  assert.deepEqual([sub.formRef, sub.formVersion, sub.attempt], ['emergency-contact', '1.0', 1]); assert.ok(sub.schemaHash && sub.contentHash);
  assert.deepEqual(sub.lockedKeys.sort(), ['n_ay', 'n_stu_dob', 'n_stu_first', 'n_stu_last']); assert.equal(sub.answers.n_stu_first, 'Mateo'); assert.equal(sub.answers.n_ec_name, 'Marisol Vega');
  const after = (await loadEnrollmentView({ port: s.d.port, repo: s.repo, now: NOW }, s.ctx(F.ANA), F.MATEO.portalId, F.E_MATEO.permanentId)) as any;
  assert.equal(after.progress.requiredSatisfied, before.progress.requiredSatisfied + 1);
  assert.deepEqual((await s.repo.listHistory(F.SCHOOL_MAPLE, ok.a.id)).map((h) => [h.event, h.actorKind, h.actorId]), [['submit', 'guardian', F.ANA.parentId]]);
});

test('editable profile changes are PROPOSALS only: stored with the submission, never applied to native records', async () => {
  const s = await setup();
  const r = await s.post(F.ANA, F.MATEO, F.E_MATEO, 'emergency_contact', { n_g_phone: '555-0999' }); assert.ok(r.result.ok);
  const [sub] = await s.repo.listSubmissions(F.SCHOOL_MAPLE, r.a.id);
  assert.deepEqual(sub.proposedChanges, [{ key: 'n_g_phone', label: 'Your phone', source: 'guardian.phone', from: F.ANA.phone, to: '555-0999' }]);
  assert.equal((await s.d.port.getGuardianProfile!(s.ctx(F.ANA)))!.phone, F.ANA.phone);            // authoritative record untouched
  assert.equal(F.MATEO.firstName, 'Mateo');
});

test('read-only identity cannot be altered by a forged submission; unknown/forged extra fields rejected', async () => {
  const s = await setup();
  for (const over of [{ n_stu_first: 'Hacker' }, { n_stu_last: 'X' }, { n_stu_dob: '2000-01-01' }, { n_ay: '2030-2031' }]) {
    const r = await s.post(F.ANA, F.MATEO, F.E_MATEO, 'emergency_contact', over);
    assert.ok(!r.result.ok && r.result.error === 'forged_field', JSON.stringify(over));
  }
  for (const over of [{ studentId: F.SOFIA.portalId }, { formVersion: '9.9' }, { formRef: 'other' }, { enrollmentId: 'x' }, { validSubmission: 'true' }, { n_nope: 'x' }]) {
    const r = await s.post(F.ANA, F.MATEO, F.E_MATEO, 'emergency_contact', over);
    assert.ok(!r.result.ok && r.result.error === 'unknown_field', JSON.stringify(over));
  }
  assert.equal(await state(s, F.E_MATEO, 'emergency_contact'), 'not_started'); assert.equal(s.repo.submissions.length, 7);      // seed submissions only
});

// ---------- B. health: staff review lifecycle ----------
test('B. health: Not Started -> In Progress -> Submitted -> Under Review -> Corrections Required -> Resubmitted -> Completed; evidence preserved', async () => {
  const s = await setup(); const a = await s.find(F.E_MATEO, 'student_health'); const ctx = s.ctx(F.ANA); const key = F.MATEO.portalId;
  assert.equal(a.state, 'not_started');
  const d1 = await saveDraft(s.d, ctx, key, null, a.id, { n_allergies: 'Peanuts', n_stu_first: 'IGNORED' }); assert.ok(d1.ok && d1.state === 'in_progress');      // reopenable, in progress
  const reopened = await openForm(s.d, ctx, key, null, a.id); assert.ok(reopened.ok && reopened.values.n_allergies === 'Peanuts' && !('n_stu_first' in reopened.values) && reopened.hasDraft);
  const r1 = await s.post(F.ANA, F.MATEO, F.E_MATEO, 'student_health', { n_allergies: 'Peanuts', n_conditions: 'Asthma' }); assert.ok(r1.result.ok && r1.result.state === 'submitted');
  assert.equal((await s.repo.getDraft(F.SCHOOL_MAPLE, a.id)), null);                                                                                          // draft consumed
  assert.equal(((await openForm(s.d, ctx, key, null, a.id)) as any).state, 'submitted');
  assert.equal(((await staffAct(s.d, PATEL, a.id, 'begin_review')) as any).state, 'under_review');
  const first = (await s.repo.listSubmissions(F.SCHOOL_MAPLE, a.id))[0]; const firstCopy = structuredClone(first);
  const c = await staffAct(s.d, PATEL, a.id, 'request_corrections', 'Please list the name of the inhaler medication.', 'INTERNAL: parent was vague last year; check chart before approving.');
  assert.ok(c.ok && c.state === 'corrections_required');
  // parent-visible explanation shown; internal note NEVER reachable from any guardian-facing output
  const reopen = await openForm(s.d, ctx, key, null, a.id); assert.ok(reopen.ok && reopen.correctionNote === 'Please list the name of the inhaler medication.' && reopen.values.n_allergies === 'Peanuts');
  const parentSees = JSON.stringify([reopen, await loadEnrollmentView({ port: s.d.port, repo: s.repo, now: NOW }, ctx, key), await s.repo.listHistory(F.SCHOOL_MAPLE, a.id)]);
  assert.ok(!parentSees.includes('INTERNAL') && !parentSees.includes('check chart'));
  // resubmission -> new attempt, SUBMITTED again; original evidence untouched
  const r2 = await s.post(F.ANA, F.MATEO, F.E_MATEO, 'student_health', { n_allergies: 'Peanuts', n_meds: 'Albuterol inhaler (as needed)', n_conditions: 'Asthma' });
  assert.ok(r2.result.ok && r2.result.state === 'submitted');
  const subs = await s.repo.listSubmissions(F.SCHOOL_MAPLE, a.id); assert.deepEqual(subs.map((x) => x.attempt), [1, 2]);
  assert.deepEqual(subs[0], firstCopy); assert.equal(subs[0].answers.n_meds, 'None'); assert.equal(subs[1].answers.n_meds, 'Albuterol inhaler (as needed)');
  assert.equal((await s.find(F.E_MATEO, 'student_health')).satisfiedBySubmissionId, null);                // nothing satisfies it yet
  await staffAct(s.d, PATEL, a.id, 'begin_review'); const ap = await staffAct(s.d, PATEL, a.id, 'approve', undefined, 'Verified against chart.');
  assert.ok(ap.ok && ap.state === 'completed');
  assert.equal((await s.find(F.E_MATEO, 'student_health')).satisfiedBySubmissionId, subs[1].id);           // ONLY the latest approved attempt satisfies
  assert.deepEqual((await s.repo.listHistory(F.SCHOOL_MAPLE, a.id)).map((h) => `${h.actorKind}:${h.event}:${h.to}`), [
    'guardian:start:in_progress', 'guardian:submit:submitted', 'staff:begin_review:under_review', 'staff:request_corrections:corrections_required', 'guardian:submit:submitted', 'staff:begin_review:under_review', 'staff:approve:completed']);
  assert.deepEqual((await s.repo.listSubmissions(F.SCHOOL_MAPLE, a.id))[0], firstCopy);                    // audit + evidence survive completion
  const rv = (await staffReviewData(s.d, PATEL, a.id))!; assert.equal(rv.notes.length, 2); assert.match(rv.notes[0].note, /^INTERNAL/); assert.equal(rv.submissions.length, 2); assert.ok(rv.form);
});

test('C. handbook acknowledgment: auto-completes after valid acknowledgment; preserves acknowledgment evidence and template version', async () => {
  const s = await setup(); const a = await s.find(F.E_MATEO, 'handbook_ack');
  const no = await s.post(F.ANA, F.MATEO, F.E_MATEO, 'handbook_ack', { n_ack: 'false' }); assert.ok(!no.result.ok && no.result.error === 'invalid_submission_fields');
  const noName = await s.post(F.ANA, F.MATEO, F.E_MATEO, 'handbook_ack', { n_signed_name: '' }); assert.ok(!noName.result.ok);
  assert.equal(await state(s, F.E_MATEO, 'handbook_ack'), 'not_started');
  const ok = await s.post(F.ANA, F.MATEO, F.E_MATEO, 'handbook_ack'); assert.ok(ok.result.ok && ok.result.state === 'completed');
  const [sub] = await s.repo.listSubmissions(F.SCHOOL_MAPLE, a.id);
  assert.deepEqual([sub.formRef, sub.formVersion, sub.answers.n_ack, sub.answers.n_signed_name, sub.submittedBy, sub.at], ['parent-handbook-ack', '2.1', 'true', 'Ana Rivera', F.ANA.parentId, NOW.toISOString()]);
  assert.match(sub.contentHash, /^[0-9a-f]{64}$/); assert.match(sub.schemaHash, /^[0-9a-f]+$/); assert.equal((await s.find(F.E_MATEO, 'handbook_ack')).satisfiedBySubmissionId, sub.id);
  // the same handbook text hashes the same; a different edition would not
  const p = prepareForm(SYNTHETIC_NATIVE_FORMS['parent-handbook-ack@2.1']); assert.ok(p.ok && p.form.contentHash === sub.contentHash);
  const edited: NativeFormEntry = { ...SYNTHETIC_NATIVE_FORMS['parent-handbook-ack@2.1'], form: { ...SYNTHETIC_NATIVE_FORMS['parent-handbook-ack@2.1'].form, nodes: SYNTHETIC_NATIVE_FORMS['parent-handbook-ack@2.1'].form.nodes.map((n) => (n.id === 'n_stmt' ? { ...n, description: 'changed' } : n)) } };
  const pe = prepareForm(edited); assert.ok(pe.ok && pe.form.contentHash !== sub.contentHash);
});

// ---------- authorization (re-checked at every call) ----------
test('guardian authorization on open/draft/submit: view-only, unauthorized, other family/school, revoked', async () => {
  const s = await setup(); const noah = await s.find(F.E_NOAH, 'enrollment_agreement'), mAg = await s.find(F.E_MATEO, 'emergency_contact');
  const o = await openForm(s.d, s.ctx(F.CARLA), F.NOAH.portalId, null, noah.id); assert.ok(o.ok);
  const tok = (o as any).token;
  const raw = { n_plan: 'Annual', n_start: '2026-09-08', n_agree: 'true', n_stu_first: 'Noah', n_stu_last: 'Okafor', n_stu_dob: '2019-06-21', n_ay: '2026-2027' };
  assert.deepEqual(await openForm(s.d, s.ctx(F.DEV), F.NOAH.portalId, null, noah.id), { ok: false, error: 'forbidden' });                 // view-only: cannot even open
  assert.deepEqual(await submitRequirement(s.d, s.ctx(F.DEV), F.NOAH.portalId, null, noah.id, tok, raw), { ok: false, error: 'forbidden' });
  assert.deepEqual(await saveDraft(s.d, s.ctx(F.DEV), F.NOAH.portalId, null, noah.id, {}), { ok: false, error: 'forbidden' });
  assert.deepEqual(await startRequirement(s.d, s.ctx(F.DEV), F.NOAH.portalId, null, noah.id), { ok: false, error: 'forbidden' });
  for (const [g, st, id] of [[F.UMA, F.NOAH, noah.id], [F.UMA, F.MATEO, mAg.id], [F.OMAR, F.MATEO, mAg.id], [F.BEN, F.SOFIA, (await s.find(F.E_SOFIA, 'media_release')).id], [F.CARLA, F.MATEO, mAg.id]] as const) {
    assert.deepEqual(await openForm(s.d, s.ctx(g), st.portalId, null, id), { ok: false, error: 'not_found' }, `open ${g.name}->${st.firstName}`);
    assert.deepEqual(await submitRequirement(s.d, s.ctx(g), st.portalId, null, id, tok, raw), { ok: false, error: 'not_found' }, `submit ${g.name}->${st.firstName}`);
  }
  assert.deepEqual(await openForm(s.d, { schoolId: F.SCHOOL_HARBOR, parentId: F.ANA.parentId }, F.MATEO.portalId, null, mAg.id), { ok: false, error: 'not_found' });   // right parent, wrong school
  assert.equal(await state(s, F.E_NOAH, 'enrollment_agreement'), 'not_started');
});

test('revoked guardian access during an ACTIVE session: submit is refused and nothing is written', async () => {
  const s = await setup(); const a = await s.find(F.E_MATEO, 'emergency_contact'); const ctx = s.ctx(F.ANA);
  const o = await openForm(s.d, ctx, F.MATEO.portalId, null, a.id); assert.ok(o.ok); if (!o.ok) return;
  const raw: Record<string, string> = {}; for (const [id, p] of Object.entries(o.prefill)) raw[id] = p.value; Object.assign(raw, DEFAULT_ANSWERS['emergency-contact']);
  const row = s.accessRows.findIndex((r) => r.parentId === F.ANA.parentId && r.studentId === F.MATEO.portalId);
  s.accessRows[row] = { ...s.accessRows[row], status: 'revoked' };                                        // school revokes while the form is open
  assert.deepEqual(await submitRequirement(s.d, ctx, F.MATEO.portalId, null, a.id, o.token, raw), { ok: false, error: 'not_found' });
  assert.equal(await state(s, F.E_MATEO, 'emergency_contact'), 'not_started'); assert.equal((await s.repo.listSubmissions(F.SCHOOL_MAPLE, a.id)).length, 0);
  s.accessRows[row] = { ...s.accessRows[row], status: 'active', permissions: ['view_student'] };           // downgraded to view-only mid-session
  assert.deepEqual(await submitRequirement(s.d, ctx, F.MATEO.portalId, null, a.id, o.token, raw), { ok: false, error: 'forbidden' });
  s.accessRows[row] = { ...s.accessRows[row], permissions: ['view_student', 'submit_forms'], effectiveTo: new Date(NOW.getTime() - 1) };   // expired mid-session
  assert.deepEqual(await submitRequirement(s.d, ctx, F.MATEO.portalId, null, a.id, o.token, raw), { ok: false, error: 'not_found' });
});

test('forged Student / Enrollment / Requirement IDs and mismatched native UUID vs permanent id', async () => {
  const s = await setup(); const ctx = s.ctx(F.ANA);
  const mA = await s.find(F.E_MATEO, 'emergency_contact'), sA = await s.find(F.E_SOFIA, 'emergency_contact'), nA = await s.find(F.E_NOAH, 'emergency_contact');
  const t = ((await openForm(s.d, ctx, F.MATEO.portalId, null, mA.id)) as any).token; const raw = { n_ec_name: 'x' };
  assert.deepEqual(await submitRequirement(s.d, ctx, F.SOFIA.portalId, null, mA.id, t, raw), { ok: false, error: 'not_found' });          // forged student id (Sofia's key, Mateo's requirement)
  assert.deepEqual(await submitRequirement(s.d, ctx, F.MATEO.portalId, F.E_SOFIA.permanentId, mA.id, t, raw), { ok: false, error: 'not_found' });   // forged enrollment id
  assert.deepEqual(await submitRequirement(s.d, ctx, F.MATEO.portalId, null, sA.id, t, raw), { ok: false, error: 'not_found' });          // forged requirement id (sibling's)
  assert.deepEqual(await submitRequirement(s.d, ctx, F.MATEO.portalId, null, nA.id, t, raw), { ok: false, error: 'not_found' });          // another family's requirement
  assert.deepEqual(await submitRequirement(s.d, ctx, F.MATEO.portalId, null, '00000000-0000-4000-8000-0000000000ff', t, raw), { ok: false, error: 'not_found' });
  assert.deepEqual(await submitRequirement(s.d, ctx, F.MATEO.portalId, F.E_ORPHAN.permanentId, mA.id, t, raw), { ok: false, error: 'not_found' });   // invalid/orphan enrollment
  assert.deepEqual(await submitRequirement(s.d, ctx, F.GHOST.portalId, null, mA.id, t, raw), { ok: false, error: 'not_found' });          // student with invalid identity
  // mismatched native UUID <-> permanent id on the stored assignment: treated as inconsistent, never served
  const mem = s.repo; const i = mem.assignments.findIndex((x) => x.id === mA.id);
  mem.assignments[i] = { ...mem.assignments[i], studentPermanentId: 'STU-2026-0002' };                    // UUID says Mateo, permanent id says Sofia
  assert.deepEqual(await openForm(s.d, ctx, F.MATEO.portalId, null, mA.id), { ok: false, error: 'not_found' });
  assert.deepEqual(await submitRequirement(s.d, ctx, F.MATEO.portalId, null, mA.id, t, raw), { ok: false, error: 'not_found' });
  const view = await loadEnrollmentView({ port: s.d.port, repo: s.repo, now: NOW }, ctx, F.MATEO.portalId) as any; assert.ok(view.issues.some((x: any) => x.code === 'assignment_identity_mismatch'));
  mem.assignments[i] = { ...mem.assignments[i], studentPermanentId: F.MATEO.permanentId, enrollmentPermanentId: 'ENR-2026-0003' };
  assert.deepEqual(await openForm(s.d, ctx, F.MATEO.portalId, null, mA.id), { ok: false, error: 'not_found' });
});

test('forged form definition / version / token', async () => {
  const s = await setup(); const a = await s.find(F.E_MATEO, 'emergency_contact'); const ctx = s.ctx(F.ANA); const key = F.MATEO.portalId;
  const o = (await openForm(s.d, ctx, key, null, a.id)) as any; const raw: Record<string, string> = {}; for (const [id, p] of Object.entries(o.prefill) as any) raw[id] = p.value; Object.assign(raw, DEFAULT_ANSWERS['emergency-contact']);
  const sub = (tok: unknown) => submitRequirement(s.d, ctx, key, null, a.id, tok, raw);
  assert.deepEqual(await sub(undefined), { ok: false, error: 'bad_token' }); assert.deepEqual(await sub('x.y'), { ok: false, error: 'bad_token' });
  assert.deepEqual(await sub(o.token.slice(0, -2) + 'AA'), { ok: false, error: 'bad_token' });                                         // signature tampered
  const [body, sig] = o.token.split('.'); const claims = JSON.parse(Buffer.from(body, 'base64url').toString());
  const forged = Buffer.from(JSON.stringify({ ...claims, v: '9.9' })).toString('base64url') + '.' + sig; assert.deepEqual(await sub(forged), { ok: false, error: 'bad_token' });   // claims edited, signature kept
  const b = { a: a.id, g: F.ANA.parentId, f: 'emergency-contact', v: '1.0', h: o.form.schemaHash, b: 0 };
  assert.deepEqual(await sub(issueFormToken('wrong-secret', b, NOW.getTime())), { ok: false, error: 'bad_token' });
  assert.deepEqual(await sub(issueFormToken(SEED_SECRET, { ...b, v: '9.9' }, NOW.getTime())), { ok: false, error: 'form_changed' });         // validly signed, but not the pinned version
  assert.deepEqual(await sub(issueFormToken(SEED_SECRET, { ...b, f: 'student-health' }, NOW.getTime())), { ok: false, error: 'form_changed' });
  assert.deepEqual(await sub(issueFormToken(SEED_SECRET, { ...b, h: 'deadbeef' }, NOW.getTime())), { ok: false, error: 'form_changed' });
  assert.deepEqual(await sub(issueFormToken(SEED_SECRET, { ...b, a: (await s.find(F.E_SOFIA, 'emergency_contact')).id }, NOW.getTime())), { ok: false, error: 'bad_token' });   // another requirement's token
  assert.deepEqual(await sub(issueFormToken(SEED_SECRET, { ...b, g: F.BEN.parentId }, NOW.getTime())), { ok: false, error: 'bad_token' });       // another guardian's token
  assert.deepEqual(await sub(issueFormToken(SEED_SECRET, { ...b, b: 3 }, NOW.getTime())), { ok: false, error: 'stale_form' });
  assert.deepEqual(await sub(issueFormToken(SEED_SECRET, b, NOW.getTime() - 3 * 3600_000)), { ok: false, error: 'token_expired' });
  assert.deepEqual(verifyFormToken(SEED_SECRET, 12345, 0), { ok: false, error: 'bad_token' });
  assert.equal(s.repo.submissions.filter((x) => x.assignmentId === a.id).length, 0);
  // the native form itself drifting (same version, changed nodes) is detected against the pinned hash
  const drift: NativeFormCatalog = (ref, v) => { const e = syntheticNativeCatalog(ref, v); return e && ref === 'emergency-contact' ? { ...e, form: { ...e.form, nodes: [...e.form.nodes.slice(0, -1), { id: 'n_extra', type: 'text', label: 'Extra' }, e.form.nodes.at(-1)!] } } : e; };
  const s2 = await setup(drift); const a2 = await s2.find(F.E_MATEO, 'emergency_contact');
  assert.deepEqual(await openForm(s2.d, s2.ctx(F.ANA), key, null, a2.id), { ok: false, error: 'form_changed' });
  const s3 = await setup(() => null); assert.deepEqual(await openForm(s3.d, ctx, key, null, (await s3.find(F.E_MATEO, 'emergency_contact')).id), { ok: false, error: 'form_unavailable' });
});

// ---------- duplicate / replay / concurrency ----------
test('duplicate submission + replay: the same token never creates a second submission or transition', async () => {
  const s = await setup(); const a = await s.find(F.E_MATEO, 'student_health'); const ctx = s.ctx(F.ANA); const key = F.MATEO.portalId;
  const o = (await openForm(s.d, ctx, key, null, a.id)) as any; const raw: Record<string, string> = {}; for (const [id, p] of Object.entries(o.prefill) as any) raw[id] = p.value; Object.assign(raw, DEFAULT_ANSWERS['student-health']);
  const r1 = await submitRequirement(s.d, ctx, key, null, a.id, o.token, raw); assert.ok(r1.ok && !r1.replayed && r1.state === 'submitted');
  const r2 = await submitRequirement(s.d, ctx, key, null, a.id, o.token, raw); assert.ok(r2.ok && r2.replayed === true && r2.state === 'submitted');      // double click / replayed POST
  const r3 = await submitRequirement(s.d, ctx, key, null, a.id, o.token, { ...raw, n_allergies: 'CHANGED' }); assert.ok(r3.ok && r3.replayed);               // replay with a different body changes nothing
  assert.equal((await s.repo.listSubmissions(F.SCHOOL_MAPLE, a.id)).length, 1); assert.equal((await s.repo.listSubmissions(F.SCHOOL_MAPLE, a.id))[0].answers.n_allergies, 'None');
  assert.equal((await s.repo.listHistory(F.SCHOOL_MAPLE, a.id)).length, 1);
  // a fresh token on a submitted item is refused (cannot submit while awaiting review)
  const o2 = (await openForm(s.d, ctx, key, null, a.id)) as any;
  assert.deepEqual(await submitRequirement(s.d, ctx, key, null, a.id, o2.token, raw), { ok: false, error: 'illegal_from_state' });
  // after completion, a replay of an OLD token is still harmless
  await staffAct(s.d, PATEL, a.id, 'begin_review'); await staffAct(s.d, PATEL, a.id, 'approve');
  const r4 = await submitRequirement(s.d, ctx, key, null, a.id, o.token, raw); assert.ok(r4.ok && r4.replayed && r4.state === 'completed'); assert.equal((await s.repo.listSubmissions(F.SCHOOL_MAPLE, a.id)).length, 1);
});

test('concurrent submission: same token x4, and two tabs with different tokens — exactly one submission, consistent state/history', async () => {
  const s = await setup(); const a = await s.find(F.E_MATEO, 'emergency_contact'); const ctx = s.ctx(F.ANA); const key = F.MATEO.portalId;
  const tabs = await Promise.all([openForm(s.d, ctx, key, null, a.id), openForm(s.d, ctx, key, null, a.id)]) as any[];
  const rawOf = (o: any) => { const r: Record<string, string> = {}; for (const [id, p] of Object.entries(o.prefill) as any) r[id] = p.value; return { ...r, ...DEFAULT_ANSWERS['emergency-contact'] }; };
  const res = await Promise.all([0, 1, 2, 3].map(() => submitRequirement(s.d, ctx, key, null, a.id, tabs[0].token, rawOf(tabs[0]))));
  assert.ok(res.every((r) => r.ok)); assert.equal(res.filter((r) => r.ok && !r.replayed).length, 1);
  const other = await submitRequirement(s.d, ctx, key, null, a.id, tabs[1].token, rawOf(tabs[1])); assert.ok(!other.ok && ['stale_form', 'illegal_from_state'].includes(other.error));
  assert.equal((await s.repo.listSubmissions(F.SCHOOL_MAPLE, a.id)).length, 1); assert.equal((await s.repo.listHistory(F.SCHOOL_MAPLE, a.id)).length, 1);
  const s2 = await setup(); const b = await s2.find(F.E_MATEO, 'media_release');
  const two = await Promise.all([openForm(s2.d, ctx, key, null, b.id), openForm(s2.d, ctx, key, null, b.id)]) as any[];
  const outs = await Promise.all(two.map((o) => submitRequirement(s2.d, ctx, key, null, b.id, o.token, { n_consent: 'true' })));
  assert.equal(outs.filter((r) => r.ok).length, 1); assert.equal((await s2.repo.listSubmissions(F.SCHOOL_MAPLE, b.id)).length, 1);
});

test('atomicity (in-memory commit): a conflicting state or duplicate key changes NOTHING', async () => {
  const s = await setup(); const a = await s.find(F.E_MATEO, 'media_release');
  const sub = { id: 'sub-1', schoolId: F.SCHOOL_MAPLE, assignmentId: a.id, enrollmentObjectId: a.enrollmentObjectId, studentObjectId: a.studentObjectId, studentPermanentId: a.studentPermanentId, enrollmentPermanentId: a.enrollmentPermanentId, submittedBy: 'p', at: NOW.toISOString(), attempt: 1, idempotencyKey: 'key-aaaaaaaa', formRef: 'media-release', formVersion: '1.0', schemaHash: 'h', contentHash: 'c', answers: {}, lockedKeys: [], proposedChanges: [] };
  const h = { assignmentId: a.id, at: NOW.toISOString(), event: 'submit', from: 'not_started' as const, to: 'completed' as const, actorKind: 'guardian' as const, actorId: 'p', reason: null };
  const patch = { state: 'completed' as const, completedAt: NOW.toISOString(), completedByKind: 'guardian' as const, waiverReason: null, evidence: [], satisfiedBySubmissionId: 'sub-1' };
  assert.deepEqual(await s.repo.commit({ schoolId: F.SCHOOL_MAPLE, assignmentId: a.id, from: 'in_progress', patch, history: h, submission: sub }), { ok: false, reason: 'conflict' });
  assert.equal(s.repo.submissions.length, 7); assert.equal((await s.find(F.E_MATEO, 'media_release')).state, 'not_started');
  assert.deepEqual(await s.repo.commit({ schoolId: F.SCHOOL_MAPLE, assignmentId: a.id, from: 'not_started', patch, history: h, submission: sub }), { ok: true });
  const hLen = s.repo.history.length;
  assert.deepEqual(await s.repo.commit({ schoolId: F.SCHOOL_MAPLE, assignmentId: a.id, from: 'completed', patch: { ...patch, state: 'in_progress', satisfiedBySubmissionId: null, completedAt: null, completedByKind: null }, history: h, submission: { ...sub, id: 'sub-2', attempt: 2, idempotencyKey: 'key-bbbbbbbb' } }), { ok: true });
  assert.deepEqual(await s.repo.commit({ schoolId: F.SCHOOL_MAPLE, assignmentId: a.id, from: 'in_progress', patch, history: h, submission: { ...sub, id: 'sub-3', attempt: 3 } }), { ok: false, reason: 'duplicate_submission' });   // idempotency key 'key-aaaaaaaa' reused
  assert.equal(s.repo.history.length, hLen + 1); assert.equal((await s.find(F.E_MATEO, 'media_release')).state, 'in_progress');
});

// ---------- unsupported components / conditional fields / validation ----------
test('unsupported native components and behaviours are REFUSED (open, draft and submit), never silently dropped', async () => {
  const withNode = (extra: object): NativeFormCatalog => (ref, v) => { const e = syntheticNativeCatalog(ref, v); return e && ref === 'emergency-contact' ? { ...e, form: { ...e.form, nodes: [...e.form.nodes.slice(0, -1), extra as any, e.form.nodes.at(-1)!] } } : e; };
  const cases: Array<[string, object, string]> = [
    ['payment', { id: 'n_pay', type: 'payment', label: 'Pay' }, 'type_unsupported'],
    ['tuition calculator', { id: 'n_calc', type: 'tuition_calculator', label: 'Tuition' }, 'type_unsupported'],
    ['conditional logic', { id: 'n_c', type: 'text', label: 'Cond', visibleIf: { field: 'n_ec_rel', equals: 'Other' } }, 'node_behaviour_unsupported'],
    ['validation rule', { id: 'n_v', type: 'text', label: 'V', pattern: '^[0-9]+$' }, 'node_behaviour_unsupported'],
    ['unknown property', { id: 'n_u', type: 'text', label: 'U', weird: 1 }, 'node_property_unknown'],
    ['signature mapped to contact', { id: 'n_s', type: 'signature', label: 'S', contactField: 'custom_x' }, 'mapping_on_signature'],
  ];
  for (const [name, node, code] of cases) {
    const entry = withNode(node)('emergency-contact', '1.0')!; const p = prepareForm(entry);
    assert.ok(!p.ok && p.issues.some((i) => i.code === code), `${name}: ${p.ok ? 'accepted' : p.issues.map((i) => i.code)}`);
  }
  const s = await setup(withNode({ id: 'n_pay', type: 'payment', label: 'Pay' })); const a = await s.find(F.E_MATEO, 'emergency_contact');
  assert.deepEqual(await openForm(s.d, s.ctx(F.ANA), F.MATEO.portalId, null, a.id), { ok: false, error: 'form_unavailable' });
  assert.deepEqual(await saveDraft(s.d, s.ctx(F.ANA), F.MATEO.portalId, null, a.id, {}), { ok: false, error: 'form_unavailable' });
  assert.deepEqual(await submitRequirement(s.d, s.ctx(F.ANA), F.MATEO.portalId, null, a.id, issueFormToken(SEED_SECRET, { a: a.id, g: F.ANA.parentId, f: 'emergency-contact', v: '1.0', h: 'x', b: 0 }, NOW.getTime()), {}), { ok: false, error: 'form_unavailable' });
});

test('conditional fields (portal block visible_when, via isBlockVisible): hidden => not required / not stored; visible => enforced', () => {
  const blocks = [
    { key: 'has_allergy', label: 'Allergy?', required: true, type: 'select', options: [{ value: 'Yes', label: 'Yes' }, { value: 'No', label: 'No' }] },
    { key: 'allergy_detail', label: 'Detail', required: true, type: 'text', visible_when: { field: 'has_allergy', equals: ['Yes'] } },
    { key: 'either', label: 'Either', required: true, type: 'text', visible_when: { match: 'any', conditions: [{ field: 'has_allergy', equals: ['No'] }, { field: 'allergy_detail', equals: ['x'] }] } },
  ] as unknown as AdaptedBlock[];
  assert.deepEqual(validateNativeSubmission(blocks, {}, { has_allergy: 'No', either: 'y', allergy_detail: 'ignored-hidden' }), { ok: true, answers: { has_allergy: 'No', either: 'y' }, lockedKeys: [], proposedChanges: [] });
  const yes = validateNativeSubmission(blocks, {}, { has_allergy: 'Yes' }); assert.ok(!yes.ok && yes.fieldErrors.allergy_detail === 'This field is required.' && !('either' in yes.fieldErrors));
  assert.ok(validateNativeSubmission(blocks, {}, { has_allergy: 'Yes', allergy_detail: 'Peanuts' }).ok);
  assert.ok(!validateNativeSubmission(blocks, {}, { has_allergy: 'Maybe' }).ok);
});

test('field validation: required, lengths, formats, options, multi-select, dates, checkbox', async () => {
  const s = await setup(); const post = (over: Record<string, any>) => s.post(F.ANA, F.MATEO, F.E_MATEO, 'student_health', over);
  const errs = async (over: Record<string, any>) => { const r = await post(over); return r.result.ok ? null : (r.result as any).fieldErrors; };
  assert.equal((await errs({ n_allergies: '' })).n_allergies, 'This field is required.');
  assert.ok((await errs({ n_allergies: 'x'.repeat(4001) })).n_allergies);
  assert.ok((await errs({ n_physician_phone: '12' })).n_physician_phone);
  assert.ok((await errs({ n_immun: 'Maybe' })).n_immun); assert.ok((await errs({ n_conditions: 'Asthma,Gout' })).n_conditions);
  assert.ok((await errs({ n_last_physical: '2026-02-30' })).n_last_physical); assert.ok((await errs({ n_last_physical: 'yesterday' })).n_last_physical);
  assert.ok((await errs({ n_consent: 'false' })).n_consent); assert.ok((await errs({ n_consent: '' })).n_consent);
  assert.equal(await errs({ n_conditions: 'Asthma,Diabetes', n_last_physical: '2026-05-01' }), null);
});

// ---------- staff ----------
test('staff permissions are enforced on the server; parents cannot approve, waive or manually complete', async () => {
  const s = await setup(); const ag = await s.find(F.E_MATEO, 'enrollment_agreement');      // under review
  for (const staff of [{ schoolId: F.SCHOOL_MAPLE, staffId: F.ANA.parentId }, { schoolId: F.SCHOOL_MAPLE, staffId: 'staff-synthetic-2' }, { schoolId: F.SCHOOL_MAPLE, staffId: '' }])
    for (const action of ['approve', 'request_corrections', 'waive', 'staff_complete', 'reopen', 'begin_review'] as const)
      assert.deepEqual(await staffAct(s.d, staff, ag.id, action, 'because', 'note'), { ok: false, error: 'forbidden' }, `${staff.staffId}/${action}`);
  assert.deepEqual(await staffAct(s.d, { schoolId: F.SCHOOL_HARBOR, staffId: 'staff-synthetic-2' }, ag.id, 'approve'), { ok: false, error: 'not_found' });   // other-school staff + this school's assignment
  assert.deepEqual(await staffAct({ ...s.d, staffDirectory: undefined }, PATEL, ag.id, 'approve'), { ok: false, error: 'forbidden' });
  assert.equal(await staffReviewData(s.d, { schoolId: F.SCHOOL_MAPLE, staffId: F.ANA.parentId }, ag.id), null); assert.equal(await staffReviewData(s.d, { schoolId: F.SCHOOL_HARBOR, staffId: 'staff-synthetic-2' }, ag.id), null);
  // a parent id used as staff id in the transition layer is still just a guardian actor
  const { transitionAssignment } = await import('../transition.ts');
  for (const event of ['approve', 'waive', 'staff_complete', 'verify_evidence', 'reopen', 'expire', 'begin_review'] as const)
    assert.equal((await transitionAssignment(s.repo, F.SCHOOL_MAPLE, F.E_MATEO.objectId, ag.id, event, { kind: 'guardian', id: F.ANA.parentId }, { at: NOW.toISOString(), reason: 'pls' })).ok, false, event);
  assert.equal(await state(s, F.E_MATEO, 'enrollment_agreement'), 'under_review'); assert.equal((await s.repo.listHistory(F.SCHOOL_MAPLE, ag.id)).length, 2);
  assert.deepEqual(await staffAct(s.d, PATEL, ag.id, 'waive'), { ok: false, error: 'reason_required' });
  assert.deepEqual(await staffAct(s.d, PATEL, ag.id, 'staff_complete'), { ok: false, error: 'policy_mismatch' });
  const w = await staffAct(s.d, PATEL, ag.id, 'waive', 'Agreement on file from sister campus.', 'internal: confirm with registrar'); assert.ok(w.ok && w.assignment.waiverReason && w.assignment.satisfiedBySubmissionId === null);
  const gp = await s.find(F.E_SOFIA, 'grade_placement_verification'); assert.deepEqual(await submitRequirement(s.d, s.ctx(F.ANA), F.SOFIA.portalId, null, gp.id, 'x', {}), { ok: false, error: 'bad_token' });
});

test('evidence intake (synthetic proofs): payment, contract, financial aid and tuition setup complete ONLY from typed system proof', async () => {
  const s = await setup(); const repo = s.repo; const at = NOW.toISOString();
  const packet = publishPacket({ id: 'pk-ev', schoolId: F.SCHOOL_HARBOR, academicYear: '2027-2028', version: 0, status: 'draft', publishedAt: null, items: [
    { key: 'pay', kind: 'payment', title: 'Pay', required: true, completionPolicy: 'verified_external_evidence', applies: {}, dependsOn: [] },
    { key: 'contract', kind: 'native_contract', title: 'Contract', required: true, completionPolicy: 'verified_external_evidence', applies: {}, dependsOn: [] },
    { key: 'aid', kind: 'financial_aid_application', title: 'Aid', required: true, completionPolicy: 'verified_external_evidence', applies: {}, dependsOn: [] },
    { key: 'tuition', kind: 'tuition_billing_setup', title: 'Tuition', required: true, completionPolicy: 'verified_external_evidence', applies: {}, dependsOn: [] } ] }, [], at);
  await repo.savePacket(packet);
  await materializeAssignments(repo, { packet, facts: { schoolId: F.SCHOOL_HARBOR, studentObjectId: F.PRIYA.objectId, enrollmentObjectId: 'enr-ev', academicYear: '2027-2028', program: null, grade: null, enrollmentType: null }, studentPermanentId: F.PRIYA.permanentId, enrollmentPermanentId: 'ENR-2027-0001', now: at });
  const get = async (k: string) => (await repo.listAssignments(F.SCHOOL_HARBOR, 'enr-ev')).find((a) => a.requirementKey === k)!;
  const proof = (type: any, ref: string, source: any = 'system') => ({ type, ref, verifiedAt: at, source });
  // a browser/parent claim has no entry point: guardians cannot submit these kinds, and the only completion path is the system intake
  for (const k of ['pay', 'contract', 'aid', 'tuition']) assert.equal(await state(s, { ...F.E_PRIYA, objectId: 'enr-ev' }, k), 'not_started');
  assert.deepEqual(await submitRequirement(s.d, { schoolId: F.SCHOOL_HARBOR, parentId: F.OMAR.parentId }, F.PRIYA.portalId, null, (await get('pay')).id, 'x', {}), { ok: false, error: 'not_found' });
  const cases: Array<[string, any, any]> = [['pay', 'payment_provider', 'contract_provider'], ['contract', 'contract_provider', 'payment_provider'], ['aid', 'financial_aid_record', 'billing_record'], ['tuition', 'billing_record', 'financial_aid_record']];
  for (const [k, good, wrong] of cases) {
    const a = await get(k);
    assert.deepEqual(await ingestEvidence(s.d, F.SCHOOL_HARBOR, a.id, proof(wrong, `r-${k}`)), { ok: false, error: 'evidence_type_mismatch' }, `${k} wrong type`);
    assert.deepEqual(await ingestEvidence(s.d, F.SCHOOL_HARBOR, a.id, proof(good, `r-${k}`, 'staff')), { ok: false, error: 'evidence_not_system_verified' }, `${k} staff-asserted`);
    assert.deepEqual(await ingestEvidence(s.d, F.SCHOOL_MAPLE, a.id, proof(good, `r-${k}`)), { ok: false, error: 'not_found' }, `${k} wrong school`);
    assert.equal((await get(k)).state, 'not_started');
    const ok = await ingestEvidence(s.d, F.SCHOOL_HARBOR, a.id, proof(good, `r-${k}`)); assert.ok(ok.ok && ok.state === 'completed' && ok.assignment.completedByKind === 'system', k);
    assert.equal((await get(k)).evidence.length, 1); assert.equal((await get(k)).satisfiedBySubmissionId, null);
    assert.deepEqual((await repo.listHistory(F.SCHOOL_HARBOR, a.id)).map((h) => [h.actorKind, h.actorId, h.event]), [['system', null, 'verify_evidence']]);
  }
  assert.deepEqual(await ingestEvidence(s.d, F.SCHOOL_HARBOR, (await get('pay')).id, proof('payment_provider', 'r-pay')), { ok: false, error: 'evidence_already_used' });   // replay
});

test('draft: locked values never stored; only unlocked known fields; not allowed once submitted', async () => {
  const s = await setup(); const a = await s.find(F.E_MATEO, 'emergency_contact'); const ctx = s.ctx(F.ANA);
  await saveDraft(s.d, ctx, F.MATEO.portalId, null, a.id, { n_ec_name: 'Marisol', n_stu_first: 'HACK', unknown: 'x', n_g_phone: 'draft-phone' });
  assert.deepEqual((await s.repo.getDraft(F.SCHOOL_MAPLE, a.id))!.answers, { n_ec_name: 'Marisol', n_g_phone: 'draft-phone' });
  const r = await s.post(F.ANA, F.MATEO, F.E_MATEO, 'emergency_contact'); assert.ok(r.result.ok);
  assert.deepEqual(await saveDraft(s.d, ctx, F.MATEO.portalId, null, a.id, { n_ec_name: 'late' }), { ok: false, error: 'illegal_from_state' });
});
