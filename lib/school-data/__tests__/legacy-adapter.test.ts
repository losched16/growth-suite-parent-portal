import test from 'node:test';
import assert from 'node:assert/strict';
import { decideAccess, type GuardianAccessRow } from '../../guardian-access/policy.ts';
import { legacyContactSlotsPort, type LegacyReads, type LegacyStudentRow, type AccessCheck } from '../legacy-adapter.ts';
import { SchoolDataError } from '../port.ts';

const S = 'school-A', S2 = 'school-B';
const kids: LegacyStudentRow[] = [
  { id: 'k1', familyId: 'famA', schoolId: S, firstName: 'Ana', lastName: 'Lee', grade: 'K', status: 'enrolled' },
  { id: 'k2', familyId: 'famA', schoolId: S, firstName: 'Ben', lastName: 'Lee', grade: '2', status: 'enrolled' },
  { id: 'k3', familyId: 'famB', schoolId: S, firstName: 'Cy', lastName: 'Ng', grade: '1', status: 'enrolled' },
  { id: 'x1', familyId: 'famX', schoolId: S2, firstName: 'Zed', lastName: 'Ox', grade: '3', status: 'enrolled' },
];
const parents: Record<string, { familyId: string; schoolId: string }> = { pA: { familyId: 'famA', schoolId: S }, pB: { familyId: 'famB', schoolId: S }, pX: { familyId: 'famX', schoolId: S2 } };
const reads: LegacyReads = {
  async getParentFamilyId(pid, sid) { const p = parents[pid]; return p && p.schoolId === sid ? p.familyId : null; },
  async listFamilyStudents(f) { return kids.filter((k) => k.familyId === f); },
  async getStudent(id) { return kids.find((k) => k.id === id) ?? null; },
};
// Legacy rule: no assignment rows = unrestricted; assignments restrict.
const legacyAccess = (assigned: Record<string, string[] | null>): AccessCheck => async (pid, sid, permission) =>
  decideAccess({ mode: 'legacy', schoolId: S, parentId: pid, studentId: sid, permission, rows: [], legacyAssignedStudentIds: assigned[pid] ?? null, now: new Date() }).allowed;
const strictAccess = (rows: GuardianAccessRow[]): AccessCheck => async (pid, sid, permission) =>
  decideAccess({ mode: 'strict', schoolId: S, parentId: pid, studentId: sid, permission, rows, legacyAssignedStudentIds: null, now: new Date('2026-12-20') }).allowed;
const row = (o: Partial<GuardianAccessRow>): GuardianAccessRow => ({ schoolId: S, parentId: 'pA', studentId: 'k1', status: 'active', permissions: ['view_student'], effectiveFrom: null, effectiveTo: null, ...o });

test('legacy parity: an unrestricted parent sees exactly their family, nobody else', async () => {
  const port = legacyContactSlotsPort(reads, legacyAccess({}));
  assert.deepEqual((await port.listStudentsForGuardian({ schoolId: S, parentId: 'pA' })).map((s) => s.portalStudentId), ['k1', 'k2']);
  assert.deepEqual((await port.listStudentsForGuardian({ schoolId: S, parentId: 'pB' })).map((s) => s.portalStudentId), ['k3']);
});

test('legacy parity: a restricted (blended-family) parent sees only assigned students', async () => {
  const port = legacyContactSlotsPort(reads, legacyAccess({ pA: ['k2'] }));
  assert.deepEqual((await port.listStudentsForGuardian({ schoolId: S, parentId: 'pA' })).map((s) => s.portalStudentId), ['k2']);
  assert.equal(await port.getStudent({ schoolId: S, parentId: 'pA' }, 'k1'), null);
});

test('no existence oracle: other family, other school and forbidden all read as null', async () => {
  const port = legacyContactSlotsPort(reads, legacyAccess({}));
  assert.equal(await port.getStudent({ schoolId: S, parentId: 'pA' }, 'k3'), null);       // another family, same school
  assert.equal(await port.getStudent({ schoolId: S, parentId: 'pA' }, 'x1'), null);       // another school
  assert.equal(await port.getStudent({ schoolId: S2, parentId: 'pA' }, 'k1'), null);      // session school disagrees with parent's school
  assert.equal(await port.getStudent({ schoolId: S, parentId: 'ghost' }, 'k1'), null);    // unknown parent
  assert.equal(await port.getStudent({ schoolId: S, parentId: 'pA' }, 'missing'), null);
  assert.deepEqual(await port.listStudentsForGuardian({ schoolId: S2, parentId: 'pA' }), []);
});

test('strict mode through the same port: default-deny, per-student permission', async () => {
  const none = legacyContactSlotsPort(reads, strictAccess([]));
  assert.deepEqual(await none.listStudentsForGuardian({ schoolId: S, parentId: 'pA' }), [], 'family membership alone grants nothing');
  const one = legacyContactSlotsPort(reads, strictAccess([row({}), row({ studentId: 'k2', status: 'revoked' })]));
  assert.deepEqual((await one.listStudentsForGuardian({ schoolId: S, parentId: 'pA' })).map((s) => s.portalStudentId), ['k1']);
  assert.equal(await one.getStudent({ schoolId: S, parentId: 'pA' }, 'k1', 'view_medical'), null, 'permission not granted');
});

test('records carry the adapter source and no invented identifiers', async () => {
  const port = legacyContactSlotsPort(reads, legacyAccess({}));
  const [s] = await port.listStudentsForGuardian({ schoolId: S, parentId: 'pA' });
  assert.equal(s.source, 'legacy-contact-slots');
  assert.equal(s.permanentStudentId, null);
  assert.equal(s.votelObjectId, null);
});

test('enrollments are not supported by the legacy adapter (never synthesized)', async () => {
  const port = legacyContactSlotsPort(reads, legacyAccess({}));
  assert.equal(port.capabilities.enrollments, false);
  await assert.rejects(() => (port.listEnrollments as unknown as () => Promise<unknown>)(), (e: unknown) => e instanceof SchoolDataError && e.code === 'not_supported');
});
