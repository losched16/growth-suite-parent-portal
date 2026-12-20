// Transport-independent validation of native records. Pure. Anything doubtful is EXCLUDED and reported as an issue:
// nothing is inferred, defaulted, or re-associated with a different Student. Authorization is NOT decided here
// (guardian access stays in guardian_student_access); this only decides whether a record is trustworthy enough to show.
import { enrollmentChain, resolveStudentRefs, type NativeSchemaMap, type RawObject } from '../school-data/native-schema.ts';
import { UUID_RE } from './text-parser.ts';
import type { RawNativeRecord } from './types.ts';

export type ObjKind = 'student' | 'application' | 'enrollment';
export interface ValidationConfig {
  schema: NativeSchemaMap;
  /** Permanent business-id formats (per school; the default is deliberately generic). */
  permanentIdPattern?: Partial<Record<ObjKind, RegExp>>;
  /** Portal concepts that MUST be present (mapped through schema.<kind>.fields). */
  required?: Partial<Record<ObjKind, string[]>>;
}
export type IssueCode =
  | 'not_detail' | 'wrong_object_type' | 'bad_native_uuid' | 'missing_permanent_id' | 'bad_permanent_id' | 'missing_required_field'
  | 'duplicate_native_id' | 'duplicate_permanent_id' | 'ref_not_uuid' | 'ref_target_missing' | 'permanent_id_mismatch' | 'ref_missing_required'
  | 'application_student_mismatch' | 'application_permanent_id_mismatch' | 'prior_student_mismatch' | 'prior_cycle'
  | 'list_detail_mismatch' | 'filter_result_mismatch' | 'unexpected_page_overlap' | 'config_error';
export interface NativeIssue { code: IssueCode; kind: ObjKind | null; id: string | null; detail?: string }
export interface Valid { id: string; permanentId: string; name: string; fields: Record<string, string> }
export interface ValidApplication extends Valid { studentNativeId: string }
export interface ValidEnrollment extends Valid { studentNativeId: string; applicationNativeId: string | null; priorEnrollmentNativeId: string | null }
export interface ValidatedSnapshot { students: Valid[]; applications: ValidApplication[]; enrollments: ValidEnrollment[]; issues: NativeIssue[] }

