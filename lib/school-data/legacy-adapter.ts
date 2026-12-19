// Adapter over TODAY's tables (students/parents/families + guardian access). Pure over two small ports so it is fully
// unit-testable; ./pg-legacy.ts binds it to Postgres. Behaviour parity is the goal: wrapping existing reads in the port
// must not change what any parent sees.

import type { GuardianPermission } from '../guardian-access/policy.ts';
import { SchoolDataError, type EnrollmentRecord, type PortCapabilities, type PortContext, type SchoolDataPort, type StudentRecord } from './port.ts';

export interface LegacyStudentRow {
  id: string; familyId: string; schoolId: string; firstName: string; lastName: string; grade: string | null; status: string | null;
}
export interface LegacyReads {
  /** The family the (session) parent belongs to, scoped to the school. null if the parent isn't in that school. */
  getParentFamilyId(parentId: string, schoolId: string): Promise<string | null>;
  listFamilyStudents(familyId: string): Promise<LegacyStudentRow[]>;
  getStudent(studentId: string): Promise<LegacyStudentRow | null>;
}
/** Wraps lib/family-scope.parentMayAccessStudent (mode-aware: legacy rule or strict default-deny). */
export type AccessCheck = (parentId: string, studentId: string, permission: GuardianPermission) => Promise<boolean>;

const toRecord = (r: LegacyStudentRow): StudentRecord => ({
  portalStudentId: r.id, permanentStudentId: null, votelObjectId: null, schoolId: r.schoolId,
  firstName: r.firstName, lastName: r.lastName, grade: r.grade, status: r.status, source: 'legacy-contact-slots',
});

export function legacyContactSlotsPort(reads: LegacyReads, mayAccess: AccessCheck): SchoolDataPort {
  const capabilities: PortCapabilities = { enrollments: false, applications: false, writes: false };
  return {
    kind: 'legacy-contact-slots',
    capabilities,

    async listStudentsForGuardian(ctx: PortContext) {
      const familyId = await reads.getParentFamilyId(ctx.parentId, ctx.schoolId);
      if (!familyId) return [];
      const out: StudentRecord[] = [];
      for (const s of await reads.listFamilyStudents(familyId)) {
        if (s.schoolId !== ctx.schoolId || s.familyId !== familyId) continue;            // defence in depth: never trust the query alone
        if (await mayAccess(ctx.parentId, s.id, 'view_student')) out.push(toRecord(s));
      }
      return out;
    },

    async getStudent(ctx, studentKey, permission = 'view_student') {
      const s = await reads.getStudent(studentKey);
      if (!s || s.schoolId !== ctx.schoolId) return null;                                 // cross-school looks like "not found"
      const familyId = await reads.getParentFamilyId(ctx.parentId, ctx.schoolId);
      if (!familyId || s.familyId !== familyId) return null;                              // other family looks like "not found"
      if (!(await mayAccess(ctx.parentId, s.id, permission))) return null;               // forbidden looks like "not found"
      return toRecord(s);
    },

    async listEnrollments(): Promise<EnrollmentRecord[]> {
      // The legacy model has no enrollment records (status lives on the student). Never synthesize one.
      throw new SchoolDataError('not_supported');
    },
  };
}
