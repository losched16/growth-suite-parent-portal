// SYNTHETIC data only. Every name, id and email here is invented (emails use the reserved .test TLD). Shapes mirror the
// native Growth Suite objects (Student / Enrollment) plus the portal-owned guardian access rows. Nothing here may be
// imported by production code paths: see ./../fixture-guard.ts.
import type { GuardianAccessRow } from '../../guardian-access/policy.ts';
import type { EnrollmentType, PacketConfig } from '../../enrollment-requirements/types.ts';
import { formRefFor } from '../../enrollment-requirements/native-forms.ts';

const uuid = (kind: number, n: number) => `${kind.toString(16).padStart(8, '0')}-0000-4000-8000-${n.toString().padStart(12, '0')}`;
export const SCHOOL_MAPLE = uuid(0x5e1, 1);
export const SCHOOL_HARBOR = uuid(0x5e1, 2);
export const SYNTHETIC_SCHOOL_IDS: readonly string[] = [SCHOOL_MAPLE, SCHOOL_HARBOR];

export interface FxStudent { objectId: string; portalId: string; permanentId: string; schoolId: string; firstName: string; lastName: string; grade: string | null; status: string; dateOfBirth: string }
export interface FxEnrollment {
  objectId: string; permanentId: string; studentObjectId: string; schoolId: string; academicYear: string; status: string;
  program: string | null; grade: string | null; enrollmentType: EnrollmentType | null; priorEnrollmentObjectId: string | null; pinnedPacketVersion?: number;
}
export interface FxGuardian { parentId: string; schoolId: string; name: string; email: string; phone: string; linkedContactStudentObjectIds: string[] }
export interface SyntheticSchool { id: string; name: string }

export const SCHOOLS: SyntheticSchool[] = [
  { id: SCHOOL_MAPLE, name: 'Maple Grove Montessori (SYNTHETIC)' },
  { id: SCHOOL_HARBOR, name: 'Harbor Lights Academy (SYNTHETIC)' },
];

const st = (n: number, school: string, first: string, last: string, grade: string | null): FxStudent =>
  ({ objectId: uuid(0x57, n), portalId: uuid(0xa1, n), permanentId: `STU-2026-${String(n).padStart(4, '0')}`, schoolId: school, firstName: first, lastName: last, grade, status: 'Active', dateOfBirth: '2020-01-01' });

export const MATEO = { ...st(1, SCHOOL_MAPLE, 'Mateo', 'Rivera', 'K'), dateOfBirth: '2021-03-14' };
export const SOFIA = { ...st(2, SCHOOL_MAPLE, 'Sofia', 'Rivera', '3'), dateOfBirth: '2017-11-02' };
export const NOAH = { ...st(3, SCHOOL_MAPLE, 'Noah', 'Okafor', '1'), dateOfBirth: '2019-06-21' };
export const PRIYA = { ...st(4, SCHOOL_HARBOR, 'Priya', 'Other', '2'), dateOfBirth: '2018-09-09' };
/** Invalid identity on purpose: a malformed permanent id. Guardian Ana HAS an access row to it, so exclusion is by integrity, not authorization. */
export const GHOST: FxStudent = { ...st(5, SCHOOL_MAPLE, 'Ghost', 'Rivera', '1'), permanentId: 'NOT-A-VALID-ID' };
export const STUDENTS: FxStudent[] = [MATEO, SOFIA, NOAH, PRIYA, GHOST];

const en = (n: number, e: Omit<FxEnrollment, 'objectId' | 'permanentId'>): FxEnrollment =>
  ({ objectId: uuid(0xe1, n), permanentId: `ENR-${e.academicYear.slice(0, 4)}-${String(n).padStart(4, '0')}`, ...e });
