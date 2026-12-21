// Document-upload COMMAND layer (S4). Same discipline as the form actions: identity comes from the verified caller context, authorization
// is re-evaluated on EVERY call, misses are uniform, and every state change ends in ONE atomic repo.commit (state + audit + document
// version + document events). A document upload NEVER completes a requirement: it only moves it to "submitted"; a staff member of the same
// school must approve one specific, released version.
import { randomUUID } from 'node:crypto';
import { guardianTarget, type ActionDeps, type StaffCtx } from '../enrollment-requirements/actions.ts';
import { transitionAssignment } from '../enrollment-requirements/transition.ts';
import { applyEvent } from '../enrollment-requirements/state.ts';
import type { PortContext } from '../school-data/port.ts';
import type { Actor, RequirementAssignment, RequirementState, RequirementTemplate } from '../enrollment-requirements/types.ts';
import { DEFAULT_ALLOWED, HARD_MAX_BYTES, isDocType, newStorageKey, safeFileName, validateFile, type FileInput, type FileReject } from './file-validate.ts';
import type { PrivateDocumentStore } from './storage.ts';
import type { MalwareScanner, ScanOutcome } from './scanner.ts';
import { DOWNLOAD_TTL_MS, issueDownloadToken, issueUploadToken, verifyToken, type DownloadClaims, type UploadClaims } from './tokens.ts';
import { foldVersion, isReleasable, MIME_FOR, type DocType, type DocumentEvent, type DocumentVersion, type UnscannedPolicy, type VersionStatus } from './types.ts';

export interface DocDeps extends ActionDeps { store: PrivateDocumentStore; scanner: MalwareScanner; unscanned: UnscannedPolicy }
export type DocError =
  | 'not_found' | 'forbidden' | 'blocked' | 'not_a_document_requirement' | 'illegal_from_state' | 'bad_token' | 'token_expired' | 'stale_form'
  | 'file_rejected' | 'duplicate_document' | 'file_quarantined' | 'storage_unavailable' | 'conflict' | 'actor_not_permitted' | 'reason_required'
  | 'no_document' | 'stale_version' | 'document_not_released' | 'policy_mismatch' | 'staff_id_required';
const fail = <T extends object>(error: DocError, extra?: T) => ({ ok: false as const, error, ...(extra ?? ({} as T)) });
const ev = (v: Pick<DocumentVersion, 'schoolId' | 'assignmentId'>, versionId: string | null, at: string, type: DocumentEvent['type'], actor: Actor, detail: Record<string, string> = {}): DocumentEvent =>
  ({ id: randomUUID(), schoolId: v.schoolId, assignmentId: v.assignmentId, versionId, at, type, actorKind: actor.kind, actorId: actor.id, detail });
const GUARDIAN_OPEN: RequirementState[] = ['not_started', 'in_progress', 'corrections_required'];

/** Requirement-level policy. `ref.allowed` may NARROW the default types; nothing can widen the hard caps. */
export function docPolicy(t: RequirementTemplate) {
  const allowed = (t.ref?.allowed ?? '').split(',').map((x) => x.trim()).filter(isDocType);
  const max = Number(t.ref?.maxBytes);
  return { allowed: allowed.length ? allowed : [...DEFAULT_ALLOWED], maxBytes: Number.isFinite(max) && max > 0 ? Math.min(max, HARD_MAX_BYTES) : HARD_MAX_BYTES, sensitive: t.ref?.sensitive === 'true', docType: t.ref?.docType ?? 'document' };
}
export interface VersionView { version: DocumentVersion; status: VersionStatus; releasable: boolean; latest: boolean }
async function versionViews(d: DocDeps, schoolId: string, assignmentId: string): Promise<VersionView[]> {
  const [vs, es] = await Promise.all([d.repo.listDocumentVersions(schoolId, assignmentId), d.repo.listDocumentEvents(schoolId, assignmentId)]);
  const live = [...vs].reverse().find((v) => !foldVersion(v.id, es).superseded);
  return vs.map((v) => { const status = foldVersion(v.id, es); return { version: v, status, releasable: isReleasable(status, d.unscanned), latest: v.id === live?.id }; });
}

