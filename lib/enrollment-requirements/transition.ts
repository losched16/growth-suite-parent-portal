// Apply one workflow event to a stored assignment: state machine -> optimistic write -> audit history. The ONLY write path.
import { applyEvent, type RequirementEvent, type TransitionError } from './state.ts';
import type { RequirementRepo } from './repo.ts';
import type { Actor, EvidenceProof, RequirementAssignment } from './types.ts';

export type StepResult = { ok: true; assignment: RequirementAssignment } | { ok: false; error: TransitionError | 'conflict' | 'not_found' };

export async function transitionAssignment(
  repo: RequirementRepo, schoolId: string, enrollmentObjectId: string, assignmentId: string, event: RequirementEvent, actor: Actor,
  o: { at: string; reason?: string; validSubmission?: boolean; evidence?: EvidenceProof },
): Promise<StepResult> {
  const cur = (await repo.listAssignments(schoolId, enrollmentObjectId)).find((a) => a.id === assignmentId);
  if (!cur) return { ok: false, error: 'not_found' };
  const r = applyEvent({ state: cur.state, template: cur.template }, event, actor, { ...o, assignmentId });
  if (!r.ok) return r;
  const satisfied = r.to === 'completed';
  const patch = {
    state: r.to,
    completedAt: satisfied || r.to === 'waived' ? o.at : null,
    completedByKind: satisfied ? actor.kind : null,
    waiverReason: r.to === 'waived' ? (o.reason ?? '').trim() : null,
    evidence: event === 'verify_evidence' && o.evidence ? [...cur.evidence, o.evidence] : cur.evidence,
  };
  if (!(await repo.transition(schoolId, assignmentId, cur.state, patch))) return { ok: false, error: 'conflict' };
  await repo.appendHistory(schoolId, r.history);
  return { ok: true, assignment: { ...cur, ...patch } };
}
