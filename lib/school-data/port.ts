// SchoolDataPort — the ONE interface portal pages and authorization code use to read school people-data
// (guardians, students, enrollments), so the backing store can change without touching UI or business logic:
//
//   'legacy-contact-slots' — today: students/parents tables derived from contact Student 1..N fields.   (this milestone)
//   'read-model'           — Approach B: a synchronized read model fed by Votel workflow webhooks.        (later)
//   'object-api'           — Approach A: Votel custom-object API.                                         (BLOCKED on Votel)
//
// Rules for every adapter:
//   * Every method takes a verified `ctx` (school + parent from the SESSION, never from the request).
//   * Reads return only what that guardian may see: the adapter applies guardian access itself, so a caller cannot
//     forget to filter.
//   * Records may carry several identifiers; nothing outside an adapter should assume which one is authoritative.
// M1 is read-only on purpose: writes need the Votel object API and are defined later.

import type { GuardianPermission } from '../guardian-access/policy.ts';

export type AdapterKind = 'legacy-contact-slots' | 'read-model' | 'object-api' | 'native-mcp' | 'fixture';

export interface PortContext { schoolId: string; parentId: string }

export interface StudentRecord {
  /** Portal row id (students.id). Stable anchor for sessions, submissions and files. */
  portalStudentId: string | null;
  /** Permanent Student ID from Growth Suite (null until the identity map is populated). */
  permanentStudentId: string | null;
  /** Votel custom-object record id (null for legacy). */
  votelObjectId: string | null;
  schoolId: string;
  firstName: string;
  lastName: string;
  grade: string | null;
  status: string | null;
  /** ISO date (YYYY-MM-DD) when known. Only ever returned to guardians authorized for this student. */
  dateOfBirth?: string | null;
  source: AdapterKind;
}

export interface EnrollmentRecord {
  enrollmentId: string;
  studentKey: string;            // the id the adapter resolves students by (portalStudentId for legacy)
  academicYear: string;
  status: string | null;
  source: AdapterKind;
  /** Native-object adapters only (all optional; legacy never sets them). */
  permanentEnrollmentId?: string | null;
  votelObjectId?: string | null;
  studentObjectId?: string | null;       // native Student record UUID (authoritative internal relationship)
  applicationObjectId?: string | null;
  priorEnrollmentObjectId?: string | null;
  /** Targeting facts for requirement resolution (native Enrollment fields). null/undefined = not recorded; never guessed. */
  program?: string | null;
  gradeAtEntry?: string | null;
  enrollmentType?: 'new' | 'returning' | null;
}

export interface ApplicationRecord {
  applicationKey: string;                // permanent Application ID where present, else native id
  permanentApplicationId: string | null;
  votelObjectId: string | null;
  studentObjectId: string | null;
  status: string | null;
  source: AdapterKind;
}

export interface PortCapabilities {
  enrollments: boolean;
  applications: boolean;
  writes: boolean;
}

export type PortErrorCode = 'not_supported' | 'forbidden' | 'not_found';
export class SchoolDataError extends Error {
  readonly code: PortErrorCode;
  constructor(code: PortErrorCode) { super(`school-data:${code}`); this.name = 'SchoolDataError'; this.code = code; }
}

/** The SIGNED-IN guardian's own profile (never another guardian's). */
export interface GuardianProfile { parentId: string; fullName: string; email: string | null; phone: string | null }

export interface SchoolDataPort {
  readonly kind: AdapterKind;
  readonly capabilities: PortCapabilities;
  /** Students this guardian may see (permission `view_student`). */
  listStudentsForGuardian(ctx: PortContext): Promise<StudentRecord[]>;
  /** One student, or null when it doesn't exist OR the guardian may not access it (no existence oracle). */
  getStudent(ctx: PortContext, studentKey: string, permission?: GuardianPermission): Promise<StudentRecord | null>;
  /** Throws SchoolDataError('not_supported') where the adapter cannot provide enrollments. */
  listEnrollments(ctx: PortContext, studentKey: string): Promise<EnrollmentRecord[]>;
  /** Optional: adapters with `capabilities.applications` implement it. Same access rules as getStudent. */
  /** Optional: the authenticated guardian's own profile, for prefill. */
  getGuardianProfile?(ctx: PortContext): Promise<GuardianProfile | null>;
  listApplications?(ctx: PortContext, studentKey: string): Promise<ApplicationRecord[]>;
}
