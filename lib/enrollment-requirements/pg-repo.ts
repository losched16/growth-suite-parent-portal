// Postgres implementation of RequirementRepo. Every query filters by school_id. NOT wired into any page in S0-S2; exercised only
// against a disposable local Postgres (see __tests__/pg-repo.integration.ts) until staging isolation is verified.
import type { DbLike, QueryFn } from '../votel-events/pg-store-impl.ts';
import type { CommitOp, CommitResult, DraftRecord, RequirementRepo, StaffNote, SubmissionRecord } from './repo.ts';
import type { HistoryEntry, PacketConfig, RequirementAssignment, StudentException } from './types.ts';

const iso = (v: unknown) => (v == null ? null : new Date(v as string).toISOString());
const dateOnly = (v: unknown) => (v == null ? null : (v instanceof Date ? v.toISOString() : String(v)).slice(0, 10));
const toPacket = (r: any): PacketConfig => ({ id: r.id, schoolId: r.school_id, academicYear: r.academic_year, version: r.version, status: r.status, items: r.items, publishedAt: iso(r.published_at) });
const toAssignment = (r: any): RequirementAssignment => ({
  id: r.id, schoolId: r.school_id, studentObjectId: r.student_object_id, studentPermanentId: r.student_permanent_id, enrollmentObjectId: r.enrollment_object_id,
  enrollmentPermanentId: r.enrollment_permanent_id, packetId: r.packet_id, packetVersion: r.packet_version, requirementKey: r.requirement_key, template: r.template,
  state: r.state, dueDate: dateOnly(r.due_date), origin: r.origin, assignedAt: iso(r.assigned_at)!, completedAt: iso(r.completed_at), completedByKind: r.completed_by_kind,
  waiverReason: r.waiver_reason, evidence: r.evidence, satisfiedBySubmissionId: r.satisfied_by_submission_id ?? null,
});
const toSubmission = (r: any): SubmissionRecord => ({ id: r.id, schoolId: r.school_id, assignmentId: r.assignment_id, enrollmentObjectId: r.enrollment_object_id, studentObjectId: r.student_object_id, studentPermanentId: r.student_permanent_id, enrollmentPermanentId: r.enrollment_permanent_id, submittedBy: r.submitted_by, at: iso(r.at)!, attempt: r.attempt, idempotencyKey: r.idempotency_key, formRef: r.form_ref, formVersion: r.form_version, schemaHash: r.schema_hash, contentHash: r.content_hash, answers: r.answers, lockedKeys: r.locked_keys, proposedChanges: r.proposed_changes });