const DEFAULT_PERM = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function validateNative(input: { students: RawNativeRecord[]; applications: RawNativeRecord[]; enrollments: RawNativeRecord[] }, cfg: ValidationConfig): ValidatedSnapshot {
  const issues: NativeIssue[] = []; const add = (code: IssueCode, kind: ObjKind | null, id: string | null, detail?: string) => issues.push({ code, kind, id, detail });
  const { schema } = cfg;
  const om = { student: schema.student, application: schema.application, enrollment: schema.enrollment } as const;

  const stage1 = (kind: ObjKind, recs: RawNativeRecord[]): RawNativeRecord[] => {
    const m = om[kind]; const pat = cfg.permanentIdPattern?.[kind] ?? DEFAULT_PERM; const ok: RawNativeRecord[] = [];
    for (const r of recs) {
      if (r.objectKey !== kind) { add('wrong_object_type', kind, r.id); continue; }
      if (r.completeness !== 'detail') { add('not_detail', kind, r.id); continue; }
      if (!UUID_RE.test(r.id)) { add('bad_native_uuid', kind, r.id); continue; }
      const pid = r.fields[m.permanentIdField];
      if (!pid) { add('missing_permanent_id', kind, r.id); continue; }
      if (!pat.test(pid)) { add('bad_permanent_id', kind, r.id); continue; }
      let missing = false;
      for (const concept of cfg.required?.[kind] ?? []) {
        const key = m.fields[concept];
        if (!key) { add('config_error', kind, null, `required concept ${concept} is not mapped`); missing = true; break; }
        if (!r.fields[key]) { add('missing_required_field', kind, r.id, concept); missing = true; }
      }
      if (!missing) ok.push(r);
    }
    // duplicates: BOTH copies are dropped; we never pick one.
    const byId = new Map<string, RawNativeRecord[]>(); const byPid = new Map<string, RawNativeRecord[]>();
    for (const r of ok) { (byId.get(r.id) ?? byId.set(r.id, []).get(r.id)!).push(r); const p = r.fields[m.permanentIdField]; (byPid.get(p) ?? byPid.set(p, []).get(p)!).push(r); }
    const drop = new Set<RawNativeRecord>();
    for (const [id, g] of byId) if (g.length > 1) { add('duplicate_native_id', kind, id); g.forEach((r) => drop.add(r)); }
    for (const [pid, g] of byPid) if (new Set(g.map((r) => r.id)).size > 1) { add('duplicate_permanent_id', kind, null, pid); g.forEach((r) => drop.add(r)); }
    return ok.filter((r) => !drop.has(r));
  };
  const toObj = (r: RawNativeRecord): RawObject => ({ id: r.id.toLowerCase(), fields: r.fields });
  const mk = (kind: ObjKind, r: RawNativeRecord): Valid => ({ id: r.id.toLowerCase(), permanentId: r.fields[om[kind].permanentIdField], name: r.name, fields: r.fields });

  const students = stage1('student', input.students);
  const apps1 = stage1('application', input.applications);
  const enrs1 = stage1('enrollment', input.enrollments);
  const stuObjs = students.map(toObj); const spf = schema.student.permanentIdField;

  const mapIssue = (kind: ObjKind, i: ReturnType<typeof resolveStudentRefs>['issues'][number]) => add(i.code, kind, i.id, 'ref' in i ? i.ref : undefined);
  // Applications -> Student (native UUID is authoritative; the carried permanent Student id must agree)
  const aRes = resolveStudentRefs(apps1.map(toObj), schema.application.studentRef, schema.application.fields.studentPermanentId ?? null, stuObjs, spf);
  aRes.issues.forEach((i) => mapIssue('application', i));
  const applications: ValidApplication[] = apps1.filter((r) => aRes.links.has(r.id.toLowerCase())).map((r) => ({ ...mk('application', r), studentNativeId: aRes.links.get(r.id.toLowerCase())! }));
  // Enrollments -> Student
  const eRes = resolveStudentRefs(enrs1.map(toObj), schema.enrollment.studentRef, schema.enrollment.fields.studentPermanentId ?? null, stuObjs, spf);
  eRes.issues.forEach((i) => mapIssue('enrollment', i));
  const appById = new Map(applications.map((a) => [a.id, a]));
  const enrollments: ValidEnrollment[] = [];
  const cand = enrs1.filter((r) => eRes.links.has(r.id.toLowerCase()));
  const { cycles } = enrollmentChain(cand.map(toObj), schema.enrollment.priorEnrollmentRef);
  const cyc = new Set(cycles); const candById = new Map(cand.map((r) => [r.id.toLowerCase(), r]));
  for (const r of cand) {
    const id = r.id.toLowerCase(); const stu = eRes.links.get(id)!;
    if (cyc.has(id)) { add('prior_cycle', 'enrollment', id); continue; }
    // optional Application reference: if present it must be a valid Application of the SAME Student
    let appId: string | null = null; const av = r.fields[schema.enrollment.applicationRef];
    if (av !== undefined && av !== '') {
      if (!UUID_RE.test(av)) { add('ref_not_uuid', 'enrollment', id, 'applicationRef'); continue; }
      const app = appById.get(av.toLowerCase());
      if (!app) { add('ref_target_missing', 'enrollment', id, 'applicationRef'); continue; }
      if (app.studentNativeId !== stu) { add('application_student_mismatch', 'enrollment', id); continue; }
      const carried = r.fields[schema.enrollment.fields.applicationPermanentId ?? ''];
      if (carried && carried !== app.permanentId) { add('application_permanent_id_mismatch', 'enrollment', id); continue; }
      appId = app.id;
    }
    let priorId: string | null = null; const pv = r.fields[schema.enrollment.priorEnrollmentRef];
    if (pv !== undefined && pv !== '') {
      if (!UUID_RE.test(pv)) { add('ref_not_uuid', 'enrollment', id, 'priorEnrollmentRef'); continue; }
      const prior = candById.get(pv.toLowerCase());
      if (!prior) { add('ref_target_missing', 'enrollment', id, 'priorEnrollmentRef'); continue; }
      if (eRes.links.get(prior.id.toLowerCase()) !== stu) { add('prior_student_mismatch', 'enrollment', id); continue; }
      priorId = prior.id.toLowerCase();
    }
    enrollments.push({ ...mk('enrollment', r), studentNativeId: stu, applicationNativeId: appId, priorEnrollmentNativeId: priorId });
  }
  return { students: students.map((r) => mk('student', r)), applications, enrollments, issues };
}
