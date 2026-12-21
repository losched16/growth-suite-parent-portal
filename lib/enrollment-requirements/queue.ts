// Staff review QUEUE (S4). Read-only, school-scoped, server-side. Every row carries explicit School, Student, Enrollment and Requirement
// identity. Filters are whitelisted and applied here, never trusted from the browser. Unauthorized staff (not in this school's directory)
// get null: no existence oracle for other schools.
import type { ActionDeps } from './actions.ts';
import { REQUIREMENT_KINDS, REQUIREMENT_STATES, SATISFIED_STATES, type EnrollmentType, type RequirementKind, type RequirementState } from './types.ts';
import { foldVersion } from '../enrollment-documents/types.ts';

export interface StaffFact {
  studentObjectId: string; enrollmentObjectId: string; studentName: string; studentPermanentId: string; enrollmentPermanentId: string;
  academicYear: string; grade: string | null; program: string | null; enrollmentType: EnrollmentType | null;
}
export const QUEUE_VIEWS = ['awaiting_review', 'corrections_required', 'completed', 'outstanding', 'waived', 'all'] as const;
export type QueueView = (typeof QUEUE_VIEWS)[number];
export const VIEW_LABEL: Record<QueueView, string> = { awaiting_review: 'Awaiting review', corrections_required: 'Corrections required', completed: 'Completed', outstanding: 'Outstanding', waived: 'Waived', all: 'All' };
/** `outstanding` = every REQUIRED requirement that is not yet satisfied (it overlaps the review tabs on purpose). */
const IN_VIEW: Record<QueueView, (s: RequirementState, required: boolean) => boolean> = {
  awaiting_review: (s) => s === 'submitted' || s === 'under_review', corrections_required: (s) => s === 'corrections_required', completed: (s) => s === 'completed',
  outstanding: (s, r) => r && !SATISFIED_STATES.includes(s), waived: (s) => s === 'waived', all: () => true,
};
export interface QueueFilters {
  view?: string; academicYear?: string; enrollmentType?: string; grade?: string; program?: string; student?: string; kind?: string; requirement?: string; state?: string;
  submittedFrom?: string; submittedTo?: string;
}
export interface QueueRow {
  school: { id: string; name: string };
  student: { objectId: string; permanentId: string; name: string };
  enrollment: { objectId: string; permanentId: string; academicYear: string; grade: string | null; program: string | null; type: EnrollmentType | null };
  requirement: { assignmentId: string; key: string; title: string; kind: RequirementKind; required: boolean; state: RequirementState; dueDate: string | null };
  lastSubmittedAt: string | null; attempts: number; documentVersions: number; latestDocument: { scan: string; review: string } | null;
}
export interface QueueResult {
  rows: QueueRow[]; counts: Record<QueueView, number>; truncated: boolean;
  facets: { academicYears: string[]; enrollmentTypes: string[]; grades: string[]; programs: string[]; kinds: string[]; requirements: Array<{ key: string; title: string }>; states: string[] };
  applied: Required<Pick<QueueFilters, 'view'>> & Record<string, string>;
  /** Not supported: the requirement model has no reviewer assignment (needs a model + permission design). */
  reviewerFilter: 'not_supported';
}
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const clean = (v: string | undefined, max = 80) => { const t = (v ?? '').trim().slice(0, max); return t === '' ? undefined : t; };
const oneOf = <T extends string>(v: string | undefined, list: readonly T[]): T | undefined => (list as readonly string[]).includes(v ?? '') ? (v as T) : undefined;
const MAX_ROWS = 500;

