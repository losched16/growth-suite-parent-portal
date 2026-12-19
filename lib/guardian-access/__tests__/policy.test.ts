import test from 'node:test';
import assert from 'node:assert/strict';
import { decideAccess, filterAccessible, parseAccessMode, type GuardianAccessRow, type DecideInput } from '../policy.ts';

const S = 'school-1', P = 'parent-1', ST1 = 'stu-1', ST2 = 'stu-2';
const now = new Date('2026-12-20T12:00:00Z');
const row = (o: Partial<GuardianAccessRow> = {}): GuardianAccessRow => ({
  schoolId: S, parentId: P, studentId: ST1, status: 'active', permissions: ['view_student', 'submit_forms'], effectiveFrom: null, effectiveTo: null, ...o,
});
const base = (o: Partial<DecideInput> = {}): DecideInput => ({
  mode: 'strict', schoolId: S, parentId: P, studentId: ST1, permission: 'view_student', rows: [], legacyAssignedStudentIds: null, now, ...o,
});
const why = (i: DecideInput) => { const d = decideAccess(i); return d.allowed ? 'ALLOW' : d.reason; };

test('mode parsing: anything but exactly "strict" is legacy (safe default = no behaviour change)', () => {
  assert.equal(parseAccessMode('strict'), 'strict');
  for (const v of [undefined, null, '', 'STRICT', 'on', true, 1]) assert.equal(parseAccessMode(v), 'legacy');
});

test('legacy mode reproduces lib/family-scope exactly: no rows = unrestricted, rows = only those', () => {
  assert.equal(why(base({ mode: 'legacy', legacyAssignedStudentIds: null })), 'ALLOW');
  assert.equal(why(base({ mode: 'legacy', legacyAssignedStudentIds: [ST1] })), 'ALLOW');
  assert.equal(why(base({ mode: 'legacy', legacyAssignedStudentIds: [ST2] })), 'no_access_row');
  assert.equal(why(base({ mode: 'legacy', legacyAssignedStudentIds: [] })), 'no_access_row');
});

test('strict mode is default-deny: same family / CRM link / legacy unrestricted state grant nothing', () => {
  assert.equal(why(base({ rows: [], legacyAssignedStudentIds: null })), 'no_access_row');
  // a row for a SIBLING does not leak access to this student
  assert.equal(why(base({ rows: [row({ studentId: ST2 })] })), 'no_access_row');
  // a row belonging to ANOTHER parent does not count
  assert.equal(why(base({ rows: [row({ parentId: 'someone-else' })] })), 'no_access_row');
});

test('strict: only an active, in-window, same-school row with the requested permission allows', () => {
  assert.equal(why(base({ rows: [row()] })), 'ALLOW');
  assert.equal(why(base({ rows: [row()], permission: 'submit_forms' })), 'ALLOW');
  assert.equal(why(base({ rows: [row()], permission: 'view_medical' })), 'permission_not_granted');
  assert.equal(why(base({ rows: [row()], permission: 'view_financial' })), 'permission_not_granted');
  assert.equal(why(base({ rows: [row({ status: 'pending' })] })), 'not_active');
  assert.equal(why(base({ rows: [row({ status: 'revoked' })] })), 'not_active');
  assert.equal(why(base({ rows: [row({ schoolId: 'other-school' })] })), 'school_mismatch');
});

test('strict: effective window is half-open [from, to) and revocation applies on the very next decision', () => {
  assert.equal(why(base({ rows: [row({ effectiveFrom: new Date('2026-12-21T00:00:00Z') })] })), 'not_yet_effective');
  assert.equal(why(base({ rows: [row({ effectiveFrom: now })] })), 'ALLOW');
  assert.equal(why(base({ rows: [row({ effectiveTo: now })] })), 'expired');
  assert.equal(why(base({ rows: [row({ effectiveTo: new Date('2026-12-20T12:00:01Z') })] })), 'ALLOW');
  const rows = [row()];
  assert.equal(why(base({ rows })), 'ALLOW');
  rows[0] = { ...rows[0], status: 'revoked' };   // same decision function, no cache
  assert.equal(why(base({ rows })), 'not_active');
});

test('separated families: different permissions per student for the same parent', () => {
  const rows = [row({ studentId: ST1, permissions: ['view_student', 'view_medical'] }), row({ studentId: ST2, permissions: ['view_student'] })];
  assert.equal(why(base({ rows, studentId: ST1, permission: 'view_medical' })), 'ALLOW');
  assert.equal(why(base({ rows, studentId: ST2, permission: 'view_medical' })), 'permission_not_granted');
});

test('unknown permission names are denied in both modes (typos can never allow)', () => {
  const bad = 'view_everything' as never;
  assert.equal(why(base({ rows: [row({ permissions: ['view_everything'] })], permission: bad })), 'unknown_permission');
  assert.equal(why(base({ mode: 'legacy', permission: bad })), 'unknown_permission');
});

test('filterAccessible returns only permitted students', () => {
  const students = [{ id: ST1 }, { id: ST2 }];
  const { studentId: _s, ...b } = base({ rows: [row()] });
  void _s;
  assert.deepEqual(filterAccessible(students, b).map((s) => s.id), [ST1]);
});