export const E_MATEO = en(1, { studentObjectId: MATEO.objectId, schoolId: SCHOOL_MAPLE, academicYear: '2026-2027', status: 'Applied', program: 'Primary', grade: 'K', enrollmentType: 'new', priorEnrollmentObjectId: null });
export const E_SOFIA_PRIOR = en(2, { studentObjectId: SOFIA.objectId, schoolId: SCHOOL_MAPLE, academicYear: '2025-2026', status: 'Enrolled', program: 'Elementary', grade: '2', enrollmentType: 'new', priorEnrollmentObjectId: null });
export const E_SOFIA = en(3, { studentObjectId: SOFIA.objectId, schoolId: SCHOOL_MAPLE, academicYear: '2026-2027', status: 'Re-enrolling', program: 'Elementary', grade: '3', enrollmentType: 'returning', priorEnrollmentObjectId: E_SOFIA_PRIOR.objectId });
export const E_NOAH = en(4, { studentObjectId: NOAH.objectId, schoolId: SCHOOL_MAPLE, academicYear: '2026-2027', status: 'Re-enrolling', program: 'Elementary', grade: '1', enrollmentType: 'returning', priorEnrollmentObjectId: null, pinnedPacketVersion: 1 });
export const E_PRIYA = en(5, { studentObjectId: PRIYA.objectId, schoolId: SCHOOL_HARBOR, academicYear: '2026-2027', status: 'Applied', program: 'Lower School', grade: '2', enrollmentType: 'new', priorEnrollmentObjectId: null });
/** Invalid reference on purpose: the Student record does not exist. */
export const E_ORPHAN = en(6, { studentObjectId: uuid(0x57, 999), schoolId: SCHOOL_MAPLE, academicYear: '2026-2027', status: 'Applied', program: 'Primary', grade: 'K', enrollmentType: 'new', priorEnrollmentObjectId: null });
export const E_GHOST = en(7, { studentObjectId: GHOST.objectId, schoolId: SCHOOL_MAPLE, academicYear: '2026-2027', status: 'Applied', program: 'Elementary', grade: '1', enrollmentType: 'new', priorEnrollmentObjectId: null });
export const ENROLLMENTS: FxEnrollment[] = [E_MATEO, E_SOFIA_PRIOR, E_SOFIA, E_NOAH, E_PRIYA, E_ORPHAN, E_GHOST];

const g = (n: number, school: string, name: string, email: string, linked: string[] = []): FxGuardian => ({ parentId: uuid(0x9a, n), schoolId: school, name, email, phone: `555-01${String(n).padStart(2, '0')}`, linkedContactStudentObjectIds: linked });
export const ANA = g(1, SCHOOL_MAPLE, 'Ana Rivera', 'ana.rivera@example.test', [MATEO.objectId, SOFIA.objectId, GHOST.objectId]);
export const BEN = g(2, SCHOOL_MAPLE, 'Ben Rivera', 'ben.rivera@example.test', [MATEO.objectId, SOFIA.objectId]);
export const CARLA = g(3, SCHOOL_MAPLE, 'Carla Okafor', 'carla.okafor@example.test', [NOAH.objectId]);
export const DEV = g(4, SCHOOL_MAPLE, 'Dev Okafor', 'dev.okafor@example.test', [NOAH.objectId]);
/** Shares a CRM contact link with Mateo but has NO access row: must see nothing. */
export const UMA = g(5, SCHOOL_MAPLE, 'Uma Unauthorized', 'uma.unauthorized@example.test', [MATEO.objectId, NOAH.objectId]);
export const OMAR = g(6, SCHOOL_HARBOR, 'Omar Other', 'omar.other@example.test', [PRIYA.objectId]);
export const GUARDIANS: FxGuardian[] = [ANA, BEN, CARLA, DEV, UMA, OMAR];

const row = (p: FxGuardian, s: FxStudent, status: GuardianAccessRow['status'], perms: string[] = ['view_student', 'submit_forms'], extra: Partial<GuardianAccessRow> = {}): GuardianAccessRow =>
  ({ schoolId: p.schoolId, parentId: p.parentId, studentId: s.portalId, status, permissions: perms, effectiveFrom: null, effectiveTo: null, ...extra });
export const ACCESS_ROWS: GuardianAccessRow[] = [
  row(ANA, MATEO, 'active'), row(ANA, SOFIA, 'active'), row(ANA, GHOST, 'active'),
  row(BEN, MATEO, 'active'), row(BEN, SOFIA, 'revoked'),
  row(CARLA, NOAH, 'active'), row(DEV, NOAH, 'active', ['view_student']),          // Dev may view but not submit forms
  row(UMA, NOAH, 'pending'),
  row(OMAR, PRIYA, 'active'),
];

