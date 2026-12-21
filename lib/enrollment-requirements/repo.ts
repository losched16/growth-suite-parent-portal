// Persistence ports (domain code depends only on these) + an in-memory implementation used by tests and the demo.
// The Postgres implementation is pg-repo.ts. Every method is school-scoped; nothing returns another school's rows.
// ALL state changes go through ONE atomic `commit` (state + audit history + optional submission + optional staff note),
// so evidence and requirement state can never disagree.
import type { DocumentEvent, DocumentVersion } from '../enrollment-documents/types.ts';
import type { ActorKind, EvidenceProof, HistoryEntry, PacketConfig, RequirementAssignment, RequirementState, StudentException } from './types.ts';

export interface ProposedChange { key: string; label: string; source: string; from: string; to: string }
/** Immutable evidence of ONE guardian submission attempt. Corrections create a NEW attempt; old attempts are never edited. */
export interface SubmissionRecord {
  id: string; schoolId: string; assignmentId: string; enrollmentObjectId: string; studentObjectId: string;
  studentPermanentId: string; enrollmentPermanentId: string;
  submittedBy: string; at: string; attempt: number; idempotencyKey: string;
  formRef: string; formVersion: string; schemaHash: string; contentHash: string;     // exactly which native form version + static text the guardian saw
  answers: Record<string, string>;                                                    // validated; includes server-authoritative locked values
  lockedKeys: string[];                                                               // keys whose value came from the authoritative record, not the browser
  proposedChanges: ProposedChange[];                                                  // NEVER auto-applied to native Student records
}
export interface DraftRecord { schoolId: string; assignmentId: string; answers: Record<string, string>; savedBy: string; at: string }
/** Internal staff note: never exposed to guardians (separate table + staff-only API). */
export interface StaffNote { id: string; schoolId: string; assignmentId: string; staffId: string; at: string; event: string; note: string }
export interface AssignmentPatch { state: RequirementState; completedAt: string | null; completedByKind: ActorKind | null; waiverReason: string | null; evidence: EvidenceProof[]; satisfiedBySubmissionId: string | null; satisfiedByDocumentVersionId?: string | null }
export interface CommitOp {
  schoolId: string; assignmentId: string; from: RequirementState; patch: AssignmentPatch; history: HistoryEntry;
  submission?: SubmissionRecord; staffNote?: StaffNote; clearDraft?: boolean;
  /** S4: a new document version and/or its audit events, committed in the SAME unit as the state change. */
  documentVersion?: DocumentVersion; documentEvents?: DocumentEvent[];
}
/** Document facts that change NO requirement state (quarantined/rejected upload, late scan result, download audit). Still atomic. */
export interface DocumentOp { schoolId: string; version?: DocumentVersion; events: DocumentEvent[] }
export type CommitResult = { ok: true } | { ok: false; reason: 'conflict' | 'duplicate_submission' };