// ---------------------------------------------------------------------------------------------------------------------------
// Guardian: open the upload panel / upload / view history
// ---------------------------------------------------------------------------------------------------------------------------
export type OpenUploadResult =
  | { ok: true; state: RequirementState; token: string; policy: ReturnType<typeof docPolicy>; versions: GuardianVersionView[]; correctionNote: string | null; canUpload: boolean }
  | { ok: false; error: DocError };
/** Guardian-safe projection: NO storage key, NO hash, NO internal notes. */
export interface GuardianVersionView { id: string; version: number; at: string; displayName: string; sizeBytes: number; scan: VersionStatus['scan']; review: VersionStatus['review']; superseded: boolean; downloadable: boolean }
const gv = (v: VersionView): GuardianVersionView => ({ id: v.version.id, version: v.version.version, at: v.version.at, displayName: v.version.displayName, sizeBytes: v.version.sizeBytes, scan: v.status.scan, review: v.status.review, superseded: v.status.superseded, downloadable: v.releasable });

export async function openUpload(d: DocDeps, ctx: PortContext, studentKey: string, enrollmentKey: string | null, assignmentId: string): Promise<OpenUploadResult> {
  const r = await guardianTarget(d, ctx, studentKey, enrollmentKey, assignmentId); if ('error' in r) return fail(r.error);
  const { a, blockedBy } = r.t;
  if (a.template.kind !== 'document_upload') return fail('not_a_document_requirement');
  const views = await versionViews(d, ctx.schoolId, a.id);
  const history = await d.repo.listHistory(ctx.schoolId, a.id);
  const correctionNote = a.state === 'corrections_required' ? ([...history].reverse().find((h) => h.event === 'request_corrections' || h.event === 'security_reject')?.reason ?? null) : null;
  const token = issueUploadToken(d.tokenSecret, { a: a.id, g: ctx.parentId, b: views.length }, d.now().getTime());
  return { ok: true, state: a.state, token, policy: docPolicy(a.template), versions: views.map(gv), correctionNote, canUpload: GUARDIAN_OPEN.includes(a.state) && blockedBy.length === 0 };
}

export type UploadResult =
  | { ok: true; state: RequirementState; version: GuardianVersionView; replayed?: boolean }
  | { ok: false; error: DocError; reject?: FileReject; detail?: string; scan?: string };

