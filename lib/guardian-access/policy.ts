// Guardian -> student access policy. PURE (no DB): the Postgres binding is in ./pg.ts.
//
// Two modes, chosen per school (schools.settings.guardian_access_mode):
//   'legacy' (DEFAULT) — exactly today's lib/family-scope rule: a parent with NO parent_student_assignments rows may
//                        access every student in the family; with rows, only those. Kept so nothing changes until a
//                        school is deliberately moved.
//   'strict'           — DEFAULT-DENY. Being linked to a student in the CRM (or being in the same family) grants
//                        NOTHING. Access needs an explicit guardian_student_access row that is `active`, inside its
//                        effective window, for THIS school, and that carries the requested permission.
//
// Revocation is a status change; because every check reads the row (no cached claims) it applies on the next request.

export const GUARDIAN_PERMISSIONS = ['view_student', 'submit_forms', 'view_medical', 'view_financial', 'pickup'] as const;
export type GuardianPermission = (typeof GUARDIAN_PERMISSIONS)[number];
export type GuardianAccessMode = 'legacy' | 'strict';
export type GuardianAccessStatus = 'active' | 'pending' | 'revoked';

export interface GuardianAccessRow {
  schoolId: string;
  parentId: string;
  studentId: string;
  status: GuardianAccessStatus;
  permissions: readonly string[];
  effectiveFrom: Date | null;
  effectiveTo: Date | null;
}

export function parseAccessMode(v: unknown): GuardianAccessMode {
  return v === 'strict' ? 'strict' : 'legacy';
}

export type AccessDenyReason =
  | 'no_access_row' | 'not_active' | 'not_yet_effective' | 'expired' | 'permission_not_granted' | 'school_mismatch' | 'unknown_permission';
export type AccessDecision = { allowed: true } | { allowed: false; reason: AccessDenyReason };

export interface DecideInput {
  mode: GuardianAccessMode;
  schoolId: string;
  parentId: string;
  studentId: string;
  permission: GuardianPermission;
  /** strict: this parent's rows (any student). legacy: ignored. */
  rows: readonly GuardianAccessRow[];
  /** legacy: ids from parent_student_assignments; null = unrestricted (no rows). strict: ignored. */
  legacyAssignedStudentIds: readonly string[] | null;
  now: Date;
}

export function decideAccess(i: DecideInput): AccessDecision {
  if (!(GUARDIAN_PERMISSIONS as readonly string[]).includes(i.permission)) return { allowed: false, reason: 'unknown_permission' };
  if (i.mode === 'legacy') {
    // Identical to lib/family-scope.parentMayAccessStudent.
    return i.legacyAssignedStudentIds === null || i.legacyAssignedStudentIds.includes(i.studentId)
      ? { allowed: true } : { allowed: false, reason: 'no_access_row' };
  }
  const row = i.rows.find((r) => r.parentId === i.parentId && r.studentId === i.studentId);
  if (!row) return { allowed: false, reason: 'no_access_row' };
  if (row.schoolId !== i.schoolId) return { allowed: false, reason: 'school_mismatch' };
  if (row.status !== 'active') return { allowed: false, reason: 'not_active' };
  if (row.effectiveFrom && row.effectiveFrom.getTime() > i.now.getTime()) return { allowed: false, reason: 'not_yet_effective' };
  if (row.effectiveTo && row.effectiveTo.getTime() <= i.now.getTime()) return { allowed: false, reason: 'expired' };
  if (!row.permissions.includes(i.permission)) return { allowed: false, reason: 'permission_not_granted' };
  return { allowed: true };
}

/** Filter a student list down to those this parent may access (strict: per-student permission check). */
export function filterAccessible<T extends { id: string }>(students: readonly T[], base: Omit<DecideInput, 'studentId'>): T[] {
  return students.filter((s) => decideAccess({ ...base, studentId: s.id }).allowed);
}
