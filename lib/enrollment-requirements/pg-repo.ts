// Postgres implementation of RequirementRepo. Every query filters by school_id. NOT wired into any page in S0-S2; exercised only
// against a disposable local Postgres (see __tests__/pg-repo.integration.ts) until staging isolation is verified.
import type { QueryFn } from '../votel-events/pg-store-impl.ts';
import type { AssignmentPatch, RequirementRepo } from './repo.ts';
import type { HistoryEntry, PacketConfig, RequirementAssignment, RequirementState, StudentException } from './types.ts';

const iso = (v: unknown) => (v == null ? null : new Date(v as string).toISOString());
const dateOnly = (v: unknown) => (v == null ? null : (v instanceof Date ? v.toISOString() : String(v)).slice(0, 10));
const toPacket = (r: any): PacketConfig => ({ id: r.id, schoolId: r.school_id, academicYear: r.academic_year, version: r.version, status: r.status, items: r.items, publishedAt: iso(r.published_at) });
const toAssignment = (r: any): RequirementAssignment => ({
  id: r.id, schoolId: r.school_id, studentObjectId: r.student_object_id, studentPermanentId: r.student_permanent_id, enrollmentObjectId: r.enrollment_object_id,
  enrollmentPermanentId: r.enrollment_permanent_id, packetId: r.packet_id, packetVersion: r.packet_version, requirementKey: r.requirement_key, template: r.template,
  state: r.state, dueDate: dateOnly(r.due_date), origin: r.origin, assignedAt: iso(r.assigned_at)!, completedAt: iso(r.completed_at), completedByKind: r.completed_by_kind,
  waiverReason: r.waiver_reason, evidence: r.evidence,
});

export function createPgRequirementRepo(q: QueryFn): RequirementRepo {
  return {
    async listAssignments(schoolId, enr) { return (await q<any>('select * from enrollment_requirement where school_id=$1 and enrollment_object_id=$2 order by assigned_at, requirement_key', [schoolId, enr])).rows.map(toAssignment); },
    async listHistory(schoolId, id) { return (await q<any>('select * from enrollment_requirement_history where school_id=$1 and assignment_id=$2 order by id', [schoolId, id])).rows.map((r): HistoryEntry => ({ assignmentId: r.assignment_id, at: iso(r.at)!, event: r.event, from: r.from_state, to: r.to_state, actorKind: r.actor_kind, actorId: r.actor_id, reason: r.reason })); },
    async getPublishedPacket(schoolId, year) { const r = (await q<any>(`select * from enrollment_packet where school_id=$1 and academic_year=$2 and status='published' order by version desc limit 1`, [schoolId, year])).rows[0]; return r ? toPacket(r) : null; },
    async getPacketVersion(schoolId, year, v) { const r = (await q<any>('select * from enrollment_packet where school_id=$1 and academic_year=$2 and version=$3', [schoolId, year, v])).rows[0]; return r ? toPacket(r) : null; },
    async listPackets(schoolId, year) { return (await q<any>('select * from enrollment_packet where school_id=$1 and academic_year=$2 order by version', [schoolId, year])).rows.map(toPacket); },
    async listExceptions(schoolId, stu) { return (await q<any>('select * from enrollment_requirement_exception where school_id=$1 and student_object_id=$2', [schoolId, stu])).rows.map((r): StudentException => ({ schoolId: r.school_id, studentObjectId: r.student_object_id, enrollmentObjectId: r.enrollment_object_id, requirementKey: r.requirement_key, effect: r.effect, reason: r.reason, createdBy: r.created_by, createdAt: iso(r.created_at)! })); },
    async savePacket(p) { await q('insert into enrollment_packet (id, school_id, academic_year, version, status, items, published_at) values ($1,$2,$3,$4,$5,$6::jsonb,$7)', [p.id, p.schoolId, p.academicYear, p.version, p.status, JSON.stringify(p.items), p.publishedAt]); },
    async retirePacket(schoolId, id) { await q(`update enrollment_packet set status='retired' where school_id=$1 and id=$2 and status='published'`, [schoolId, id]); },
    async saveException(e) { await q('insert into enrollment_requirement_exception (school_id, student_object_id, enrollment_object_id, requirement_key, effect, reason, created_by, created_at) values ($1,$2,$3,$4,$5,$6,$7,$8)', [e.schoolId, e.studentObjectId, e.enrollmentObjectId, e.requirementKey, e.effect, e.reason, e.createdBy, e.createdAt]); },
    async insertAssignments(list) {
      let n = 0;
      for (const a of list) {
        const r = await q('insert into enrollment_requirement (id, school_id, student_object_id, student_permanent_id, enrollment_object_id, enrollment_permanent_id, packet_id, packet_version, requirement_key, template, state, due_date, origin, assigned_at) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,$12,$13,$14) on conflict (school_id, enrollment_object_id, requirement_key) do nothing',
          [a.id, a.schoolId, a.studentObjectId, a.studentPermanentId, a.enrollmentObjectId, a.enrollmentPermanentId, a.packetId, a.packetVersion, a.requirementKey, JSON.stringify(a.template), a.state, a.dueDate, a.origin, a.assignedAt]);
        n += (r as { rowCount?: number }).rowCount ?? 0;
      }
      return n;
    },
    async appendHistory(schoolId, h) { await q('insert into enrollment_requirement_history (school_id, assignment_id, at, event, from_state, to_state, actor_kind, actor_id, reason) values ($1,$2,$3,$4,$5,$6,$7,$8,$9)', [schoolId, h.assignmentId, h.at, h.event, h.from, h.to, h.actorKind, h.actorId, h.reason]); },
    async transition(schoolId: string, id: string, from: RequirementState, p: AssignmentPatch) {
      const r = await q(`update enrollment_requirement set state=$4, completed_at=$5, completed_by_kind=$6, waiver_reason=$7, evidence=$8::jsonb where school_id=$1 and id=$2 and state=$3`, [schoolId, id, from, p.state, p.completedAt, p.completedByKind, p.waiverReason, JSON.stringify(p.evidence)]);
      return ((r as { rowCount?: number }).rowCount ?? 0) === 1;
    },
  };
}