export async function uploadDocument(d: DocDeps, ctx: PortContext, studentKey: string, enrollmentKey: string | null, assignmentId: string, token: unknown, file: FileInput): Promise<UploadResult> {
  // 1. authorize (again) — a guardian revoked mid-session loses the ability to upload on the very next request
  const r = await guardianTarget(d, ctx, studentKey, enrollmentKey, assignmentId); if ('error' in r) return fail(r.error);
  const { a, blockedBy } = r.t;
  const tk = verifyToken<UploadClaims>(d.tokenSecret, token, 'up', d.now().getTime()); if (!tk.ok) return fail(tk.error);
  const c = tk.claims; if (c.a !== a.id || c.g !== ctx.parentId) return fail('bad_token');
  if (a.template.kind !== 'document_upload') return fail('not_a_document_requirement');
  // 2. replay: the same upload token already produced a version -> report that outcome, change nothing
  const before = await versionViews(d, ctx.schoolId, a.id);
  const again = before.find((v) => v.version.idempotencyKey === c.n);
  if (again) return { ok: true, state: a.state, version: gv(again), replayed: true };
  if (blockedBy.length) return fail('blocked');
  if (c.b !== before.length) return fail('stale_form');                                   // someone uploaded since this panel was opened
  const dry = applyEvent({ state: a.state, template: a.template }, 'submit', { kind: 'guardian', id: ctx.parentId }, { at: d.now().toISOString(), assignmentId: a.id, validSubmission: true });
  if (!dry.ok) return fail(dry.error === 'actor_not_permitted' ? 'actor_not_permitted' : 'illegal_from_state');
  // 3. content validation (bytes decide; name/MIME only have to AGREE)
  const pol = docPolicy(a.template);
  const chk = validateFile(file, pol); if (!chk.ok) return fail('file_rejected', { reject: chk.reject, detail: chk.detail });
  if (before.some((v) => v.version.sha256 === chk.sha256)) return fail('duplicate_document');
  // 4. private storage (opaque key), THEN scan, THEN one atomic commit. Any failure after the put removes the blob again.
  const at = d.now().toISOString(); const key = newStorageKey();
  try { await d.store.put(key, file.bytes); } catch { return fail('storage_unavailable'); }
  let scan: ScanOutcome;
  try { scan = await d.scanner.scan(file.bytes, { sha256: chk.sha256, type: chk.type }); } catch { scan = { status: 'failed', engine: d.scanner.engine, detail: 'scanner error' }; }
  const guardian: Actor = { kind: 'guardian', id: ctx.parentId }, system: Actor = { kind: 'system', id: null };
  const version: DocumentVersion = {
    id: randomUUID(), schoolId: ctx.schoolId, assignmentId: a.id, enrollmentObjectId: a.enrollmentObjectId, studentObjectId: a.studentObjectId,
    studentPermanentId: a.studentPermanentId, enrollmentPermanentId: a.enrollmentPermanentId, version: before.length + 1, uploadedBy: ctx.parentId, at, idempotencyKey: c.n,
    displayName: safeFileName(file.name, chk.type), storageKey: key, sha256: chk.sha256, sizeBytes: chk.size, detectedType: chk.type, declaredMime: (file.declaredMime || '').slice(0, 100),
  };
  const events: DocumentEvent[] = [ev(version, version.id, at, 'uploaded', guardian, { name: version.displayName, size: String(chk.size) }), ev(version, version.id, at, 'scan_recorded', system, { status: scan.status, engine: scan.engine, ...(scan.detail ? { detail: scan.detail } : {}) })];
  const status = (): VersionView => ({ version, status: foldVersion(version.id, events), releasable: false, latest: true });
  if (scan.status === 'infected') {
    // QUARANTINE: kept (evidence + audit), never released, and it does NOT move the requirement to review.
    events.push(ev(version, version.id, at, 'security_rejected', system, { reason: 'infected' }));
    const rec = await d.repo.recordDocument({ schoolId: ctx.schoolId, version, events });
    if (!rec.ok) { await d.store.remove(key); return fail('conflict'); }
    return { ok: false, error: 'file_quarantined', scan: scan.status };
  }
  const prev = before.find((v) => v.latest && !v.status.superseded);
  if (prev) events.push(ev(version, prev.version.id, at, 'superseded', guardian, { by: version.id }));          // history preserved; only the pointer of "current" moves
  const x = await transitionAssignment(d.repo, ctx.schoolId, a.enrollmentObjectId, a.id, 'submit', guardian, { at, validSubmission: true, documentVersion: version, documentEvents: events });
  if (!x.ok) {
    // lost a race: if OUR token won, report that; otherwise the blob is an orphan -> remove it (compensation)
    const won = (await d.repo.listDocumentVersions(ctx.schoolId, a.id)).find((v) => v.idempotencyKey === c.n);
    if (!won) await d.store.remove(key);
    else return { ok: true, state: (await d.repo.getAssignment(ctx.schoolId, a.id))!.state, version: gv(status()), replayed: true };
    return fail(x.error === 'duplicate_submission' ? 'duplicate_document' : x.error === 'conflict' ? 'conflict' : (x.error as DocError));
  }
  return { ok: true, state: x.assignment.state, version: gv(status()) };
}

// ---------------------------------------------------------------------------------------------------------------------------
// System: a scan result that arrives after upload (async scanners)
// ---------------------------------------------------------------------------------------------------------------------------
export async function recordScanResult(d: DocDeps, schoolId: string, versionId: string, outcome: ScanOutcome): Promise<{ ok: true; state: RequirementState; needsStaffAttention?: boolean } | { ok: false; error: DocError }> {
  const v = await d.repo.getDocumentVersion(schoolId, versionId); if (!v) return fail('not_found');
  const a = await d.repo.getAssignment(schoolId, v.assignmentId); if (!a) return fail('not_found');
  const at = d.now().toISOString(); const system: Actor = { kind: 'system', id: null };
  const events = [ev(v, v.id, at, 'scan_recorded', system, { status: outcome.status, engine: outcome.engine, ...(outcome.detail ? { detail: outcome.detail } : {}) })];
  if (outcome.status !== 'infected') { const rec = await d.repo.recordDocument({ schoolId, events }); return rec.ok ? { ok: true, state: a.state } : fail('conflict'); }
  events.push(ev(v, v.id, at, 'security_rejected', system, { reason: 'infected' }));
  if (['in_progress', 'submitted', 'under_review'].includes(a.state)) {
    const x = await transitionAssignment(d.repo, schoolId, a.enrollmentObjectId, a.id, 'security_reject', system, { at, reason: 'The file could not be accepted after a security check. Please upload a different file.', documentEvents: events });
    return x.ok ? { ok: true, state: x.assignment.state } : fail(x.error === 'conflict' ? 'conflict' : 'illegal_from_state');
  }
  const rec = await d.repo.recordDocument({ schoolId, events });                         // already completed/waived: flag for staff, never auto-change a decision
  return rec.ok ? { ok: true, state: a.state, needsStaffAttention: a.state === 'completed' } : fail('conflict');
}

