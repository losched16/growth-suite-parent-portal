// COMMAND layer (S3). Guardian open/save-draft/submit, staff review actions, system evidence intake. Every state change ends in
// transitionAssignment -> ONE atomic repo.commit (state + audit + submission + staff note). Identity of guardian/staff always comes
// from the caller's verified context, never from the payload. Authorization is evaluated AGAIN on every call (open, draft, submit):
// a guardian revoked mid-session loses access on their next request. Misses are deliberately uniform ('not_found').
import { randomUUID } from 'node:crypto';
import type { GuardianProfile, PortContext, SchoolDataPort } from '../school-data/port.ts';
import { issueFormToken, verifyFormToken } from './form-token.ts';
import { prepareForm, resolveBindings, sanitizeDraft, validateNativeSubmission, type NativeFormCatalog, type PreparedForm, type ResolvedPrefill } from './native-forms.ts';
import { loadEnrollmentView } from './service.ts';
import type { RequirementRepo, SubmissionRecord } from './repo.ts';
import { transitionAssignment } from './transition.ts';
import type { TransitionError } from './state.ts';
import type { Actor, EvidenceProof, RequirementAssignment, RequirementState } from './types.ts';
import { applyEvent } from './state.ts';

export interface ActionDeps {
  port: SchoolDataPort; repo: RequirementRepo; forms: NativeFormCatalog; now: () => Date; tokenSecret: string;
  staffDirectory?: (schoolId: string, staffId: string) => boolean;
  /** STAFF-side facts about enrollments (student name, grade, program ...) for the review queue. School-scoped by the provider. Synthetic in S4. */
  staffFacts?: (schoolId: string) => import('./queue.ts').StaffFact[];
  schoolName?: (schoolId: string) => string;
}
export type ActionError = TransitionError | 'conflict' | 'duplicate_submission' | 'not_found' | 'forbidden' | 'blocked' | 'not_submittable_here' | 'form_unavailable'
  | 'form_changed' | 'document_review_required' | 'evidence_already_used' | 'invalid_submission_fields' | 'forged_field' | 'bad_token' | 'token_expired' | 'stale_form' | 'unknown_field';
export type ActionResult =
  | { ok: true; state: RequirementState; assignment: RequirementAssignment; replayed?: boolean }
  | { ok: false; error: ActionError; fieldErrors?: Record<string, string>; blockedBy?: string[] };
const fail = (error: ActionError, extra: object = {}): ActionResult => ({ ok: false, error, ...extra });
const SUBMISSION_KINDS = ['native_form', 'manual_acknowledgment'];

export interface Target { a: RequirementAssignment; blockedBy: string[]; facts: { student: NonNullable<Awaited<ReturnType<SchoolDataPort['getStudent']>>>; enrollment: import('../school-data/port.ts').EnrollmentRecord; guardian: GuardianProfile | null } }

/** Resolve + AUTHORIZE the target through the read path, cross-checking every native UUID against its permanent business id. */
export async function guardianTarget(d: ActionDeps, ctx: PortContext, studentKey: string, enrollmentKey: string | null, assignmentId: string): Promise<{ t: Target } | { error: 'not_found' | 'forbidden' }> {
  const view = await loadEnrollmentView({ port: d.port, repo: d.repo, now: d.now() }, ctx, studentKey, enrollmentKey);
  if (view.status !== 'ok') return { error: 'not_found' };
  const v = view.requirements.find((r) => r.assignment.id === assignmentId);
  if (!v) return { error: 'not_found' };
  const a = v.assignment, s = view.student, e = view.selected;
  // native UUID <-> permanent id must agree on BOTH sides; a mismatch is treated as a forged/inconsistent reference
  if (a.studentObjectId !== s.votelObjectId || a.studentPermanentId !== s.permanentStudentId || a.enrollmentObjectId !== e.votelObjectId || a.enrollmentPermanentId !== e.permanentEnrollmentId) return { error: 'not_found' };
  if (!(await d.port.getStudent(ctx, studentKey, 'submit_forms'))) return { error: 'forbidden' };       // may view, may not act
  const guardian = (await d.port.getGuardianProfile?.(ctx)) ?? null;
  return { t: { a, blockedBy: v.blockedBy, facts: { student: s, enrollment: e, guardian } } };
}