export interface RequirementReadRepo {
  listAssignments(schoolId: string, enrollmentObjectId: string): Promise<RequirementAssignment[]>;
  getAssignment(schoolId: string, assignmentId: string): Promise<RequirementAssignment | null>;
  /** School-wide queue for staff (optionally filtered by state). */
  listSchoolAssignments(schoolId: string, states?: RequirementState[]): Promise<RequirementAssignment[]>;
  listHistory(schoolId: string, assignmentId: string): Promise<HistoryEntry[]>;
  listSubmissions(schoolId: string, assignmentId: string): Promise<SubmissionRecord[]>;
  getDraft(schoolId: string, assignmentId: string): Promise<DraftRecord | null>;
  /** STAFF-ONLY: internal notes. Guardian code paths must never call this. */
  listStaffNotes(schoolId: string, assignmentId: string): Promise<StaffNote[]>;
  /** S4 documents (school-scoped; oldest version first). */
  listDocumentVersions(schoolId: string, assignmentId: string): Promise<DocumentVersion[]>;
  getDocumentVersion(schoolId: string, versionId: string): Promise<DocumentVersion | null>;
  listDocumentEvents(schoolId: string, assignmentId: string): Promise<DocumentEvent[]>;
  listSchoolDocumentVersions(schoolId: string): Promise<DocumentVersion[]>;
  getPublishedPacket(schoolId: string, academicYear: string): Promise<PacketConfig | null>;   // highest published version
  getPacketVersion(schoolId: string, academicYear: string, version: number): Promise<PacketConfig | null>;
  listPackets(schoolId: string, academicYear: string): Promise<PacketConfig[]>;
  listExceptions(schoolId: string, studentObjectId: string): Promise<StudentException[]>;
}
export interface RequirementWriteRepo {
  savePacket(p: PacketConfig): Promise<void>;                       // insert only; published rows are immutable
  retirePacket(schoolId: string, packetId: string): Promise<void>;
  saveException(e: StudentException): Promise<void>;
  /** Idempotent: an existing (school, enrollment, requirementKey) assignment is left untouched. Returns how many were created. */
  insertAssignments(list: RequirementAssignment[]): Promise<number>;
  /** ATOMIC: optimistic state change (only if still in `from`) + history + submission + staff note (+ draft clear). All or nothing. */
  commit(op: CommitOp): Promise<CommitResult>;
  /** ATOMIC document-only write (version and/or events). A duplicate (assignment, version) or (assignment, idempotency key) is refused. */
  recordDocument(op: DocumentOp): Promise<CommitResult>;
  saveDraft(d: DraftRecord): Promise<void>;
}
export type RequirementRepo = RequirementReadRepo & RequirementWriteRepo;

