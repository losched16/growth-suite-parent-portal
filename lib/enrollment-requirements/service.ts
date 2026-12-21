// READ PATH for the Parent Portal (S1/S2). Everything goes through SchoolDataPort (which applies guardian authorization
// itself); this module adds NO authorization of its own beyond cross-checking identity, and never infers a student from a
// shared contact. Results are discriminated so pages can render empty/error states without leaking existence.
import { SchoolDataError, type EnrollmentRecord, type PortContext, type SchoolDataPort, type StudentRecord } from '../school-data/port.ts';
import type { RequirementReadRepo } from './repo.ts';
import { summarize, viewAssignments, type AssignmentView, type Progress } from './progress.ts';
import type { Issue } from './types.ts';

export type ChildSummary = {
  student: StudentRecord;
  enrollments: { status: 'ok'; count: number; current: EnrollmentRecord | null } | { status: 'not_supported' } | { status: 'error' };
};
export type ChildrenResult = { status: 'ok'; children: ChildSummary[] } | { status: 'empty' } | { status: 'error'; code: 'load_failed' };

export async function loadChildren(port: SchoolDataPort, ctx: PortContext): Promise<ChildrenResult> {
  let students: StudentRecord[];
  try { students = await port.listStudentsForGuardian(ctx); } catch { return { status: 'error', code: 'load_failed' }; }
  if (students.length === 0) return { status: 'empty' };
  const children: ChildSummary[] = [];
  for (const s of students) {
    const key = s.portalStudentId ?? '';
    try {
      const list = (await port.listEnrollments(ctx, key)).filter((e) => !s.votelObjectId || e.studentObjectId === s.votelObjectId);   // drop any enrollment whose native Student ref disagrees
      children.push({ student: s, enrollments: { status: 'ok', count: list.length, current: pickCurrent(list) } });
    } catch (e) { children.push({ student: s, enrollments: e instanceof SchoolDataError && e.code === 'not_supported' ? { status: 'not_supported' } : { status: 'error' } }); }
  }
  return { status: 'ok', children };
}

/** Latest academic year wins (YYYY-YYYY sorts lexicographically); ties resolve by id for determinism. */
export function pickCurrent(list: readonly EnrollmentRecord[]): EnrollmentRecord | null {
  return [...list].sort((a, b) => b.academicYear.localeCompare(a.academicYear) || a.enrollmentId.localeCompare(b.enrollmentId))[0] ?? null;
}

export type EnrollmentViewResult =
  | { status: 'ok'; student: StudentRecord; enrollments: EnrollmentRecord[]; selected: EnrollmentRecord; requirements: AssignmentView[]; progress: Progress; packetVersion: number | null; issues: Issue[] }
  | { status: 'not_found' }               // unauthorized, other family/school, unknown student, invalid enrollment: indistinguishable on purpose
  | { status: 'no_enrollments'; student: StudentRecord }
  | { status: 'not_supported' }
  | { status: 'error'; code: 'load_failed' };

export async function loadEnrollmentView(
  deps: { port: SchoolDataPort; repo: RequirementReadRepo; now: Date }, ctx: PortContext, studentKey: string, enrollmentKey?: string | null,
): Promise<EnrollmentViewResult> {
  try {
    const student = await deps.port.getStudent(ctx, studentKey, 'view_student');
    if (!student) return { status: 'not_found' };
    const all = (await deps.port.listEnrollments(ctx, studentKey)).filter((e) => !student.votelObjectId || e.studentObjectId === student.votelObjectId);
    if (all.length === 0) return { status: 'no_enrollments', student };
    const selected = enrollmentKey ? all.find((e) => e.enrollmentId === enrollmentKey) : pickCurrent(all);
    if (!selected) return { status: 'not_found' };            // an enrollment id that is not THIS student's looks like any other miss
    const enrObj = selected.votelObjectId;
    const issues: Issue[] = [];
    let rows = enrObj ? await deps.repo.listAssignments(ctx.schoolId, enrObj) : [];
    // cross-check: every assignment must belong to this exact student + enrollment; anything else is dropped and reported
    const good = rows.filter((a) => a.enrollmentObjectId === enrObj && a.studentObjectId === student.votelObjectId && a.schoolId === ctx.schoolId
      && a.studentPermanentId === student.permanentStudentId && a.enrollmentPermanentId === selected.permanentEnrollmentId);   // native UUID AND permanent business id must both agree
    if (good.length !== rows.length) issues.push({ code: 'assignment_identity_mismatch', detail: String(rows.length - good.length) });
    rows = good;
    const views = viewAssignments(rows, deps.now);
    return { status: 'ok', student, enrollments: [...all].sort((a, b) => b.academicYear.localeCompare(a.academicYear)), selected, requirements: views, progress: summarize(views), packetVersion: rows[0]?.packetVersion ?? null, issues };
  } catch (e) {
    if (e instanceof SchoolDataError) return e.code === 'not_supported' ? { status: 'not_supported' } : { status: 'not_found' };
    return { status: 'error', code: 'load_failed' };
  }
}
