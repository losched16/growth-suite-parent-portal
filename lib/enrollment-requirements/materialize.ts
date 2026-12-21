// Turn a PUBLISHED packet version into assignments on one Enrollment. Idempotent; each assignment freezes a snapshot of its
// template and the packet version, so publishing a newer packet later never changes what was already assigned.
import { randomUUID } from 'node:crypto';
import { resolveRequirements, type EnrollmentFacts } from './resolve.ts';
import type { RequirementRepo } from './repo.ts';
import type { Issue, PacketConfig, RequirementAssignment } from './types.ts';

export interface MaterializeInput { packet: PacketConfig; facts: EnrollmentFacts; studentPermanentId: string; enrollmentPermanentId: string; now: string }

export async function materializeAssignments(repo: RequirementRepo, i: MaterializeInput): Promise<{ created: number; issues: Issue[] }> {
  if (i.packet.status !== 'published') return { created: 0, issues: [{ code: 'packet_not_published' }] };
  const existing = await repo.listAssignments(i.facts.schoolId, i.facts.enrollmentObjectId);
  const pinned = existing[0]?.packetVersion;                       // an enrollment keeps the packet version it was first assigned from
  if (pinned !== undefined && pinned !== i.packet.version) return { created: 0, issues: [{ code: 'enrollment_pinned_to_other_version', detail: String(pinned) }] };
  const exceptions = await repo.listExceptions(i.facts.schoolId, i.facts.studentObjectId);
  const r = resolveRequirements(i.packet, i.facts, exceptions);
  const rows: RequirementAssignment[] = r.items.map(({ template, origin }) => ({
    id: randomUUID(), schoolId: i.facts.schoolId, studentObjectId: i.facts.studentObjectId, studentPermanentId: i.studentPermanentId,
    enrollmentObjectId: i.facts.enrollmentObjectId, enrollmentPermanentId: i.enrollmentPermanentId,
    packetId: i.packet.id, packetVersion: i.packet.version, requirementKey: template.key, template: structuredClone(template),
    state: 'not_started', dueDate: template.dueDate ?? null, origin, assignedAt: i.now, completedAt: null, completedByKind: null, waiverReason: null, evidence: [], satisfiedBySubmissionId: null, satisfiedByDocumentVersionId: null,
  }));
  return { created: await repo.insertAssignments(rows), issues: r.unresolved };
}
