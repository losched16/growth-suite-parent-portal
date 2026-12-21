// Apply one workflow event to a stored assignment: state machine -> ONE atomic commit (state + audit + submission + staff note).
// The ONLY write path for requirement state.
import { randomUUID } from 'node:crypto';
import { applyEvent, type RequirementEvent, type TransitionError } from './state.ts';
import type { RequirementRepo, SubmissionRecord } from './repo.ts';
import type { DocumentEvent, DocumentVersion } from '../enrollment-documents/types.ts';
import type { Actor, EvidenceProof, RequirementAssignment } from './types.ts';

export type StepResult = { ok: true; assignment: RequirementAssignment } | { ok: false; error: TransitionError | 'conflict' | 'duplicate_submission' | 'not_found' };
export interface StepOpts { at: string; reason?: string; validSubmission?: boolean; evidence?: EvidenceProof; submission?: SubmissionRecord; internalNote?: string; clearDraft?: boolean; documentVersion?: DocumentVersion; documentEvents?: DocumentEvent[]; satisfyingDocumentVersionId?: string }

const SUBMISSION_KINDS = ['native_form', 'manual_acknowledgment'];

export async function transitionAssignment(repo: RequirementRepo, schoolId: string, enrollmentObjectId: string, assignmentId: string, event: RequirementEvent, actor: Actor, o: StepOpts): Promise<StepResult> {
  const cur = (await repo.listAssignments(schoolId, enrollmentObjectId)).find((a) => a.id === assignmentId);
  if (!cur) return { ok: false, error: 'not_found' };
  const r = applyEvent({ state: cur.state, template: cur.template }, event, actor, { ...o, assignmentId });
  if (!r.ok) return r;
  const completed = r.to === 'completed';
  // Which submission satisfies the requirement: the one just submitted (auto policy) or the latest one at approval. Only THAT evidence counts.
  let satisfiedBy: string | null = null;
  if (completed && SUBMISSION_KINDS.includes(cur.template.kind)) satisfiedBy = o.submission?.id ?? (await repo.listSubmissions(schoolId, assignmentId)).at(-1)?.id ?? null;
  const patch = {
    state: r.to,
    completedAt: completed || r.to === 'waived' ? o.at : null,
    completedByKind: completed ? actor.kind : null,
    waiverReason: r.to === 'waived' ? (o.reason ?? '').trim() : null,
    evidence: event === 'verify_evidence' && o.evidence ? [...cur.evidence, o.evidence] : cur.evidence,
    satisfiedBySubmissionId: satisfiedBy,
    // document requirements: ONLY a staff approval of one named version satisfies; anything else clears the pointer
    satisfiedByDocumentVersionId: completed && cur.template.kind === 'document_upload' ? (o.satisfyingDocumentVersionId ?? null) : null,
  };
  const note = (o.internalNote ?? '').trim();
  const res = await repo.commit({
    schoolId, assignmentId, from: cur.state, patch, history: r.history, submission: o.submission, clearDraft: o.clearDraft, documentVersion: o.documentVersion, documentEvents: o.documentEvents,
    staffNote: note && actor.kind === 'staff' && actor.id ? { id: randomUUID(), schoolId, assignmentId, staffId: actor.id, at: o.at, event, note } : undefined,
  });
  if (!res.ok) return { ok: false, error: res.reason };
  return { ok: true, assignment: { ...cur, ...patch } };
}
