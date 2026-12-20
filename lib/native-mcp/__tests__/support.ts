// Test support: a fake of the Growth Suite MCP text output (shapes observed in the sandbox, synthetic data only),
// a structured twin transport, and the sandbox schema config. No network, no credentials.
import type { NativeSchemaMap } from '../../school-data/native-schema.ts';
import type { ListQuery, NativeRecordTransport, ObjectConfig, RawNativeRecord, RawPage } from '../types.ts';
import type { ToolCaller, ToolResult } from '../formatted-text-transport.ts';
import type { ValidationConfig } from '../validate.ts';

export const U = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
export const OBJECTS: Record<string, ObjectConfig> = {
  student: { objectKey: 'student', argName: 'TEST - Students', pluralLabel: 'TEST - Students', singularLabel: 'TEST - Student',
    fieldKeys: ['custom_student_id', 'custom_first_name', 'custom_last_name', 'custom_date_of_birth', 'custom_current_grade', 'custom_applying_grade', 'custom_target_academic_year', 'custom_enrollment_status', 'custom_external_sis_id', 'custom_test_last_workflow_note', 'custom_test_guardian_2_contact_field', 'custom_sibling_group'] },
  application: { objectKey: 'application', argName: 'TEST - Applications', pluralLabel: 'TEST - Applications', singularLabel: 'TEST - Application',
    fieldKeys: ['custom_application_id', 'custom_student_id', 'custom_academic_year', 'custom_applying_grade', 'custom_application_date', 'custom_decision', 'custom_test_student_reference'] },
  enrollment: { objectKey: 'enrollment', argName: 'TEST - Enrollments', pluralLabel: 'TEST - Enrollments', singularLabel: 'TEST - Enrollment',
    fieldKeys: ['custom_enrollment_id', 'custom_student_id', 'custom_application_id', 'custom_academic_year', 'custom_packet_status', 'custom_program', 'custom_grade_at_entry', 'custom_enrollment_notes', 'custom_school_approval', 'custom_test_student_reference', 'custom_test_application_reference', 'custom_test_prior_enrollment_reference'] },
};
export const SCHEMA: NativeSchemaMap = {
  student: { objectKey: 'test_students', permanentIdField: 'custom_student_id', fields: { firstName: 'custom_first_name', lastName: 'custom_last_name', grade: 'custom_applying_grade' } },
  application: { objectKey: 'test_applications', permanentIdField: 'custom_application_id', studentRef: 'custom_test_student_reference', fields: { studentPermanentId: 'custom_student_id', academicYear: 'custom_academic_year' } },
  enrollment: { objectKey: 'test_enrollments', permanentIdField: 'custom_enrollment_id', studentRef: 'custom_test_student_reference', applicationRef: 'custom_test_application_reference', priorEnrollmentRef: 'custom_test_prior_enrollment_reference',
    fields: { studentPermanentId: 'custom_student_id', applicationPermanentId: 'custom_application_id', academicYear: 'custom_academic_year' } },
};
export const VALIDATION: ValidationConfig = { schema: SCHEMA, required: { student: ['firstName', 'lastName'], enrollment: ['academicYear'] } };

export interface Rec { kind: 'student' | 'application' | 'enrollment'; id: string; name: string; stage: string; fields: Record<string, string>; contacts?: string[] }
export function dataset(): Rec[] {
  const S = (n: number, pid: string, first: string, last: string): Rec => ({ kind: 'student', id: U(n), name: `TEST - ${first} ${last}`, stage: 'Inquiry', fields: { custom_student_id: pid, custom_first_name: first, custom_last_name: last }, contacts: [U(900 + n)] });
  return [
    S(1, 'STU-SYN-001', 'Emma', 'Smith'), S(2, 'STU-SYN-002', 'Jack', 'Smith'), S(3, 'STU-SYN-003', 'Olivia', 'Smith'),
    { kind: 'application', id: U(11), name: 'TEST - App Jack 2026-2027', stage: 'Accepted', fields: { custom_application_id: 'APP-SYN-002', custom_student_id: 'STU-SYN-002', custom_academic_year: '2026-2027', custom_test_student_reference: U(2) } },
    { kind: 'application', id: U(12), name: 'TEST - App Jack 2027-2028', stage: 'Submitted', fields: { custom_application_id: 'APP-SYN-004', custom_student_id: 'STU-SYN-002', custom_academic_year: '2027-2028', custom_test_student_reference: U(2) } },
    { kind: 'application', id: U(13), name: 'TEST - App Olivia 2026-2027', stage: 'Submitted', fields: { custom_application_id: 'APP-SYN-003', custom_student_id: 'STU-SYN-003', custom_academic_year: '2026-2027', custom_test_student_reference: U(3) } },
    { kind: 'enrollment', id: U(21), name: 'TEST - Enrollment Jack 2026-2027', stage: 'Enrollment Confirmed', fields: { custom_enrollment_id: 'ENR-SYN-001', custom_student_id: 'STU-SYN-002', custom_application_id: 'APP-SYN-002', custom_academic_year: '2026-2027', custom_test_student_reference: U(2), custom_test_application_reference: U(11) } },
    { kind: 'enrollment', id: U(22), name: 'TEST - Enrollment Jack 2027-2028', stage: 'Enrollment Confirmed', fields: { custom_enrollment_id: 'ENR-SYN-002', custom_student_id: 'STU-SYN-002', custom_application_id: 'APP-SYN-004', custom_academic_year: '2027-2028', custom_test_student_reference: U(2), custom_test_application_reference: U(12), custom_test_prior_enrollment_reference: U(21) } },
  ];
}
const LIST_FIELDS: Record<string, string[]> = { student: ['custom_student_id', 'custom_first_name', 'custom_last_name'], application: ['custom_application_id', 'custom_student_id', 'custom_academic_year'], enrollment: ['custom_enrollment_id', 'custom_student_id', 'custom_academic_year'] };
const cfgByArg = (arg: string) => Object.values(OBJECTS).find((o) => o.argName === arg)!;
const b64 = (s: string) => Buffer.from(s).toString('base64');

