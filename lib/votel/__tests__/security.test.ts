import test from 'node:test';
import assert from 'node:assert/strict';
import { authorizeVotelRequest, VotelAuthzError } from '../authz.ts';
import { submitVotelForm, VotelSubmitError, computeWritableFields } from '../submit.ts';
import { loadVotelPrefill } from '../prefill.ts';
import { ID, world, lead } from './fixtures.ts';

const key = (n: number) => `idem-key-0000000${n}`.padEnd(20, 'x');
const authzCode = async (p: Promise<unknown>) => { try { await p; return 'NO_ERROR'; } catch (e) { return e instanceof VotelAuthzError ? e.code : `OTHER:${(e as Error).message}`; } };

// ---------------------------------------------------------------- R1: another family cannot be accessed
test('R1 another family cannot be accessed (claims, assignment, student, contact)', async () => {
  const w = world();
  // Family B's parent presenting family A's identity in a forged-looking claim set: DB disagrees.
  assert.equal(await authzCode(authorizeVotelRequest({ ...w.claimsB, family_id: ID.famA }, { assignmentId: ID.assignFamily }, w.mapping)), 'family_mismatch');
  assert.equal(await authzCode(authorizeVotelRequest({ ...w.claimsB, school_id: ID.otherSchool }, { assignmentId: ID.assignFamily }, w.mapping)), 'school_mismatch');
  // An assignment pinned to family A is not usable by family B.
  assert.equal(await authzCode(authorizeVotelRequest(w.claimsB, { assignmentId: ID.assignStu1 }, w.mapping)), 'assignment_scope_mismatch');
  // Family B's parent naming family A's student on an open (all-families) assignment.
  assert.equal(await authzCode(authorizeVotelRequest(w.claimsB, { assignmentId: ID.assignFamily, studentId: ID.stuA1 }, w.mapping)), 'student_not_in_family');
  // Cross-tenant assignment looks like "not found" (no existence oracle).
  w.mapping.assignments.set('e0000000-0000-4000-8000-0000000000ff', { ...w.mapping.assignments.get(ID.assignFamily)!, id: 'e0000000-0000-4000-8000-0000000000ff', schoolId: ID.otherSchool });
  assert.equal(await authzCode(authorizeVotelRequest(w.claimsA, { assignmentId: 'e0000000-0000-4000-8000-0000000000ff' }, w.mapping)), 'assignment_not_found');
  // Unpublished / unapproved forms are closed.
  w.mapping.assignments.get(ID.assignFamily)!.status = 'unpublished';
  assert.equal(await authzCode(authorizeVotelRequest(w.claimsA, { assignmentId: ID.assignFamily }, w.mapping)), 'assignment_not_open');
  w.mapping.assignments.get(ID.assignFamily)!.status = 'published';
  w.mapping.imports[0].status = 'pending_review';
  assert.equal(await authzCode(authorizeVotelRequest(w.claimsA, { assignmentId: ID.assignFamily }, w.mapping)), 'form_not_approved');
});

test('R1b a family can only ever resolve to its OWN contact; family B data never reaches family A prefill', async () => {
  const w = world();
  const a = await authorizeVotelRequest(w.claimsA, { assignmentId: ID.assignFamily }, w.mapping);
  assert.equal(a.familyContactId, ID.contactA);
  const b = await authorizeVotelRequest(w.claimsB, { assignmentId: ID.assignFamB }, w.mapping);
  assert.equal(b.familyContactId, ID.contactB);
  const pre = await loadVotelPrefill(a, w.votel);
  assert.ok(!JSON.stringify(pre).includes('FAMILY-B-SECRET'));
  assert.ok(!w.votel.reads.includes(ID.contactB), 'family B contact was never even fetched');
});

