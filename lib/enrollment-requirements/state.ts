// Requirement workflow state machine. Pure; every transition yields an auditable history entry.
// Hard rules (each has a test):
//  * a guardian can only start/submit; never review, approve, verify, complete, waive, expire or reopen;
//  * 'completed' is reached only via the template's completion policy (auto after a VALID submission, staff approval,
//    verified external evidence from the system, or manual completion by authorized staff);
//  * verified-evidence completion needs a system actor AND a proof object whose type fits the requirement kind;
//    a browser-supplied flag has no representation here;
//  * staff approvals/waivers/corrections need an identified staff actor and (waive/reopen/corrections) a reason.
import type { Actor, EvidenceProof, HistoryEntry, RequirementKind, RequirementState, RequirementTemplate } from './types.ts';

export type RequirementEvent = 'start' | 'submit' | 'begin_review' | 'request_corrections' | 'approve' | 'verify_evidence' | 'staff_complete' | 'waive' | 'expire' | 'reopen' | 'security_reject';
export type TransitionError =
  | 'actor_not_permitted' | 'illegal_from_state' | 'policy_mismatch' | 'invalid_submission' | 'staff_id_required' | 'reason_required'
  | 'evidence_required' | 'evidence_not_system_verified' | 'evidence_type_mismatch' | 'unknown_event';
export interface TransitionInput { state: RequirementState; template: Pick<RequirementTemplate, 'kind' | 'completionPolicy'> }
export interface TransitionOpts { reason?: string; validSubmission?: boolean; evidence?: EvidenceProof; at: string; assignmentId: string }
export type TransitionResult = { ok: true; to: RequirementState; history: HistoryEntry } | { ok: false; error: TransitionError };

const OPEN: RequirementState[] = ['not_started', 'in_progress', 'submitted', 'under_review', 'corrections_required'];
const EVIDENCE_FOR_KIND: Partial<Record<RequirementKind, EvidenceProof['type'][]>> = {
  payment: ['payment_provider'], native_contract: ['contract_provider'], financial_aid_application: ['financial_aid_record'],
  tuition_billing_setup: ['billing_record'],
};

export function applyEvent(cur: TransitionInput, event: RequirementEvent, actor: Actor, o: TransitionOpts): TransitionResult {
  const fail = (error: TransitionError): TransitionResult => ({ ok: false, error });
  const reason = (o.reason ?? '').trim();
  const done = (to: RequirementState, why: string | null = reason || null): TransitionResult => ({ ok: true, to, history: { assignmentId: o.assignmentId, at: o.at, event, from: cur.state, to, actorKind: actor.kind, actorId: actor.id, reason: why } });
  const staffOnly = () => (actor.kind !== 'staff' ? 'actor_not_permitted' as const : !actor.id ? 'staff_id_required' as const : null);
  const policy = cur.template.completionPolicy;

  switch (event) {
    case 'start':
      if (actor.kind === 'system') return fail('actor_not_permitted');
      if (cur.state !== 'not_started' && cur.state !== 'corrections_required') return fail('illegal_from_state');
      return done('in_progress');
    case 'submit': {
      if (actor.kind !== 'guardian') return fail('actor_not_permitted');
      if (!['not_started', 'in_progress', 'corrections_required'].includes(cur.state)) return fail('illegal_from_state');
      if (policy === 'staff_manual') return fail('policy_mismatch');                 // staff-completed items take no guardian submission
      if (o.validSubmission !== true) return fail('invalid_submission');             // the SERVER validated it; a claim from the client is not an input
      return done(policy === 'auto_on_valid_submission' ? 'completed' : 'submitted', null);
    }
    case 'begin_review': { const e = staffOnly(); if (e) return fail(e); if (cur.state !== 'submitted') return fail('illegal_from_state'); if (policy !== 'staff_review') return fail('policy_mismatch'); return done('under_review'); }
    case 'request_corrections': { const e = staffOnly(); if (e) return fail(e); if (!['submitted', 'under_review'].includes(cur.state)) return fail('illegal_from_state'); if (policy !== 'staff_review' && policy !== 'verified_external_evidence') return fail('policy_mismatch'); if (!reason) return fail('reason_required'); return done('corrections_required'); }
    case 'approve': { const e = staffOnly(); if (e) return fail(e); if (policy !== 'staff_review') return fail('policy_mismatch'); if (!['submitted', 'under_review'].includes(cur.state)) return fail('illegal_from_state'); return done('completed'); }
    case 'verify_evidence': {
      if (actor.kind !== 'system') return fail('actor_not_permitted');              // never guardian, never a UI-triggered staff click
      if (policy !== 'verified_external_evidence') return fail('policy_mismatch');
      if (!OPEN.includes(cur.state)) return fail('illegal_from_state');
      if (!o.evidence || !o.evidence.ref) return fail('evidence_required');
      if (o.evidence.source !== 'system') return fail('evidence_not_system_verified');
      const want = EVIDENCE_FOR_KIND[cur.template.kind]; if (want && !want.includes(o.evidence.type)) return fail('evidence_type_mismatch');
      return done('completed', `evidence:${o.evidence.type}:${o.evidence.ref}`);
    }
    case 'staff_complete': { const e = staffOnly(); if (e) return fail(e); if (policy !== 'staff_manual') return fail('policy_mismatch'); if (!OPEN.includes(cur.state)) return fail('illegal_from_state'); return done('completed'); }
    case 'waive': { const e = staffOnly(); if (e) return fail(e); if (!reason) return fail('reason_required'); if (!OPEN.includes(cur.state) && cur.state !== 'expired') return fail('illegal_from_state'); return done('waived'); }
    case 'expire': { if (actor.kind === 'guardian') return fail('actor_not_permitted'); if (actor.kind === 'staff' && !actor.id) return fail('staff_id_required'); if (!OPEN.includes(cur.state)) return fail('illegal_from_state'); return done('expired'); }
    // SYSTEM only: a submitted/in-review document failed a security check (infected / unreadable). It can only send the item back for a
    // replacement; it can never complete or waive anything. A reason is mandatory and parent-visible.
    case 'security_reject': { if (actor.kind !== 'system') return fail('actor_not_permitted'); if (!reason) return fail('reason_required'); if (!['in_progress', 'submitted', 'under_review'].includes(cur.state)) return fail('illegal_from_state'); return done('corrections_required'); }
    case 'reopen': { const e = staffOnly(); if (e) return fail(e); if (!reason) return fail('reason_required'); if (!['completed', 'waived', 'expired'].includes(cur.state)) return fail('illegal_from_state'); return done('in_progress'); }
    default: return fail('unknown_event');
  }
}