export function renderList(recs: Rec[], o: ObjectConfig, offset: number, limit: number, continuation: boolean): string {
  const page = recs.slice(offset, offset + limit);
  const head = continuation ? `This account has no ${o.pluralLabel} yet.` : recs.length === 0 ? `No ${o.pluralLabel} match that filter.` : `${o.pluralLabel}: showing ${page.length} of ${recs.length} that match.`;
  const lines = page.map((r) => {
    const f = LIST_FIELDS[r.kind].filter((k) => r.fields[k] !== undefined).map((k) => `${k}: ${r.fields[k]}`);
    return ['  - ' + r.name, `${o.pluralLabel} > ${r.stage}`, ...(r.contacts ? ['contact: TEST Guardian'] : []), ...f, `id: ${r.id}`].join(' · ');
  });
  const more = offset + limit < recs.length ? `\n\nMore rows: resend the SAME call adding "cursor": "${b64('o' + (offset + limit) + 'xxxxxxxx')}".` : '';
  return [head, ...lines].join('\n') + more + '\n\nNext steps:\n  1. Read one in full: get_custom_object {"object": "x", "record": "y"}.\n  2. Change one: update_custom_objects {}.';
}
export function renderDetail(r: Rec, o: ObjectConfig): string {
  const keys = o.fieldKeys.filter((k) => r.fields[k] !== undefined);
  const contacts = r.contacts?.length ? [`  contacts: ${r.contacts.map((c, i) => `TEST Guardian ${i} (${c})${i === 0 ? ' · primary' : ''}`).join(', ')}`] : [];
  return [`${o.singularLabel}: ${r.name}`, `  stage: ${o.pluralLabel} > ${r.stage}`, '  priority: none · starred: no', ...contacts, '  fields:',
    ...keys.map((k) => `    - Label ${k} (${k}): ${r.fields[k]}`), '  history (newest first):', '    - 2026-12-19 16:22:22 UTC · created', '    and 38 older',
    `  id: ${r.id} (pass this as record to update_custom_objects or delete_custom_objects)`, '', 'Next steps:', '  1. Change it: update_custom_objects {}.'].join('\n');
}

/** Fake server. `tamper` lets a test rewrite what the "server" returns (adversarial content). */
export function fakeServer(recs: Rec[], tamper?: { list?: (text: string, args: any) => string; detail?: (text: string, id: string) => string }) {
  const calls: Array<{ tool: string; args: any }> = [];
  const caller: ToolCaller = async (tool, args: any) => {
    calls.push({ tool, args });
    const o = cfgByArg(args.object);
    if (tool === 'get_custom_object') {
      const r = recs.find((x) => x.id === args.record && x.kind === o.objectKey);
      if (!r) return { isError: true, content: [{ type: 'text', text: `Error: no ${o.singularLabel} matches '${args.record}'. Fix: call list_custom_objects {"object": "x"} then retry.` }] };
      const t = renderDetail(r, o); return { content: [{ type: 'text', text: tamper?.detail ? tamper.detail(t, r.id) : t }] };
    }
    let rows = recs.filter((x) => x.kind === o.objectKey);
    for (const [k, v] of Object.entries(args.conditions ?? {})) rows = rows.filter((x) => (x.fields[k] ?? '').toLowerCase() === String(v).toLowerCase());
    const offset = args.cursor ? Number(Buffer.from(args.cursor, 'base64').toString().match(/^o(\d+)/)?.[1] ?? 0) : 0;
    const t = renderList(rows, o, offset, args.limit ?? 25, !!args.cursor);
    return { content: [{ type: 'text', text: tamper?.list ? tamper.list(t, args) : t }] } as ToolResult;
  };
  return { caller, calls };
}

/** A structured twin: proves SchoolData-side code is transport independent (no text anywhere). */
export class StructuredFakeTransport implements NativeRecordTransport {
  readonly kind = 'structured-mcp' as const; readonly productionApproved = true;
  private recs: Rec[];
  constructor(recs: Rec[]) { this.recs = recs; }
  private raw(r: Rec, full: boolean): RawNativeRecord {
    const fields = full ? { ...r.fields } : Object.fromEntries(LIST_FIELDS[r.kind].filter((k) => r.fields[k] !== undefined).map((k) => [k, r.fields[k]]));
    return { objectKey: r.kind, id: r.id, name: r.name, pipeline: OBJECTS[r.kind].pluralLabel, stage: r.stage, fields, contactIds: r.contacts ?? [], completeness: full ? 'detail' : 'summary' };
  }
  async list(q: ListQuery): Promise<RawPage> {
    let rows = this.recs.filter((x) => x.kind === q.objectKey);
    for (const f of q.filters ?? []) rows = rows.filter((x) => (x.fields[f.field] ?? '').toLowerCase() === f.equals.toLowerCase());
    const off = q.cursor ? Number(q.cursor) : 0; const lim = q.limit ?? 25; const page = rows.slice(off, off + lim);
    return { records: page.map((r) => this.raw(r, false)), nextCursor: off + lim < rows.length ? String(off + lim) : null, reportedTotal: rows.length };
  }
  async get(k: string, id: string) { const r = this.recs.find((x) => x.id === id && x.kind === k); if (!r) throw new Error('not found'); return this.raw(r, true); }
}