test('R1c restricted parent (parent_student_assignments) cannot reach a sibling they are not assigned', async () => {
  const w = world();
  w.mapping.restricted.set(ID.parentA, new Set([ID.stuA1]));
  assert.equal(await authzCode(authorizeVotelRequest(w.claimsA, { assignmentId: ID.assignFamily, studentId: ID.stuA2 }, w.mapping)), 'student_forbidden');
  const ctx = await authorizeVotelRequest(w.claimsA, { assignmentId: ID.assignFamily }, w.mapping);
  assert.deepEqual([...ctx.allowedSlots], [1], 'family-level request only exposes slot 1');
  const pre = await loadVotelPrefill(ctx, w.votel);
  assert.equal(pre.custom_student_1_allergies, 'Peanuts');
  assert.equal('custom_student_2_allergies' in pre, false, 'sibling slot is omitted from prefill');
});

test('R1d co-parent: standard fields from own contact, custom fields from family primary', async () => {
  const w = world();
  w.votel.leads.set(ID.contactA2, lead(ID.contactA2, { first_name: 'Coparent', custom_fields: {} }));
  const ctx = await authorizeVotelRequest({ parent_id: ID.parentA2, school_id: ID.school, family_id: ID.famA }, { assignmentId: ID.assignFamily }, w.mapping);
  assert.equal(ctx.ownContactId, ID.contactA2); assert.equal(ctx.familyContactId, ID.contactA);
  const pre = await loadVotelPrefill(ctx, w.votel);
  assert.equal(pre.first_name, 'Coparent'); assert.equal(pre.custom_student_1_allergies, 'Peanuts');
});

test('unmapped parent contact fails closed', async () => {
  const w = world();
  w.mapping.parents.get(ID.parentA)!.votelContactId = null;
  assert.equal(await authzCode(authorizeVotelRequest(w.claimsA, { assignmentId: ID.assignFamily }, w.mapping)), 'contact_unmapped');
});

// ---------------------------------------------------------------- R4: browser-supplied contact id cannot redirect the update
test('R4 browser-supplied contact/account ids are rejected and can never redirect the write', async () => {
  for (const evil of ['contact_id', 'contactId', 'lead_id', 'account_id', 'votel_contact_id', ID.contactB]) {
    const w = world();
    await assert.rejects(
      () => submitVotelForm({ claims: w.claimsA, assignmentId: ID.assignFamily, idempotencyKey: key(1), answers: { n_s1a: 'Shellfish', [evil]: ID.contactB } }, w.deps),
      (e: VotelSubmitError) => e.code === 'unknown_field' && evil in e.details,
    );
    assert.equal(w.votel.writes.length, 0, `${evil}: nothing written`);
    assert.equal(w.subs.rows.size, 0, `${evil}: nothing persisted`);
  }
  // Happy path: the only contact ever written is the server-derived one.
  const w = world();
  const r = await submitVotelForm({ claims: w.claimsA, assignmentId: ID.assignFamily, idempotencyKey: key(2), answers: { n_s1a: 'Shellfish' } }, w.deps);
  assert.equal(r.syncStatus, 'synced');
  assert.deepEqual(w.votel.writes.map((x) => x.contactId), [ID.contactA]);
  assert.equal(w.votel.leads.get(ID.contactB)!.custom_fields.custom_student_1_allergies, 'FAMILY-B-SECRET');
});

// ---------------------------------------------------------------- R2: unrelated sibling field cannot be overwritten
test('R2 only the targeted field changes; sibling-student and unrelated fields are untouched', async () => {
  const w = world();
  const before = structuredClone(w.votel.leads.get(ID.contactA)!.custom_fields);
  const r = await submitVotelForm({ claims: w.claimsA, assignmentId: ID.assignStu1, studentId: ID.stuA1, idempotencyKey: key(3),
    // Browser also submits a value for Student 2's allergies (field exists on the form, wrong slot for this student).
    answers: { n_s1a: 'Shellfish', n_s2a: 'OVERWRITTEN' } }, w.deps);
  assert.equal(r.syncStatus, 'synced');
  assert.deepEqual(w.votel.writes[0].fields, { custom_student_1_allergies: 'Shellfish' }, 'patch is exactly one key');
  const after = w.votel.leads.get(ID.contactA)!.custom_fields;
  for (const [k, v] of Object.entries(before)) if (k !== 'custom_student_1_allergies') assert.equal(after[k], v, `${k} unchanged`);
  assert.equal(after.custom_student_2_allergies, 'None');
});

