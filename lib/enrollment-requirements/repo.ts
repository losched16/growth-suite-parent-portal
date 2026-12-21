// Persistence ports (domain code depends only on these) + an in-memory implementation used by tests and the demo.
// The Postgres implementation is pg-repo.ts. Every method is school-scoped; nothing returns another school's rows.
import type { ActorKind, EvidenceProof, HistoryEntry, PacketConfig, RequirementAssignment, RequirementState, StudentException } from './types.ts';

export interface RequirementReadRepo {
  /** Assignments on ONE enrollment (school-scoped). */
  listAssignments(schoolId: string, enrollmentObjectId: string): Promise<RequirementAssignment[]>;
  listHistory(schoolId: string, assignmentId: string): Promise<HistoryEntry[]>;
  getPublishedPacket(schoolId: string, academicYear: string): Promise<PacketConfig | null>;   // highest published version
  getPacketVersion(schoolId: string, academicYear: string, version: number): Promise<PacketConfig | null>;
  listExceptions(schoolId: string, studentObjectId: string): Promise<StudentException[]>;
  listPackets(schoolId: string, academicYear: string): Promise<PacketConfig[]>;
}
export interface RequirementWriteRepo {
  savePacket(p: PacketConfig): Promise<void>;                       // insert only; published rows are immutable
  retirePacket(schoolId: string, packetId: string): Promise<void>;
  saveException(e: StudentException): Promise<void>;
  /** Idempotent: an existing (school, enrollment, requirementKey) assignment is left untouched. Returns how many were created. */
  insertAssignments(list: RequirementAssignment[]): Promise<number>;
  appendHistory(school: string, h: HistoryEntry): Promise<void>;
  /** Optimistic: applies only if the row is still in `from` (returns false otherwise). */
  transition(schoolId: string, assignmentId: string, from: RequirementState, patch: AssignmentPatch): Promise<boolean>;
}
export interface AssignmentPatch { state: RequirementState; completedAt: string | null; completedByKind: ActorKind | null; waiverReason: string | null; evidence: EvidenceProof[] }
export type RequirementRepo = RequirementReadRepo & RequirementWriteRepo;

export class InMemoryRequirementRepo implements RequirementRepo {
  packets: PacketConfig[] = []; assignments: RequirementAssignment[] = []; history: Array<HistoryEntry & { schoolId: string }> = []; exceptions: StudentException[] = [];
  async listAssignments(schoolId: string, enr: string) { return this.assignments.filter((a) => a.schoolId === schoolId && a.enrollmentObjectId === enr).map((a) => structuredClone(a)); }
  async listHistory(schoolId: string, id: string) { return this.history.filter((h) => h.schoolId === schoolId && h.assignmentId === id).map(({ schoolId: _s, ...h }) => h); }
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
  async appendHistory(schoolId: string, h: HistoryEntry) { this.history.push({ ...h, schoolId }); }
  async transition(schoolId: string, id: string, from: RequirementState, p: AssignmentPatch) {
    const i = this.assignments.findIndex((a) => a.id === id && a.schoolId === schoolId && a.state === from);
    if (i < 0) return false; this.assignments[i] = { ...this.assignments[i], ...p }; return true;
  }
}