export function createPgRequirementRepo(db: DbLike): RequirementRepo {
  const q: QueryFn = db.query;
  return {
    async listAssignments(schoolId, enr) { return (await q<any>('select * from enrollment_requirement where school_id=$1 and enrollment_object_id=$2 order by assigned_at, requirement_key', [schoolId, enr])).rows.map(toAssignment); },
    async getAssignment(schoolId, id) { const r = (await q<any>('select * from enrollment_requirement where school_id=$1 and id=$2', [schoolId, id])).rows[0]; return r ? toAssignment(r) : null; },
    async listSchoolAssignments(schoolId, states) { return (await q<any>('select * from enrollment_requirement where school_id=$1 and ($2::text[] is null or state = any($2::text[])) order by assigned_at, requirement_key', [schoolId, states ?? null])).rows.map(toAssignment); },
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
    async listSubmissions(schoolId, id) { return (await q<any>('select * from enrollment_requirement_submission where school_id=$1 and assignment_id=$2 order by attempt', [schoolId, id])).rows.map(toSubmission); },
    async getDraft(schoolId, id): Promise<DraftRecord | null> { const r = (await q<any>('select * from enrollment_requirement_draft where school_id=$1 and assignment_id=$2', [schoolId, id])).rows[0]; return r ? { schoolId: r.school_id, assignmentId: r.assignment_id, answers: r.answers, savedBy: r.saved_by, at: iso(r.at)! } : null; },
    async listStaffNotes(schoolId, id): Promise<StaffNote[]> { return (await q<any>('select * from enrollment_requirement_staff_note where school_id=$1 and assignment_id=$2 order by at, id', [schoolId, id])).rows.map((r) => ({ id: r.id, schoolId: r.school_id, assignmentId: r.assignment_id, staffId: r.staff_id, at: iso(r.at)!, event: r.event, note: r.note })); },
    async saveDraft(d) { await q('insert into enrollment_requirement_draft (school_id, assignment_id, answers, saved_by, at) values ($1,$2,$3::jsonb,$4,$5) on conflict (assignment_id) do update set answers=excluded.answers, saved_by=excluded.saved_by, at=excluded.at', [d.schoolId, d.assignmentId, JSON.stringify(d.answers), d.savedBy, d.at]); },
    /** ONE transaction: optimistic state change + history + submission + staff note (+ draft clear). Any failure rolls everything back. */
    async commit(op: CommitOp): Promise<CommitResult> {
      class Abort extends Error { reason: 'conflict' | 'duplicate_submission'; constructor(reason: 'conflict' | 'duplicate_submission') { super(reason); this.reason = reason; } }
      try {
        await db.withTransaction(async (t) => {
          const p = op.patch;
          const u = await t(`update enrollment_requirement set state=$4, completed_at=$5, completed_by_kind=$6, waiver_reason=$7, evidence=$8::jsonb, satisfied_by_submission_id=$9 where school_id=$1 and id=$2 and state=$3`, [op.schoolId, op.assignmentId, op.from, p.state, p.completedAt, p.completedByKind, p.waiverReason, JSON.stringify(p.evidence), p.satisfiedBySubmissionId]);
          if ((u.rowCount ?? 0) !== 1) throw new Abort('conflict');
          const s = op.submission;
          if (s) {
            const ins = await t(`insert into enrollment_requirement_submission (id, school_id, assignment_id, enrollment_object_id, student_object_id, student_permanent_id, enrollment_permanent_id, submitted_by, at, attempt, idempotency_key, form_ref, form_version, schema_hash, content_hash, answers, locked_keys, proposed_changes) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16::jsonb,$17::jsonb,$18::jsonb) on conflict do nothing`,
              [s.id, s.schoolId, s.assignmentId, s.enrollmentObjectId, s.studentObjectId, s.studentPermanentId, s.enrollmentPermanentId, s.submittedBy, s.at, s.attempt, s.idempotencyKey, s.formRef, s.formVersion, s.schemaHash, s.contentHash, JSON.stringify(s.answers), JSON.stringify(s.lockedKeys), JSON.stringify(s.proposedChanges)]);
            if ((ins.rowCount ?? 0) !== 1) throw new Abort('duplicate_submission');      // rolls the state change back too
          }
          const h = op.history;
          await t('insert into enrollment_requirement_history (school_id, assignment_id, at, event, from_state, to_state, actor_kind, actor_id, reason) values ($1,$2,$3,$4,$5,$6,$7,$8,$9)', [op.schoolId, h.assignmentId, h.at, h.event, h.from, h.to, h.actorKind, h.actorId, h.reason]);
          if (op.staffNote) await t('insert into enrollment_requirement_staff_note (id, school_id, assignment_id, staff_id, at, event, note) values ($1,$2,$3,$4,$5,$6,$7)', [op.staffNote.id, op.staffNote.schoolId, op.staffNote.assignmentId, op.staffNote.staffId, op.staffNote.at, op.staffNote.event, op.staffNote.note]);
          if (op.clearDraft) await t('delete from enrollment_requirement_draft where school_id=$1 and assignment_id=$2', [op.schoolId, op.assignmentId]);
        });
        return { ok: true };
      } catch (e) { if (e instanceof Error && 'reason' in e) return { ok: false, reason: (e as { reason: 'conflict' | 'duplicate_submission' }).reason }; throw e; }
    },
  };
}