test('R2b a destructive/replace-style write is DETECTED and never reported synced', async () => {
  const w = world(); w.votel.mode = 'clobber_siblings';
  const r = await submitVotelForm({ claims: w.claimsA, assignmentId: ID.assignFamily, idempotencyKey: key(4), answers: { n_s1a: 'Shellfish' } }, w.deps);
  assert.equal(r.syncStatus, 'unverified');
  assert.match(r.syncError ?? '', /^sibling_fields_changed:/);
});

test('computeWritableFields: slot scope, approval list, standard fields, blanks', async () => {
  const w = world();
  const ctx = await authorizeVotelRequest(w.claimsA, { assignmentId: ID.assignStu1, studentId: ID.stuA1 }, w.mapping);
  const out = computeWritableFields(ctx, { n_s1a: 'x', n_s2a: 'y', n_first: 'Hacked', n_email: 'a@b.co', n_ecn: '', n_notes: 'free text', n_consent: 'true' });
  assert.deepEqual(out, { custom_student_1_allergies: 'x' });
  ctx.form.writableContactFields = ['custom_student_1_allergies'];                 // school approved only this one
  assert.deepEqual(computeWritableFields(ctx, { n_s1a: 'x', n_ecn: 'Mallory' }), { custom_student_1_allergies: 'x' });
});

// ---------------------------------------------------------------- R3: unmapped fields cannot be modified
test('R3 unmapped / locked / unknown fields cannot modify the contact', async () => {
  const w = world();
  // Unmapped + consent answers persist as submission data but produce NO contact change.
  const r = await submitVotelForm({ claims: w.claimsA, assignmentId: ID.assignFamily, idempotencyKey: key(5), answers: { n_notes: 'hi', n_consent: 'true' } }, w.deps);
  assert.equal(r.syncStatus, 'no_changes'); assert.equal(w.votel.writes.length, 0);
  assert.deepEqual(w.subs.rows.get(r.submissionId)!.answers, { n_notes: 'hi', n_consent: 'true' });
  // Locked standard (identity) fields: a tampered value is an error, not a silent drop, and not written.
  for (const f of ['n_first', 'n_last', 'n_email', 'n_phone']) {
    await assert.rejects(() => submitVotelForm({ claims: w.claimsA, assignmentId: ID.assignFamily, idempotencyKey: key(6), answers: { [f]: 'tamper@example.invalid' } }, w.deps),
      (e: VotelSubmitError) => e.code === 'validation' && e.details[f] === 'field is locked');
  }
  // A real contact field that is NOT on the form cannot be addressed.
  await assert.rejects(() => submitVotelForm({ claims: w.claimsA, assignmentId: ID.assignFamily, idempotencyKey: key(7), answers: { custom_grade: '99', custom_student_1_allergies: 'x' } }, w.deps),
    (e: VotelSubmitError) => e.code === 'unknown_field');
  assert.equal(w.votel.leads.get(ID.contactA)!.custom_fields.custom_grade, '3');
  assert.equal(w.votel.writes.length, 0);
});

test('validation failures write nothing and persist nothing', async () => {
  const w = world();
  await assert.rejects(() => submitVotelForm({ claims: w.claimsA, assignmentId: ID.assignFamily, idempotencyKey: key(8), answers: { n_ecp: 'not a phone' } }, w.deps),
    (e: VotelSubmitError) => e.code === 'validation');
  await assert.rejects(() => submitVotelForm({ claims: w.claimsA, assignmentId: ID.assignFamily, idempotencyKey: 'short', answers: {} }, w.deps),
    (e: VotelSubmitError) => e.code === 'bad_idempotency_key');
  assert.equal(w.subs.rows.size, 0); assert.equal(w.votel.writes.length, 0);
});
