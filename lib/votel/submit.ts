// Parent submission of a Votel-backed form.
//
// Order of operations (each step is a security or integrity boundary):
//   1. idempotency key shape check
//   2. authorizeVotelRequest   — identity/tenant/family/student, all server-derived
//   3. strict answer parsing   — unknown keys REJECTED (a smuggled `contact_id`,
//                                `account_id` or unmapped field is an error, not ignored)
//   4. per-block validation    — server-side, by the approved import's block types
//   5. patch computation       — only approved-writable custom_* fields, only in-scope
//                                student slots, only CHANGED answers (blank = clear only when a value was
//                                shown and the field is optional), only the family contact
//   6. idempotent persistence  — the submission lives in OUR database first; a Votel
//                                outage can never lose a parent's answers
//   7. sync (creator only)     — a duplicate retry returns the stored outcome and does
//                                not touch Votel

import { classifyContactField, validateAnswer } from './form-adapter.ts';
import { validateUploads, type UploadedFile, type ValidFile } from './files.ts';
import { authorizeVotelRequest, fieldInScope, type AuthorizedContext, type SessionClaims } from './authz.ts';
import { syncSubmission, type SyncDeps } from './sync.ts';
import type { SyncPatch } from './repo.ts';
import type { SyncStatus } from './types.ts';

export type SubmitErrorCode = 'bad_idempotency_key' | 'unknown_field' | 'validation';
export class VotelSubmitError extends Error {
  readonly code: SubmitErrorCode;
  readonly details: Record<string, string>;
  constructor(code: SubmitErrorCode, details: Record<string, string> = {}) {
    super(`submit:${code}`); this.name = 'VotelSubmitError'; this.code = code; this.details = details;
  }
}

export interface SubmitInput {
  claims: SessionClaims;
  assignmentId: string;
  studentId?: string | null;
  idempotencyKey: string;
  /** Raw browser answers keyed by Votel node id. Untrusted. */
  answers: Record<string, unknown>;
  /** Uploaded files keyed by Votel node id (file_upload nodes only). Untrusted. */
  files?: Record<string, UploadedFile[]>;
  /**
   * Values the browser was SHOWN (prefill), keyed by Votel node id. Untrusted; used only to
   *  (a) tell "left alone" from "cleared on purpose" and skip unchanged fields, so a stale form never
   *      re-asserts values it did not change, and
   *  (b) pin the conflict baseline: if Votel's live value differs from what the parent saw, the sync
   *      stops in `conflict` instead of overwriting a newer admin change.
   * A tampered base can only affect the parent's own, already-writable family fields.
   */
  base?: Record<string, string>;
}
export interface SubmitResult { submissionId: string; created: boolean; syncStatus: SyncStatus; syncError: string | null }

const IDEM_RE = /^[A-Za-z0-9_-]{16,64}$/;

/**
 * Pure: which contact fields would this submission write? Exported for tests.
 *
 * Omitted vs cleared (the distinction the brief asks for):
 *   - key not posted                         -> untouched
 *   - posted, equals what the parent was shown -> untouched (never re-asserted)
 *   - posted non-blank, differs               -> write the new value
 *   - posted blank, parent was shown a value, field optional -> CLEAR (patch value '')
 *   - posted blank, nothing was shown / field required       -> untouched (blank never clears by accident)
 * Without `base` (legacy callers) blank is always untouched and non-blank always written.
 */
export function computeWritableFields(ctx: AuthorizedContext, answers: Record<string, string>, base?: Record<string, string>): Record<string, string> {
  const writable = new Set(ctx.form.writableContactFields);
  const required = new Set(ctx.blocks.filter((b) => 'key' in b && (b as { required?: boolean }).required === true).map((b) => (b as { key: string }).key));
  const out: Record<string, string> = {};
  for (const [nodeId, value] of Object.entries(answers)) {
    const cf = ctx.mappings[nodeId];
    if (!cf) continue;                                    // unmapped node: submission-only
    if (classifyContactField(cf).kind === 'standard') continue; // v1: standard fields are never written
    if (!writable.has(cf)) continue;                      // not approved for writeback
    if (!fieldInScope(ctx, cf)) continue;                 // sibling / out-of-scope slot
    const shown = base ? (base[nodeId] ?? '').trim() : null;
    const v = value.trim();
    if (v === '') {
      if (shown !== null && shown !== '' && !required.has(nodeId)) out[cf] = '';   // explicit clear
      continue;
    }
    if (shown !== null && v === shown) continue;          // unchanged: do not re-assert
    out[cf] = v;
  }
  return out;
}