export class InMemoryRequirementRepo implements RequirementRepo {
  packets: PacketConfig[] = []; assignments: RequirementAssignment[] = []; history: Array<HistoryEntry & { schoolId: string }> = [];
  exceptions: StudentException[] = []; submissions: SubmissionRecord[] = []; drafts: DraftRecord[] = []; notes: StaffNote[] = [];
  documents: DocumentVersion[] = []; docEvents: DocumentEvent[] = [];
  async listAssignments(schoolId: string, enr: string) { return this.assignments.filter((a) => a.schoolId === schoolId && a.enrollmentObjectId === enr).map((a) => structuredClone(a)); }
  async getAssignment(schoolId: string, id: string) { const a = this.assignments.find((x) => x.schoolId === schoolId && x.id === id); return a ? structuredClone(a) : null; }
  async listSchoolAssignments(schoolId: string, states?: RequirementState[]) { return this.assignments.filter((a) => a.schoolId === schoolId && (!states || states.includes(a.state))).map((a) => structuredClone(a)); }
  async listHistory(schoolId: string, id: string) { return this.history.filter((h) => h.schoolId === schoolId && h.assignmentId === id).map(({ schoolId: _s, ...h }) => h); }
  async listSubmissions(schoolId: string, id: string) { return this.submissions.filter((s) => s.schoolId === schoolId && s.assignmentId === id).sort((a, b) => a.attempt - b.attempt).map((s) => structuredClone(s)); }
  async getDraft(schoolId: string, id: string) { const d = this.drafts.find((x) => x.schoolId === schoolId && x.assignmentId === id); return d ? structuredClone(d) : null; }
  async listStaffNotes(schoolId: string, id: string) { return this.notes.filter((n) => n.schoolId === schoolId && n.assignmentId === id).map((n) => structuredClone(n)); }
  async listDocumentVersions(schoolId: string, id: string) { return this.documents.filter((d) => d.schoolId === schoolId && d.assignmentId === id).sort((a, b) => a.version - b.version).map((d) => structuredClone(d)); }
  async getDocumentVersion(schoolId: string, id: string) { const d = this.documents.find((x) => x.schoolId === schoolId && x.id === id); return d ? structuredClone(d) : null; }
  async listDocumentEvents(schoolId: string, id: string) { return this.docEvents.filter((e) => e.schoolId === schoolId && e.assignmentId === id).map((e) => structuredClone(e)); }
  async listSchoolDocumentVersions(schoolId: string) { return this.documents.filter((d) => d.schoolId === schoolId).map((d) => structuredClone(d)); }
  async getPublishedPacket(schoolId: string, year: string) { return this.packets.filter((p) => p.schoolId === schoolId && p.academicYear === year && p.status === 'published').sort((a, b) => b.version - a.version)[0] ?? null; }
  async getPacketVersion(schoolId: string, year: string, version: number) { return this.packets.find((p) => p.schoolId === schoolId && p.academicYear === year && p.version === version) ?? null; }
  async listPackets(schoolId: string, year: string) { return this.packets.filter((p) => p.schoolId === schoolId && p.academicYear === year); }
  async listExceptions(schoolId: string, student: string) { return this.exceptions.filter((e) => e.schoolId === schoolId && e.studentObjectId === student); }
  async savePacket(p: PacketConfig) { if (this.packets.some((x) => x.id === p.id)) throw new Error('packet exists (published packets are immutable)'); this.packets.push(p); }
  async retirePacket(schoolId: string, id: string) { const p = this.packets.find((x) => x.id === id && x.schoolId === schoolId); if (p) this.packets[this.packets.indexOf(p)] = { ...p, status: 'retired' }; }
  async saveException(e: StudentException) { this.exceptions.push(e); }
  async insertAssignments(list: RequirementAssignment[]) {
    let n = 0; for (const a of list) { if (this.assignments.some((x) => x.schoolId === a.schoolId && x.enrollmentObjectId === a.enrollmentObjectId && x.requirementKey === a.requirementKey)) continue; this.assignments.push(structuredClone(a)); n++; } return n;
  }
  /** Synchronous body = atomic in this single-threaded implementation (validated before any mutation). */
  async commit(op: CommitOp): Promise<CommitResult> {
    const i = this.assignments.findIndex((a) => a.id === op.assignmentId && a.schoolId === op.schoolId && a.state === op.from);
    if (i < 0) return { ok: false, reason: 'conflict' };
    const s = op.submission;
    if (s && this.submissions.some((x) => x.assignmentId === s.assignmentId && (x.attempt === s.attempt || x.idempotencyKey === s.idempotencyKey))) return { ok: false, reason: 'duplicate_submission' };
    const dv = op.documentVersion;
    if (dv && this.documents.some((x) => x.assignmentId === dv.assignmentId && (x.version === dv.version || x.idempotencyKey === dv.idempotencyKey))) return { ok: false, reason: 'duplicate_submission' };
    this.assignments[i] = { ...this.assignments[i], ...op.patch };
    this.history.push({ ...structuredClone(op.history), schoolId: op.schoolId });
    if (s) this.submissions.push(structuredClone(s));
    if (op.staffNote) this.notes.push(structuredClone(op.staffNote));
    if (op.clearDraft) this.drafts = this.drafts.filter((d) => !(d.schoolId === op.schoolId && d.assignmentId === op.assignmentId));
    if (dv) this.documents.push(structuredClone(dv));
    for (const e of op.documentEvents ?? []) this.docEvents.push(structuredClone(e));
    return { ok: true };
  }
  async recordDocument(op: DocumentOp): Promise<CommitResult> {
    const v = op.version;
    if (v && this.documents.some((x) => x.assignmentId === v.assignmentId && (x.version === v.version || x.idempotencyKey === v.idempotencyKey))) return { ok: false, reason: 'duplicate_submission' };
    if (v) this.documents.push(structuredClone(v));
    for (const e of op.events) this.docEvents.push(structuredClone(e));
    return { ok: true };
  }
  async saveDraft(d: DraftRecord) { this.drafts = this.drafts.filter((x) => !(x.schoolId === d.schoolId && x.assignmentId === d.assignmentId)); this.drafts.push(structuredClone(d)); }
}