export type OpenFormResult =
  | { ok: true; state: RequirementState; form: PreparedForm; prefill: Record<string, ResolvedPrefill>; values: Record<string, string>; token: string; correctionNote: string | null; attempt: number; hasDraft: boolean }
  | { ok: false; error: ActionError };

/** Parent opens (or reopens) a form: loads the PINNED native form version, resolves authoritative prefill, issues the single-use token. */
export async function openForm(d: ActionDeps, ctx: PortContext, studentKey: string, enrollmentKey: string | null, assignmentId: string): Promise<OpenFormResult> {
  const r = await guardianTarget(d, ctx, studentKey, enrollmentKey, assignmentId); if ('error' in r) return { ok: false, error: r.error };
  const { a, blockedBy, facts } = r.t;
  const ref = a.template.ref;
  if (!SUBMISSION_KINDS.includes(a.template.kind) || !ref?.formRef || !ref.formVersion) return { ok: false, error: 'not_submittable_here' };
  if (blockedBy.length) return { ok: false, error: 'blocked' };
  const entry = d.forms(ref.formRef, ref.formVersion); if (!entry) return { ok: false, error: 'form_unavailable' };
  const prepared = prepareForm(entry); if (!prepared.ok) return { ok: false, error: 'form_unavailable' };         // unsupported component / behaviour => refuse, never degrade
  if (ref.schemaHash && ref.schemaHash !== prepared.form.schemaHash) return { ok: false, error: 'form_changed' };   // native form drifted from the version this requirement pinned
  const prefill = resolveBindings(entry, facts);
  const subs = await d.repo.listSubmissions(ctx.schoolId, a.id);
  const draft = await d.repo.getDraft(ctx.schoolId, a.id);
  const values = { ...(subs.at(-1)?.answers ?? {}), ...(draft?.answers ?? {}) };
  const history = await d.repo.listHistory(ctx.schoolId, a.id);
  const correctionNote = a.state === 'corrections_required' ? ([...history].reverse().find((h) => h.event === 'request_corrections')?.reason ?? null) : null;
  const token = issueFormToken(d.tokenSecret, { a: a.id, g: ctx.parentId, f: ref.formRef, v: prepared.form.version, h: prepared.form.schemaHash, b: subs.length }, d.now().getTime());
  return { ok: true, state: a.state, form: prepared.form, prefill, values, token, correctionNote, attempt: subs.length + 1, hasDraft: !!draft };
}

export async function startRequirement(d: ActionDeps, ctx: PortContext, studentKey: string, enrollmentKey: string | null, assignmentId: string): Promise<ActionResult> {
  const r = await guardianTarget(d, ctx, studentKey, enrollmentKey, assignmentId); if ('error' in r) return fail(r.error);
  if (r.t.blockedBy.length) return fail('blocked', { blockedBy: r.t.blockedBy });
  const x = await transitionAssignment(d.repo, ctx.schoolId, r.t.a.enrollmentObjectId, r.t.a.id, 'start', { kind: 'guardian', id: ctx.parentId }, { at: d.now().toISOString() });
  return x.ok ? { ok: true, state: x.assignment.state, assignment: x.assignment } : fail(x.error);
}

