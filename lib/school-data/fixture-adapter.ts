// SchoolDataPort over SYNTHETIC native-shaped records. Authorization is DEFAULT-DENY (guardian_student_access semantics via
// decideAccess in strict mode): a shared CRM contact, a shared surname or a shared family grants nothing. Identity is by native
// UUID + permanent business id; records with a malformed permanent id, a wrong school or a dangling reference are never returned.
import { decideAccess, type GuardianAccessRow, type GuardianPermission } from '../guardian-access/policy.ts';
import type { FxEnrollment, FxGuardian, FxStudent } from './fixtures/synthetic-schools.ts';
import type { EnrollmentRecord, PortContext, SchoolDataPort, StudentRecord } from './port.ts';

export interface FixtureData { students: FxStudent[]; enrollments: FxEnrollment[]; guardians: FxGuardian[]; accessRows: GuardianAccessRow[] }
const PERM_STUDENT = /^STU-\d{4}-\d{4}$/;
const PERM_ENROLLMENT = /^ENR-\d{4}-\d{4}$/;
const YEAR = /^\d{4}-\d{4}$/;

export function createFixturePort(data: FixtureData, now: () => Date = () => new Date()): SchoolDataPort {
  const studentByObj = new Map(data.students.map((s) => [s.objectId, s]));
  const validStudent = (s: FxStudent) => PERM_STUDENT.test(s.permanentId);
  const validEnrollment = (e: FxEnrollment) => {
    const s = studentByObj.get(e.studentObjectId);
    return !!s && validStudent(s) && s.schoolId === e.schoolId && PERM_ENROLLMENT.test(e.permanentId) && YEAR.test(e.academicYear);
  };
  const guardianOk = (ctx: PortContext) => data.guardians.some((g) => g.parentId === ctx.parentId && g.schoolId === ctx.schoolId);
  const may = (ctx: PortContext, s: FxStudent, permission: GuardianPermission) =>
    guardianOk(ctx) && s.schoolId === ctx.schoolId && validStudent(s) &&
    decideAccess({ mode: 'strict', schoolId: ctx.schoolId, parentId: ctx.parentId, studentId: s.portalId, permission, rows: data.accessRows.filter((r) => r.parentId === ctx.parentId), legacyAssignedStudentIds: null, now: now() }).allowed;
  const toStudent = (s: FxStudent): StudentRecord => ({ portalStudentId: s.portalId, permanentStudentId: s.permanentId, votelObjectId: s.objectId, schoolId: s.schoolId, firstName: s.firstName, lastName: s.lastName, grade: s.grade, status: s.status, dateOfBirth: s.dateOfBirth, source: 'fixture' });
  const toEnrollment = (e: FxEnrollment, s: FxStudent): EnrollmentRecord => ({
    enrollmentId: e.permanentId, studentKey: s.portalId, academicYear: e.academicYear, status: e.status, source: 'fixture',
    permanentEnrollmentId: e.permanentId, votelObjectId: e.objectId, studentObjectId: e.studentObjectId, priorEnrollmentObjectId: e.priorEnrollmentObjectId,
    program: e.program, gradeAtEntry: e.grade, enrollmentType: e.enrollmentType,
  });
  const byKey = (key: string) => data.students.find((s) => s.portalId === key) ?? null;

  return {
    kind: 'fixture',
    capabilities: { enrollments: true, applications: false, writes: false },
    async getGuardianProfile(ctx) {
      const g = data.guardians.find((x) => x.parentId === ctx.parentId && x.schoolId === ctx.schoolId);      // self only, school-scoped
      return g ? { parentId: g.parentId, fullName: g.name, email: g.email, phone: g.phone } : null;
    },
    async listStudentsForGuardian(ctx) { return data.students.filter((s) => may(ctx, s, 'view_student')).map(toStudent); },
    async getStudent(ctx, studentKey, permission = 'view_student') {
      const s = byKey(studentKey);
      return s && may(ctx, s, permission) ? toStudent(s) : null;          // unknown / unauthorized / other school: all null
    },
    async listEnrollments(ctx, studentKey) {
      const s = byKey(studentKey);
      if (!s || !may(ctx, s, 'view_student')) return [];                  // no existence oracle: same answer as "none"
      return data.enrollments.filter((e) => e.studentObjectId === s.objectId && e.schoolId === ctx.schoolId && validEnrollment(e)).map((e) => toEnrollment(e, s));
    },
  };
}