// ---------------------------------------------------------------------------------------------------------------------------
// Staff: review one SPECIFIC version
// ---------------------------------------------------------------------------------------------------------------------------
export type DocStaffAction = 'begin_review' | 'approve' | 'request_corrections' | 'waive' | 'reopen';
export type DocStaffResult = { ok: true; state: RequirementState; assignment: RequirementAssignment } | { ok: false; error: DocError };
export async function staffDocumentAct(d: DocDeps, staff: StaffCtx, assignmentId: string, action: DocStaffAction, o: { versionId?: string; reason?: string; internalNote?: string } = {}): Promise<DocStaffResult> {
  if (!d.staffDirectory?.(staff.schoolId, staff.staffId)) return fail('forbidden');
  const a = await d.repo.getAssignment(staff.schoolId, assignmentId); if (!a) return fail('not_found');
  if (a.template.kind !== 'document_upload') return fail('not_a_document_requirement');
  const at = d.now().toISOString(); const actor: Actor = { kind: 'staff', id: staff.staffId };
  let documentEvents: DocumentEvent[] | undefined; let satisfyingDocumentVersionId: string | undefined;
  if (action === 'approve' || action === 'request_corrections') {
    const views = await versionViews(d, staff.schoolId, a.id);
    const latest = views.find((v) => v.latest);
    if (!latest) return fail('no_document');
    if (!o.versionId || o.versionId !== latest.version.id) return fail('stale_version');            // a decision is bound to the exact version the reviewer looked at
    if (action === 'approve') {
      if (!latest.releasable) return fail('document_not_released');                                  // infected / failed / pending / unscanned-under-hold: never approvable
      satisfyingDocumentVersionId = latest.version.id;
      documentEvents = [ev(latest.version, latest.version.id, at, 'approved', actor)];
    } else documentEvents = [ev(latest.version, latest.version.id, at, 'correction_requested', actor, { reason: (o.reason ?? '').trim().slice(0, 500) })];
  }
  const x = await transitionAssignment(d.repo, staff.schoolId, a.enrollmentObjectId, a.id, action, actor, { at, reason: o.reason, internalNote: o.internalNote, documentEvents, satisfyingDocumentVersionId });
  return x.ok ? { ok: true, state: x.assignment.state, assignment: x.assignment } : fail(x.error as DocError);
}

export async function staffDocumentData(d: DocDeps, staff: StaffCtx, assignmentId: string) {
  if (!d.staffDirectory?.(staff.schoolId, staff.staffId)) return null;
  const a = await d.repo.getAssignment(staff.schoolId, assignmentId); if (!a || a.template.kind !== 'document_upload') return null;
  const views = await versionViews(d, staff.schoolId, a.id);
  return { assignment: a, policy: docPolicy(a.template), versions: views, events: await d.repo.listDocumentEvents(staff.schoolId, a.id), history: await d.repo.listHistory(staff.schoolId, a.id), notes: await d.repo.listStaffNotes(staff.schoolId, a.id) };
}