export async function queryStaffQueue(d: ActionDeps, staff: { schoolId: string; staffId: string }, f: QueueFilters = {}): Promise<QueueResult | null> {
  if (!d.staffDirectory?.(staff.schoolId, staff.staffId) || !d.staffFacts) return null;
  const view = oneOf(f.view, QUEUE_VIEWS) ?? 'awaiting_review';
  const facts = new Map(d.staffFacts(staff.schoolId).map((x) => [x.enrollmentObjectId, x]));
  const all = await d.repo.listSchoolAssignments(staff.schoolId);                                  // repo is school-scoped
  const docs = await d.repo.listSchoolDocumentVersions(staff.schoolId);
  const school = { id: staff.schoolId, name: d.schoolName?.(staff.schoolId) ?? staff.schoolId };
  const applied: Record<string, string> = { view };
  const set = (k: keyof QueueFilters, v: string | undefined) => { if (v) applied[k] = v; return v; };
  const year = set('academicYear', clean(f.academicYear)), type = set('enrollmentType', oneOf(f.enrollmentType, ['new', 'returning'] as const)), grade = set('grade', clean(f.grade)), program = set('program', clean(f.program));
  const name = set('student', clean(f.student)?.toLowerCase()), kind = set('kind', oneOf(f.kind, REQUIREMENT_KINDS)), req = set('requirement', clean(f.requirement)), state = set('state', oneOf(f.state, REQUIREMENT_STATES));
  const from = set('submittedFrom', DATE.test(f.submittedFrom ?? '') ? f.submittedFrom : undefined), to = set('submittedTo', DATE.test(f.submittedTo ?? '') ? f.submittedTo : undefined);

  const base: QueueRow[] = [];
  for (const a of all) {
    const fact = facts.get(a.enrollmentObjectId);
    if (!fact || fact.studentObjectId !== a.studentObjectId || fact.studentPermanentId !== a.studentPermanentId || fact.enrollmentPermanentId !== a.enrollmentPermanentId) continue;   // identity must agree on BOTH ids
    const subs = await d.repo.listSubmissions(staff.schoolId, a.id);
    const dv = docs.filter((x) => x.assignmentId === a.id);
    const evs = dv.length ? await d.repo.listDocumentEvents(staff.schoolId, a.id) : [];
    const lastDoc = dv.at(-1);
    const last = [subs.at(-1)?.at, lastDoc?.at].filter(Boolean).sort().at(-1) ?? null;
    const st = lastDoc ? foldVersion(lastDoc.id, evs) : null;
    base.push({
      school, student: { objectId: fact.studentObjectId, permanentId: fact.studentPermanentId, name: fact.studentName },
      enrollment: { objectId: fact.enrollmentObjectId, permanentId: fact.enrollmentPermanentId, academicYear: fact.academicYear, grade: fact.grade, program: fact.program, type: fact.enrollmentType },
      requirement: { assignmentId: a.id, key: a.requirementKey, title: a.template.title, kind: a.template.kind, required: a.template.required, state: a.state, dueDate: a.dueDate },
      lastSubmittedAt: last, attempts: subs.length, documentVersions: dv.length, latestDocument: st ? { scan: st.scan, review: st.review } : null,
    });
  }
  const passes = (r: QueueRow) =>
    (!year || r.enrollment.academicYear === year) && (!type || r.enrollment.type === type) && (!grade || r.enrollment.grade === grade) && (!program || r.enrollment.program === program)
    && (!name || r.student.name.toLowerCase().includes(name)) && (!kind || r.requirement.kind === kind) && (!req || r.requirement.key === req) && (!state || r.requirement.state === state)
    && (!(from || to) || (!!r.lastSubmittedAt && (!from || r.lastSubmittedAt.slice(0, 10) >= from) && (!to || r.lastSubmittedAt.slice(0, 10) <= to)));
  const filtered = base.filter(passes);
  const counts = Object.fromEntries(QUEUE_VIEWS.map((v) => [v, filtered.filter((r) => IN_VIEW[v](r.requirement.state, r.requirement.required)).length])) as Record<QueueView, number>;
  const rows = filtered.filter((r) => IN_VIEW[view](r.requirement.state, r.requirement.required))
    .sort((x, y) => (x.lastSubmittedAt ?? '9').localeCompare(y.lastSubmittedAt ?? '9') || x.student.name.localeCompare(y.student.name) || x.requirement.key.localeCompare(y.requirement.key));
  const uniq = (xs: Array<string | null | undefined>) => [...new Set(xs.filter((x): x is string => !!x))].sort();
  return {
    rows: rows.slice(0, MAX_ROWS), counts, truncated: rows.length > MAX_ROWS, applied: applied as QueueResult['applied'], reviewerFilter: 'not_supported',
    facets: {
      academicYears: uniq(base.map((r) => r.enrollment.academicYear)).reverse(), enrollmentTypes: uniq(base.map((r) => r.enrollment.type)), grades: uniq(base.map((r) => r.enrollment.grade)), programs: uniq(base.map((r) => r.enrollment.program)),
      kinds: uniq(base.map((r) => r.requirement.kind)), requirements: [...new Map(base.map((r) => [r.requirement.key, r.requirement.title])).entries()].map(([key, title]) => ({ key, title })), states: uniq(base.map((r) => r.requirement.state)),
    },
  };
}