/** "Save and finish later": stores ONLY unlocked, known fields; no validation; never evidence; authorization re-checked. */
export async function saveDraft(d: ActionDeps, ctx: PortContext, studentKey: string, enrollmentKey: string | null, assignmentId: string, raw: Record<string, unknown>): Promise<ActionResult> {
  const r = await guardianTarget(d, ctx, studentKey, enrollmentKey, assignmentId); if ('error' in r) return fail(r.error);
  const { a, facts } = r.t; const ref = a.template.ref;
  if (!SUBMISSION_KINDS.includes(a.template.kind) || !ref?.formRef || !ref.formVersion) return fail('not_submittable_here');
  if (!['not_started', 'in_progress', 'corrections_required'].includes(a.state)) return fail('illegal_from_state');
  const entry = d.forms(ref.formRef, ref.formVersion); const prepared = entry && prepareForm(entry); if (!entry || !prepared || !prepared.ok) return fail('form_unavailable');
  await d.repo.saveDraft({ schoolId: ctx.schoolId, assignmentId: a.id, answers: sanitizeDraft(prepared.form.blocks, resolveBindings(entry, facts), raw), savedBy: ctx.parentId, at: d.now().toISOString() });
  if (a.state === 'not_started') { const x = await transitionAssignment(d.repo, ctx.schoolId, a.enrollmentObjectId, a.id, 'start', { kind: 'guardian', id: ctx.parentId }, { at: d.now().toISOString() }); if (!x.ok && x.error !== 'conflict') return fail(x.error); }
  return { ok: true, state: (await d.repo.getAssignment(ctx.schoolId, a.id))!.state, assignment: (await d.repo.getAssignment(ctx.schoolId, a.id))! };
}

/** Guardian submit. Order: authorize (again) -> verify token -> replay check -> kind/blocked/state -> validate (server) -> ATOMIC commit. */
export async function submitRequirement(d: ActionDeps, ctx: PortContext, studentKey: string, enrollmentKey: string | null, assignmentId: string, token: unknown, raw: Record<string, unknown>): Promise<ActionResult> {
  const r = await guardianTarget(d, ctx, studentKey, enrollmentKey, assignmentId); if ('error' in r) return fail(r.error);
  const { a, blockedBy, facts } = r.t; const ref = a.template.ref;
  const tk = verifyFormToken(d.tokenSecret, token, d.now().getTime()); if (!tk.ok) return fail(tk.error);
  const c = tk.claims;
  if (c.a !== a.id || c.g !== ctx.parentId) return fail('bad_token');                         // token for another requirement or another guardian
  // REPLAY: the same token already produced a submission -> report the original outcome, change nothing.
  const prior = await d.repo.listSubmissions(ctx.schoolId, a.id);
  if (prior.some((s) => s.idempotencyKey === c.n)) return { ok: true, state: a.state, assignment: a, replayed: true };
  if (!SUBMISSION_KINDS.includes(a.template.kind) || !ref?.formRef || !ref.formVersion) return fail('not_submittable_here');
  if (blockedBy.length) return fail('blocked', { blockedBy });
  // The form is whatever THIS requirement pinned; the token must agree (forged form/version => rejected, never trusted)
  const entry = d.forms(ref.formRef, ref.formVersion); const prepared = entry && prepareForm(entry);
  if (!entry || !prepared || !prepared.ok) return fail('form_unavailable');
  const f = prepared.form;
  if (c.f !== ref.formRef || c.v !== ref.formVersion || c.h !== f.schemaHash || (ref.schemaHash && ref.schemaHash !== f.schemaHash)) return fail('form_changed');
  if (c.b !== prior.length) return fail('stale_form');                                       // someone else submitted since this form was opened
  // legality BEFORE doing work (dry run of the same state machine the commit uses)
  const dry = applyEvent({ state: a.state, template: a.template }, 'submit', { kind: 'guardian', id: ctx.parentId }, { at: d.now().toISOString(), assignmentId: a.id, validSubmission: true });
  if (!dry.ok) return fail(dry.error);
  const val = validateNativeSubmission(f.blocks, resolveBindings(entry, facts), raw, f.rules);
  if (!val.ok) return fail(val.code === 'unknown_field' ? 'unknown_field' : val.code === 'tampered_field' ? 'forged_field' : 'invalid_submission_fields', { fieldErrors: val.fieldErrors });
  const at = d.now().toISOString();
  const submission: SubmissionRecord = {
    id: randomUUID(), schoolId: ctx.schoolId, assignmentId: a.id, enrollmentObjectId: a.enrollmentObjectId, studentObjectId: a.studentObjectId,
    studentPermanentId: a.studentPermanentId, enrollmentPermanentId: a.enrollmentPermanentId, submittedBy: ctx.parentId, at, attempt: prior.length + 1, idempotencyKey: c.n,
    formRef: ref.formRef, formVersion: f.version, schemaHash: f.schemaHash, contentHash: f.contentHash, answers: val.answers, lockedKeys: val.lockedKeys, proposedChanges: val.proposedChanges,
  };
  const x = await transitionAssignment(d.repo, ctx.schoolId, a.enrollmentObjectId, a.id, 'submit', { kind: 'guardian', id: ctx.parentId }, { at, validSubmission: true, submission, clearDraft: true });
  if (!x.ok) {
    // lost a race to the SAME token (double click / replay in flight): report the winner's outcome, not an error
    if ((x.error === 'duplicate_submission' || x.error === 'conflict') && (await d.repo.listSubmissions(ctx.schoolId, a.id)).some((s) => s.idempotencyKey === c.n)) return { ok: true, state: (await d.repo.getAssignment(ctx.schoolId, a.id))!.state, assignment: (await d.repo.getAssignment(ctx.schoolId, a.id))!, replayed: true };
    return fail(x.error);
  }
  return { ok: true, state: x.assignment.state, assignment: x.assignment };
}