// ---------------------------------------------------------------------------------------------------------------------------
// Short-lived, authorized viewing / download
// ---------------------------------------------------------------------------------------------------------------------------
export type Principal = { kind: 'guardian'; schoolId: string; parentId: string } | { kind: 'staff'; schoolId: string; staffId: string };
async function authorize(d: DocDeps, p: Principal, versionId: string): Promise<{ v: DocumentVersion; a: RequirementAssignment; views: VersionView[] } | null> {
  const v = await d.repo.getDocumentVersion(p.schoolId, versionId); if (!v || v.schoolId !== p.schoolId) return null;        // other school => indistinguishable from "no such document"
  const a = await d.repo.getAssignment(p.schoolId, v.assignmentId); if (!a || a.enrollmentObjectId !== v.enrollmentObjectId || a.studentObjectId !== v.studentObjectId) return null;
  if (p.kind === 'staff') { if (!d.staffDirectory?.(p.schoolId, p.staffId)) return null; }
  else {
    const ctx: PortContext = { schoolId: p.schoolId, parentId: p.parentId };
    const mine = (await d.port.listStudentsForGuardian(ctx)).find((s) => s.votelObjectId === v.studentObjectId && s.permanentStudentId === v.studentPermanentId);
    if (!mine?.portalStudentId) return null;
    const pol = docPolicy(a.template);
    if (!(await d.port.getStudent(ctx, mine.portalStudentId, pol.sensitive ? 'view_medical' : 'view_student'))) return null;   // revoked / downgraded => no access
    const enr = (await d.port.listEnrollments(ctx, mine.portalStudentId)).find((e) => e.votelObjectId === v.enrollmentObjectId && e.permanentEnrollmentId === v.enrollmentPermanentId);
    if (!enr) return null;
  }
  return { v, a, views: await versionViews(d, p.schoolId, a.id) };
}
export type DownloadIssue = { ok: true; token: string; expiresInSec: number } | { ok: false; error: DocError };
export async function issueDownloadUrl(d: DocDeps, p: Principal, versionId: string, ttlMs = DOWNLOAD_TTL_MS): Promise<DownloadIssue> {
  const z = await authorize(d, p, versionId); if (!z) return fail('not_found');
  const view = z.views.find((x) => x.version.id === versionId)!;
  if (!view.releasable) return fail('document_not_released');
  const actor: Actor = p.kind === 'staff' ? { kind: 'staff', id: p.staffId } : { kind: 'guardian', id: p.parentId };
  const rec = await d.repo.recordDocument({ schoolId: p.schoolId, events: [ev(z.v, z.v.id, d.now().toISOString(), 'url_issued', actor)] }); if (!rec.ok) return fail('conflict');
  const token = issueDownloadToken(d.tokenSecret, { v: versionId, k: p.kind, p: p.kind === 'staff' ? p.staffId : p.parentId, s: p.schoolId }, d.now().getTime(), ttlMs);
  return { ok: true, token, expiresInSec: Math.round(Math.min(ttlMs, 300_000) / 1000) };
}
export type Redeemed = { ok: true; bytes: Buffer; contentType: string; fileName: string } | { ok: false; error: DocError };
/** The ONLY path by which stored bytes leave the private store. Signature + expiry + FRESH authorization + release status all re-checked. */
export async function redeemDownload(d: DocDeps, token: unknown): Promise<Redeemed> {
  const tk = verifyToken<DownloadClaims>(d.tokenSecret, token, 'dl', d.now().getTime()); if (!tk.ok) return fail(tk.error);
  const c = tk.claims;
  const p: Principal = c.k === 'staff' ? { kind: 'staff', schoolId: c.s, staffId: c.p } : { kind: 'guardian', schoolId: c.s, parentId: c.p };
  const z = await authorize(d, p, c.v); if (!z) return fail('not_found');
  const view = z.views.find((x) => x.version.id === c.v)!;
  if (!view.releasable) return fail('document_not_released');
  const bytes = await d.store.get(z.v.storageKey); if (!bytes) return fail('not_found');
  const actor: Actor = p.kind === 'staff' ? { kind: 'staff', id: p.staffId } : { kind: 'guardian', id: p.parentId };
  const rec = await d.repo.recordDocument({ schoolId: c.s, events: [ev(z.v, z.v.id, d.now().toISOString(), 'viewed', actor)] });   // log BEFORE release; no audit row => no bytes
  if (!rec.ok) return fail('conflict');
  return { ok: true, bytes, contentType: MIME_FOR[z.v.detectedType as DocType], fileName: z.v.displayName };
}

// ---------------------------------------------------------------------------------------------------------------------------
// Recovery: blobs that were stored but never committed (crash between put and commit)
// ---------------------------------------------------------------------------------------------------------------------------
export async function findOrphanBlobs(d: DocDeps, schoolIds: readonly string[]): Promise<string[]> {
  const known = new Set<string>();
  for (const s of schoolIds) for (const v of await d.repo.listSchoolDocumentVersions(s)) known.add(v.storageKey);
  return (await d.store.keys()).filter((k) => !known.has(k));
}
