// Per-school mapping of native custom-object schema -> portal concepts, plus relationship resolution.
// Field keys are CONFIGURATION (sandbox `custom_test_*` names are never defaults); relationships between
// objects use native record UUID references and are authoritative; permanent text IDs are cross-system business ids.
// Pure: no I/O, no authorization. Guardian access is decided elsewhere (guardian_student_access), never from CRM links.

export interface ObjectMap { objectKey: string; permanentIdField: string; fields: Record<string, string> }
export interface NativeSchemaMap {
  student: ObjectMap & { guardianAssociationField?: string };
  application: ObjectMap & { studentRef: string };
  enrollment: ObjectMap & { studentRef: string; applicationRef: string; priorEnrollmentRef: string };
}
const KEY_RE = /^[a-z][a-z0-9_]{0,63}$/;
export function validateSchemaMap(m: NativeSchemaMap): string[] {
  const errs: string[] = [];
  const check = (label: string, v: string | undefined) => { if (!v || !KEY_RE.test(v)) errs.push(`${label}: invalid key`); };
  for (const [name, o] of [['student', m.student], ['application', m.application], ['enrollment', m.enrollment]] as const) {
    check(`${name}.objectKey`, o.objectKey); check(`${name}.permanentIdField`, o.permanentIdField);
  }
  check('application.studentRef', m.application.studentRef);
  check('enrollment.studentRef', m.enrollment.studentRef); check('enrollment.applicationRef', m.enrollment.applicationRef);
  check('enrollment.priorEnrollmentRef', m.enrollment.priorEnrollmentRef);
  if (/^custom_test_|^TEST/i.test(m.student.objectKey + m.application.objectKey + m.enrollment.objectKey)) errs.push('sandbox names must not be used as production keys');
  return errs;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export interface RawObject { id: string; fields: Record<string, unknown> }

export type RelIssue =
  | { code: 'ref_not_uuid'; id: string; value: unknown }
  | { code: 'ref_target_missing'; id: string; ref: string }            // dangling: referenced Student not in the enumeration
  | { code: 'permanent_id_mismatch'; id: string; ref: string; permanentId: string; refPermanentId: string | null }
  | { code: 'ref_missing_required'; id: string };

/** Resolve each child's single-record reference to a Student. Never infers a Student from shared guardian contacts. */
export function resolveStudentRefs(children: RawObject[], refField: string, permField: string | null, students: RawObject[], studentPermField: string) {
  const byId = new Map(students.map((s) => [s.id, s]));
  const links = new Map<string, string>(); const issues: RelIssue[] = [];
  for (const c of children) {
    const v = c.fields[refField];
    if (v == null || v === '') { issues.push({ code: 'ref_missing_required', id: c.id }); continue; }
    if (typeof v !== 'string' || !UUID_RE.test(v)) { issues.push({ code: 'ref_not_uuid', id: c.id, value: typeof v === 'string' ? '[string]' : typeof v }); continue; }
    const target = byId.get(v);
    if (!target) { issues.push({ code: 'ref_target_missing', id: c.id, ref: v }); continue; }
    // Where the child also carries a permanent Student id, it must resolve to the SAME record.
    const carried = permField ? c.fields[permField] : undefined;
    if (typeof carried === 'string' && carried) {
      const tp = target.fields[studentPermField];
      if (carried !== tp) { issues.push({ code: 'permanent_id_mismatch', id: c.id, ref: v, permanentId: carried, refPermanentId: typeof tp === 'string' ? tp : null }); continue; }
    }
    links.set(c.id, v);
  }
  return { links, issues };
}
/** Children grouped by Student native id (the "WHERE student_ref = uuid" equivalent, for in-memory read models). */
export function groupByStudent(links: Map<string, string>): Map<string, string[]> {
  const g = new Map<string, string[]>(); for (const [child, st] of links) g.set(st, [...(g.get(st) ?? []), child]); return g;
}
/** A reference that cannot be trusted must not surface a record to a guardian: only validated links are returned. */
export function enrollmentChain(enr: RawObject[], refField: string): { prior: Map<string, string>; cycles: string[] } {
  const ids = new Set(enr.map((e) => e.id)); const prior = new Map<string, string>();
  for (const e of enr) { const v = e.fields[refField]; if (typeof v === 'string' && UUID_RE.test(v) && ids.has(v)) prior.set(e.id, v); }
  const cycles: string[] = [];
  for (const start of prior.keys()) { const seen = new Set<string>(); let cur: string | undefined = start;
    while (cur && prior.has(cur)) { if (seen.has(cur)) { cycles.push(start); break; } seen.add(cur); cur = prior.get(cur); } }
  return { prior, cycles };
}