/** Packets. Due dates are offsets from `now` so the demo always shows a mix of upcoming and overdue items. */
const day = (now: Date, d: number) => new Date(now.getTime() + d * 86400000).toISOString().slice(0, 10);
type Items = PacketConfig['items'];
export function mapleItems(now: Date, v: 1 | 2): Items {
  const t = (key: string, kind: Items[number]['kind'], title: string, policy: Items[number]['completionPolicy'], extra: Partial<Items[number]> = {}): Items[number] =>
    ({ key, kind, title, required: true, completionPolicy: policy, applies: {}, dependsOn: [], ...extra });
  const items: Items = [
    t('enrollment_agreement', 'native_form', 'Enrollment agreement', 'staff_review', { ref: formRefFor('enrollment-agreement@1.0'), dueDate: day(now, 21) }),
    t('emergency_contact', 'native_form', 'Emergency contact form', 'auto_on_valid_submission', { ref: formRefFor('emergency-contact@1.0'), dueDate: day(now, 14) }),
    t('student_health', 'native_form', 'Student health information', 'staff_review', { ref: formRefFor('student-health@1.2'), dueDate: day(now, 14) }),
    t('immunization_records', 'document_upload', 'Immunization records', 'staff_review', { applies: { enrollmentTypes: ['new'] }, dueDate: day(now, -5) }),
    t('application_fee', 'payment', 'Application fee', 'verified_external_evidence', { applies: { enrollmentTypes: ['new'] } }),
    t('reenrollment_contract', 'native_contract', 'Re-enrollment contract', 'verified_external_evidence', { applies: { enrollmentTypes: ['returning'] }, dueDate: day(now, 30) }),
    t('deposit', 'payment', 'Enrollment deposit', 'verified_external_evidence', { dueDate: day(now, 30) }),
    t('fa_application', 'financial_aid_application', 'Financial aid application', 'staff_review', { required: false }),
    t('tuition_setup', 'tuition_billing_setup', 'Tuition & billing setup', 'verified_external_evidence', { dependsOn: ['enrollment_agreement'] }),
    t('handbook_ack', 'manual_acknowledgment', 'Parent handbook acknowledgment', 'auto_on_valid_submission', { ref: formRefFor('parent-handbook-ack@2.1') }),
  ];
  if (v === 2) items.push(
    t('grade_placement_verification', 'staff_verification', 'Grade placement verification', 'staff_manual', { applies: { grades: ['3', '4', '5'] } }),
    t('media_release', 'native_form', 'Photo & media release', 'auto_on_valid_submission', { required: false, ref: formRefFor('media-release@1.0') }),
  );
  else items[items.findIndex((i) => i.key === 'handbook_ack')] = t('handbook_ack', 'manual_acknowledgment', 'Parent handbook acknowledgment (2025 edition)', 'auto_on_valid_submission', { ref: formRefFor('parent-handbook-ack@2.1') });
  return items;
}
export function harborItems(now: Date): Items {
  return [
    { key: 'enrollment_form', kind: 'native_form', title: 'Enrollment form', required: true, completionPolicy: 'auto_on_valid_submission', applies: {}, dependsOn: [], ref: formRefFor('harbor-enrollment@1.0'), dueDate: day(now, 10) },
    { key: 'registration_fee', kind: 'payment', title: 'Registration fee', required: true, completionPolicy: 'verified_external_evidence', applies: {}, dependsOn: [] },
  ];
}

export interface FxStaff { staffId: string; schoolId: string; name: string }
export const STAFF_USERS: FxStaff[] = [
  { staffId: 'staff-synthetic-1', schoolId: SCHOOL_MAPLE, name: 'Ms. Patel (synthetic staff)' },
  { staffId: 'staff-synthetic-2', schoolId: SCHOOL_HARBOR, name: 'Mr. Lindqvist (synthetic staff)' },
];
export const isSyntheticStaff = (schoolId: string, staffId: string) => STAFF_USERS.some((s) => s.schoolId === schoolId && s.staffId === staffId);