export async function submitVotelForm(input: SubmitInput, deps: SyncDeps): Promise<SubmitResult> {
  if (!IDEM_RE.test(input.idempotencyKey)) throw new VotelSubmitError('bad_idempotency_key');

  const ctx = await authorizeVotelRequest(input.claims, { assignmentId: input.assignmentId, studentId: input.studentId }, deps.mapping);

  const blockByKey = new Map<string, (typeof ctx.blocks)[number]>();
  for (const b of ctx.blocks) if ('key' in b) blockByKey.set(b.key, b);

  const unknown: Record<string, string> = {};
  for (const k of Object.keys(input.answers)) if (!blockByKey.has(k) || blockByKey.get(k)!.type === 'file_upload') unknown[k] = 'not a field on this form';
  for (const k of Object.keys(input.files ?? {})) if (blockByKey.get(k)?.type !== 'file_upload') unknown[k] = 'not a file field on this form';
  if (Object.keys(unknown).length) throw new VotelSubmitError('unknown_field', unknown);

  const clean: Record<string, string> = {};
  const errors: Record<string, string> = {};
  const validFiles: Array<ValidFile & { fieldKey: string }> = [];
  for (const [key, block] of blockByKey) {
    if (block.type === 'file_upload') {
      const fb = block as unknown as { label: string; required?: boolean; accept?: string; max_size_mb?: number; max_files?: number };
      const r = validateUploads({ label: fb.label, required: fb.required === true, accept: fb.accept, max_size_mb: fb.max_size_mb ?? 10, max_files: fb.max_files ?? 1 }, input.files?.[key] ?? []);
      if (!r.ok) errors[key] = r.error;
      else if (r.files.length) { for (const f of r.files) validFiles.push({ ...f, fieldKey: key }); clean[key] = `${r.files.length} file(s): ${r.files.map((f) => f.originalFilename).join(', ')}`.slice(0, 500); }
      continue;
    }
    if (block.readOnly) { continue; }                   // locked prefill fields are not accepted back
    const r = validateAnswer(block, input.answers[key]);
    if (r.ok) { if (r.value !== '' || key in input.answers) clean[key] = r.value; } else errors[key] = r.error;
  }
  // A locked field the browser tried to set is also an error (tamper), not silently dropped.
  for (const key of Object.keys(input.answers)) {
    const b = blockByKey.get(key);
    if (b?.readOnly) errors[key] = 'field is locked';
  }
  if (Object.keys(errors).length) throw new VotelSubmitError('validation', errors);

  const base: Record<string, string> | undefined = input.base
    ? Object.fromEntries(Object.entries(input.base).filter(([k, v]) => k in ctx.mappings && typeof v === 'string').map(([k, v]) => [k, v.slice(0, 4000)]))
    : undefined;
  const fields = computeWritableFields(ctx, clean, base);
  // Conflict baseline = what the parent saw, per patched contact field (empty string = "was empty").
  const before: Record<string, string | null> = {};
  if (base) for (const [nodeId, cf] of Object.entries(ctx.mappings)) if (cf in fields) before[cf] = (base[nodeId] ?? '').trim();
  const patch: SyncPatch | null = Object.keys(fields).length ? { contactId: ctx.familyContactId, fields, before } : null;

  const { submission, created } = await deps.subs.insertIdempotent({
    schoolId: ctx.schoolId, familyId: ctx.familyId, parentId: ctx.parentId,
    studentId: ctx.student?.id ?? null, assignmentId: ctx.assignment.id,
    votelFormId: ctx.form.votelFormId, formVersion: ctx.form.version,
    idempotencyKey: input.idempotencyKey, answers: clean, patch,
    syncStatus: patch ? 'pending' : 'no_changes',
  }, validFiles);

  if (!created) {
    // Duplicate retry: report what is stored, perform no side effects.
    return { submissionId: submission.id, created: false, syncStatus: submission.syncStatus, syncError: submission.lastError };
  }
  if (!patch) return { submissionId: submission.id, created: true, syncStatus: 'no_changes', syncError: null };
  const outcome = await syncSubmission(submission.id, deps);
  return { submissionId: submission.id, created: true, syncStatus: outcome.status, syncError: outcome.error };
}