export type StaffAction = 'begin_review' | 'approve' | 'request_corrections' | 'waive' | 'staff_complete' | 'reopen';
export interface StaffCtx { schoolId: string; staffId: string }
/** `reason` is PARENT-VISIBLE (correction explanation / waiver reason). `internalNote` is staff-only and stored separately. */
export async function staffAct(d: ActionDeps, staff: StaffCtx, assignmentId: string, action: StaffAction, reason?: string, internalNote?: string): Promise<ActionResult> {
  if (!d.staffDirectory?.(staff.schoolId, staff.staffId)) return fail('forbidden');             // must be a staff member OF THIS SCHOOL
  const a = await d.repo.getAssignment(staff.schoolId, assignmentId); if (!a) return fail('not_found');
  // Documents are approved / sent back ONLY through the document review path, which binds the decision to ONE version and checks its release status.
  if (a.template.kind === 'document_upload' && (action === 'approve' || action === 'request_corrections')) return fail('document_review_required');
  const actor: Actor = { kind: 'staff', id: staff.staffId };
  const x = await transitionAssignment(d.repo, staff.schoolId, a.enrollmentObjectId, a.id, action, actor, { at: d.now().toISOString(), reason, internalNote });
  return x.ok ? { ok: true, state: x.assignment.state, assignment: x.assignment } : fail(x.error);
}

/** What a staff member sees when reviewing. Staff-only: guardians have no code path to this function. */
export async function staffReviewData(d: ActionDeps, staff: StaffCtx, assignmentId: string) {
  if (!d.staffDirectory?.(staff.schoolId, staff.staffId)) return null;
  const a = await d.repo.getAssignment(staff.schoolId, assignmentId); if (!a) return null;
  const ref = a.template.ref; const entry = ref?.formRef && ref.formVersion ? d.forms(ref.formRef, ref.formVersion) : null;
  const prepared = entry ? prepareForm(entry) : null;
  return {
    assignment: a, submissions: await d.repo.listSubmissions(staff.schoolId, a.id), history: await d.repo.listHistory(staff.schoolId, a.id),
    notes: await d.repo.listStaffNotes(staff.schoolId, a.id), form: prepared && prepared.ok ? prepared.form : null,
  };
}

/** Narrow SYSTEM intake for future verified evidence (contract completion, payment, financial aid, tuition setup). The caller must have
 *  authenticated the provider; this function never accepts a browser/parent claim. Replay-safe: one proof confirms one requirement. */
export async function ingestEvidence(d: ActionDeps, schoolId: string, assignmentId: string, proof: EvidenceProof): Promise<ActionResult> {
  const a = await d.repo.getAssignment(schoolId, assignmentId); if (!a) return fail('not_found');
  const all = await d.repo.listSchoolAssignments(schoolId);
  if (all.some((x) => x.evidence.some((e) => e.ref === proof.ref && e.type === proof.type))) return fail('evidence_already_used');
  const x = await transitionAssignment(d.repo, schoolId, a.enrollmentObjectId, a.id, 'verify_evidence', { kind: 'system', id: null }, { at: d.now().toISOString(), evidence: proof });
  return x.ok ? { ok: true, state: x.assignment.state, assignment: x.assignment } : fail(x.error);
}
