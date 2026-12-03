// CRM sync engine: applies a stored patch to the EXACT family contact and
// proves the outcome by reading the contact back.
//
// Invariants (each has a test):
//  I1  `synced` is only ever set after a read-after-write confirms every patched
//      key holds the intended value. A 2xx alone is never trusted.
//  I2  Non-patched custom fields are compared before/after; any change moves the
//      row to `unverified` (needs a human), never `synced`.
//  I3  The write goes only to patch.contactId, and the reconciler re-derives the
//      family contact from the DB and refuses if it no longer matches.
//  I4  The client never retries a write; ambiguous outcomes (timeout / 5xx) are
//      settled by reading. Re-application is bounded (MAX_ATTEMPTS) with backoff.
//  I5  Status transitions are compare-and-set, so concurrent workers/duplicate
//      requests cannot double-apply.
//  I6  A key whose live value changed since the submission's snapshot is never
//      overwritten by a retry: the row becomes `conflict` and waits for a human
//      (dashboard: apply anyway / keep Votel's value). Automation never resolves it.
//  I7  When Votel's field_specs are available the patch is validated per field type
//      (options, calendar date, phone, readonly, enabled type) before any write.
//      A value cleared on purpose is '' in the patch; an omitted field is simply absent.

import { VotelApiError, VotelWriteBlockedError } from './client.ts';
import type { MappingRepo, SubmissionRepo, SubmissionRow, SyncPatch } from './repo.ts';
import { validatePatch, writePolicyFromEnv, type FieldSpecs, type WritePolicy } from './contact-fields.ts';
import type { SyncStatus, VotelLead } from './types.ts';

export interface VotelIO {
  getLead(contactId: string): Promise<VotelLead>;
  /** Preferred read: live custom fields + Votel's field_specs. When present, every patch is type-validated before any write. */
  getLeadView?(contactId: string): Promise<{ customFields: Record<string, string | null>; specs: FieldSpecs }>;
  writeLeadCustomFields(contactId: string, fields: Record<string, string>, validate?: { specs: FieldSpecs; policy?: WritePolicy }): Promise<number>;
}
export interface SyncDeps { mapping: MappingRepo; subs: SubmissionRepo; votel: VotelIO; now?: () => Date; policy?: WritePolicy }

export const MAX_ATTEMPTS = 5;
export const BACKOFF_MS = [60_000, 5 * 60_000, 30 * 60_000, 2 * 3_600_000, 12 * 3_600_000];
export const STALE_IN_FLIGHT_MS = 10 * 60_000;
/** `unverified` rows are re-read (never blindly re-written) at most this often. */
export const UNVERIFIED_RECHECK_MS = 60 * 60_000;

const norm = (v: string | null | undefined) => (v ?? '').trim();

export function diffPatch(current: Record<string, string | null>, wanted: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(wanted)) if (norm(current[k]) !== norm(v)) out[k] = v;
  return out;
}

export interface Verification {
  applied: boolean;
  /** keys NOT in the patch whose value differs between pre and post. */
  siblingsChanged: string[];
}
export function verify(pre: Record<string, string | null>, post: Record<string, string | null>, wanted: Record<string, string>): Verification {
  const applied = Object.entries(wanted).every(([k, v]) => norm(post[k]) === norm(v));
  const keys = new Set([...Object.keys(pre), ...Object.keys(post)]);
  const siblingsChanged = [...keys].filter((k) => !(k in wanted) && norm(pre[k]) !== norm(post[k]));
  return { applied, siblingsChanged };
}

function nextAt(now: Date, attempts: number): Date {
  return new Date(now.getTime() + BACKOFF_MS[Math.min(attempts, BACKOFF_MS.length) - 1]);
}

export interface SyncOutcome { status: SyncStatus; error: string | null }

/**
 * Attempt (or settle) the sync of one submission. Safe to call repeatedly and
 * concurrently: only the caller that wins the CAS into `in_flight` proceeds.
 */
