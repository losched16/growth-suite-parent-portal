// NativeSchoolDataSource: transport-independent, read-only loader. It is the object a future NativeMcpSchoolDataAdapter
// (SchoolDataPort implementation) will wrap; it knows nothing about MCP, text, or REST. It never grants access.
import type { NativeSchemaMap } from '../school-data/native-schema.ts';
import { NativeParseError, type NativeRecordTransport, type RawNativeRecord } from './types.ts';
import { UUID_RE } from './text-parser.ts';
import { validateNative, type NativeIssue, type ObjKind, type ValidatedSnapshot, type ValidationConfig } from './validate.ts';

const MAX_PAGES = 200;
export interface SourceOptions { validation: ValidationConfig; maxRecordsPerObject?: number }

export class NativeSchoolDataSource {
  private readonly t: NativeRecordTransport;
  private readonly o: SourceOptions;
  constructor(t: NativeRecordTransport, o: SourceOptions) { this.t = t; this.o = o; }
  get transportKind() { return this.t.kind; }

  /** Enumerate ids by paging to exhaustion. Any anomaly (repeated cursor, duplicate ids across pages, total mismatch) throws: the run is incomplete. */
  private async enumerate(kind: ObjKind, filters?: Array<{ field: string; equals: string }>): Promise<RawNativeRecord[]> {
    const out: RawNativeRecord[] = []; const seen = new Set<string>(); const cursors = new Set<string>(); let cursor: string | null = null; let first: number | null | undefined;
    for (let pages = 0; pages < MAX_PAGES; pages++) {
      const page = await this.t.list({ objectKey: kind, filters, limit: 100, cursor });
      if (first === undefined) first = page.reportedTotal;
      for (const r of page.records) { if (seen.has(r.id)) throw new NativeParseError('count_mismatch', 'record repeated across pages'); seen.add(r.id); out.push(r); }
      if (out.length > (this.o.maxRecordsPerObject ?? 5000)) throw new NativeParseError('too_large', 'record cap');
      if (!page.nextCursor) { if (first != null && first !== out.length) throw new NativeParseError('count_mismatch', 'first-page total differs from records collected'); return out; }
      if (cursors.has(page.nextCursor)) throw new NativeParseError('bad_cursor', 'cursor loop');
      cursors.add(page.nextCursor); cursor = page.nextCursor;
    }
    throw new NativeParseError('too_large', 'page cap');
  }

  /** List output is only a summary: fetch the detail by UUID and require the two views to agree. */
  private async details(kind: ObjKind, summaries: RawNativeRecord[], issues: NativeIssue[]): Promise<RawNativeRecord[]> {
    const out: RawNativeRecord[] = [];
    for (const s of summaries) {
      const d = await this.t.get(kind, s.id);                       // transport verifies the returned id equals the requested id
      const disagree = d.name !== s.name || d.stage !== s.stage || d.pipeline !== s.pipeline || Object.entries(s.fields).some(([k, v]) => d.fields[k] !== v);
      if (disagree) { issues.push({ code: 'list_detail_mismatch', kind, id: s.id }); continue; }
      out.push(d);
    }
    return out;
  }

  async loadAll(): Promise<ValidatedSnapshot> {
    const issues: NativeIssue[] = []; const raw = {} as Record<ObjKind, RawNativeRecord[]>;
    for (const k of ['student', 'application', 'enrollment'] as const) raw[k] = await this.details(k, await this.enumerate(k), issues);
    const v = validateNative({ students: raw.student, applications: raw.application, enrollments: raw.enrollment }, this.o.validation);
    return { ...v, issues: [...issues, ...v.issues] };
  }

  /** Native relationship filtering by Student UUID. Results are re-verified: a record whose reference is not the requested Student is dropped and reported. */
  async loadForStudent(studentNativeId: string): Promise<ValidatedSnapshot> {
    if (!UUID_RE.test(studentNativeId)) throw new NativeParseError('bad_uuid', 'student id');
    const sid = studentNativeId.toLowerCase(); const s = this.o.validation.schema; const issues: NativeIssue[] = [];
    const stu = await this.t.get('student', sid);
    const kids = async (kind: 'application' | 'enrollment', refField: string) => {
      const found = await this.details(kind, await this.enumerate(kind, [{ field: refField, equals: sid }]), issues);
      return found.filter((r) => { const ok = (r.fields[refField] ?? '').toLowerCase() === sid; if (!ok) issues.push({ code: 'filter_result_mismatch', kind, id: r.id }); return ok; });
    };
    const apps = await kids('application', s.application.studentRef);
    const enrs = await kids('enrollment', s.enrollment.studentRef);
    const v = validateNative({ students: [stu], applications: apps, enrollments: enrs }, this.o.validation);
    return { ...v, issues: [...issues, ...v.issues] };
  }
}
export type { NativeSchemaMap };
