import test from 'node:test';
import assert from 'node:assert/strict';
import { validateSchemaMap, resolveStudentRefs, groupByStudent, enrollmentChain, type NativeSchemaMap } from '../native-schema.ts';

const U = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const good: NativeSchemaMap = {
  student: { objectKey: 'students', permanentIdField: 'student_id', fields: {} },
  application: { objectKey: 'applications', permanentIdField: 'application_id', fields: {}, studentRef: 'student_ref' },
  enrollment: { objectKey: 'enrollments', permanentIdField: 'enrollment_id', fields: {}, studentRef: 'student_ref', applicationRef: 'application_ref', priorEnrollmentRef: 'prior_ref' },
};
const students = [{ id: U(1), fields: { student_id: 'STU-1' } }, { id: U(2), fields: { student_id: 'STU-2' } }];

test('schema map: keys are validated config; sandbox names are rejected as production keys', () => {
  assert.deepEqual(validateSchemaMap(good), []);
  const bad = { ...good, enrollment: { ...good.enrollment, studentRef: 'Bad Key!' } };
  assert.ok(validateSchemaMap(bad).some((e) => e.includes('enrollment.studentRef')));
  assert.ok(validateSchemaMap({ ...good, student: { ...good.student, objectKey: 'custom_test_students' } }).length > 0);
});
test('one-to-many: several applications/enrollments resolve to the same Student by native UUID', () => {
  const apps = [{ id: U(10), fields: { student_ref: U(1) } }, { id: U(11), fields: { student_ref: U(1) } }, { id: U(12), fields: { student_ref: U(2) } }];
  const { links, issues } = resolveStudentRefs(apps, 'student_ref', null, students, 'student_id');
  assert.deepEqual(issues, []);
  assert.deepEqual(groupByStudent(links).get(U(1)), [U(10), U(11)]);
  assert.deepEqual(groupByStudent(links).get(U(2)), [U(12)]);
});
test('native ref and permanent id must agree; mismatch is surfaced, not linked', () => {
  const kids = [{ id: U(20), fields: { student_ref: U(1), student_id: 'STU-2' } }, { id: U(21), fields: { student_ref: U(1), student_id: 'STU-1' } }];
  const { links, issues } = resolveStudentRefs(kids, 'student_ref', 'student_id', students, 'student_id');
  assert.equal(links.has(U(20)), false); assert.equal(links.get(U(21)), U(1));
  assert.deepEqual(issues.map((i) => i.code), ['permanent_id_mismatch']);
});
test('bad references never link: not-uuid, dangling target, missing required', () => {
  const kids = [{ id: U(30), fields: { student_ref: 'nope' } }, { id: U(31), fields: { student_ref: U(99) } }, { id: U(32), fields: {} }];
  const { links, issues } = resolveStudentRefs(kids, 'student_ref', null, students, 'student_id');
  assert.equal(links.size, 0);
  assert.deepEqual(issues.map((i) => i.code), ['ref_not_uuid', 'ref_target_missing', 'ref_missing_required']);
});
test('shared guardian contacts are never used to infer a student link', () => {
  const kids = [{ id: U(40), fields: { guardian_contact_ids: ['g1'] } }];
  assert.equal(resolveStudentRefs(kids, 'student_ref', null, students, 'student_id').links.size, 0);
});
test('prior-enrollment chain: self references and cycles are detected', () => {
  const enr = [{ id: U(50), fields: { prior_ref: U(51) } }, { id: U(51), fields: { prior_ref: U(50) } }, { id: U(52), fields: { prior_ref: U(52) } }, { id: U(53), fields: { prior_ref: U(50) } }];
  const { prior, cycles } = enrollmentChain(enr, 'prior_ref');
  assert.equal(prior.get(U(53)), U(50));
  assert.ok(cycles.includes(U(50)) && cycles.includes(U(52)));
});