export async function syncSubmission(subId: string, deps: SyncDeps, opts: { reconcile?: boolean } = {}): Promise<SyncOutcome> {
  const now = deps.now ?? (() => new Date());
  const sub = await deps.subs.get(subId);
  if (!sub) return { status: 'failed_permanent', error: 'submission_not_found' };
  const terminal: SyncStatus[] = ['synced', 'no_changes', 'failed_permanent'];
  if (terminal.includes(sub.syncStatus) || !sub.patch) return { status: sub.syncStatus, error: sub.lastError };

  // Duplicate client retries (not reconcile) never re-enter the write path.
  const claimable: SyncStatus[] = opts.reconcile ? ['pending', 'failed', 'unverified', 'in_flight'] : ['pending']  /* 'conflict' is never auto-claimed */;
  if (!claimable.includes(sub.syncStatus)) return { status: sub.syncStatus, error: sub.lastError };
  if (opts.reconcile && sub.syncStatus === 'in_flight' && now().getTime() - sub.updatedAt.getTime() < STALE_IN_FLIGHT_MS) {
    return { status: 'in_flight', error: sub.lastError }; // another worker is mid-flight
  }
  if (opts.reconcile && sub.nextAttemptAt && sub.nextAttemptAt > now() && sub.syncStatus !== 'in_flight') {
    return { status: sub.syncStatus, error: sub.lastError };
  }
  const attempts = sub.attempts + 1;
  const claimed = await deps.subs.transition(sub.id, claimable, 'in_flight', { attempts });
  if (!claimed) { const cur = await deps.subs.get(sub.id); return { status: cur?.syncStatus ?? 'in_flight', error: cur?.lastError ?? null }; }

  const finish = async (status: SyncStatus, error: string | null, extra: Partial<Pick<SubmissionRow, 'patch'>> = {}): Promise<SyncOutcome> => {
    const exhausted = (status === 'failed' || status === 'pending') && attempts >= MAX_ATTEMPTS && error !== 'writes_disabled';
    const final: SyncStatus = exhausted ? 'failed_permanent' : status;
    await deps.subs.transition(sub.id, ['in_flight'], final, {
      ...extra,
      lastError: error,
      nextAttemptAt: final === 'failed' || final === 'pending' ? nextAt(now(), attempts)
        : final === 'unverified' ? new Date(now().getTime() + UNVERIFIED_RECHECK_MS) : null,
      verifiedAt: final === 'synced' || final === 'no_changes' ? now() : null,
    });
    return { status: final, error };
  };

  try {
    const patch: SyncPatch = sub.patch;

    // I3: re-derive the target; a stored contact id is not trusted on its own.
    const primary = await deps.mapping.getFamilyPrimary(sub.familyId);
    if (!primary || primary.schoolId !== sub.schoolId || primary.votelContactId !== patch.contactId) {
      return finish('failed_permanent', 'contact_mapping_changed');
    }

    const read = async (): Promise<{ fields: Record<string, string | null>; specs: FieldSpecs | null }> => {
      if (deps.votel.getLeadView) { const v = await deps.votel.getLeadView(patch.contactId); return { fields: v.customFields, specs: v.specs }; }
      const l = await deps.votel.getLead(patch.contactId); return { fields: l.custom_fields ?? {}, specs: null };
    };
    const pre = await read();
    const preFields = pre.fields;
    const policy = deps.policy ?? writePolicyFromEnv();
    if (pre.specs) {
      const errs = validatePatch(pre.specs, patch.fields, policy);
      if (Object.keys(errs).length) return finish('failed_permanent', `field_validation:${Object.entries(errs).map(([k, c]) => `${k}=${c}`).join(',')}`);
    }
    const remaining = diffPatch(preFields, patch.fields);
    if (Object.keys(remaining).length === 0) {
      // Already holds the values (earlier ambiguous write landed, or nothing to change).
      const v = verify(preFields, preFields, patch.fields);
      return finish(v.applied ? (Object.keys(patch.fields).length ? 'synced' : 'no_changes') : 'failed', null, { patch: { ...patch, before: Object.keys(patch.before).length ? patch.before : preFields } });
    }

    // I6: never clobber a value that changed in Votel after our snapshot.
    const snapshot = Object.keys(patch.before).length ? patch.before : preFields;
    const conflicts = Object.keys(remaining).filter((k) => norm(preFields[k]) !== norm(snapshot[k]));
    if (conflicts.length > 0) return finish('conflict', `conflict_changed_since_submit:${conflicts.join(',')}`, { patch: { ...patch, before: snapshot } });

    const withSnapshot: SyncPatch = { ...patch, before: snapshot };
    let writeError: unknown = null;
    try {
      await deps.votel.writeLeadCustomFields(patch.contactId, remaining, pre.specs ? { specs: pre.specs, policy } : undefined);
    } catch (e) {
      writeError = e;
    }

    if (writeError instanceof VotelWriteBlockedError) {
      // Not attempted: put it back without burning an attempt.
      await deps.subs.transition(sub.id, ['in_flight'], 'pending', { attempts: sub.attempts, lastError: 'writes_disabled', nextAttemptAt: nextAt(now(), 1), patch: withSnapshot });
      return { status: 'pending', error: 'writes_disabled' };
    }

    // Whether the write threw or returned 2xx, READ BACK (I1, I4).
    let post: { fields: Record<string, string | null> };
    try {
      post = await read();
    } catch {
      return finish('unverified', writeError ? 'write_unconfirmed' : 'readback_failed', { patch: withSnapshot });
    }
    const v = verify(preFields, post.fields, patch.fields);
    if (v.siblingsChanged.length > 0) return finish('unverified', `sibling_fields_changed:${v.siblingsChanged.join(',')}`, { patch: withSnapshot });
    if (v.applied) return finish('synced', null, { patch: withSnapshot });
    const code = writeError instanceof VotelApiError ? `write_http_${writeError.status}` : writeError ? 'write_error' : 'write_not_applied';
    return finish('failed', code, { patch: withSnapshot });
  } catch (e) {
    const msg = e instanceof VotelApiError ? `read_http_${e.status}` : 'sync_error';
    return finish('failed', msg);
  }
}

/** Reconciler entry point: process everything that is due. */
export async function reconcileDue(deps: SyncDeps, limit = 25): Promise<Array<{ id: string } & SyncOutcome>> {
  const now = (deps.now ?? (() => new Date()))();
  const due = await deps.subs.listDue(now, new Date(now.getTime() - STALE_IN_FLIGHT_MS), limit);
  const out: Array<{ id: string } & SyncOutcome> = [];
  for (const s of due) out.push({ id: s.id, ...(await syncSubmission(s.id, deps, { reconcile: true })) });
  return out;
}
