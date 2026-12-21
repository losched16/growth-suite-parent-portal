// Document-upload evidence model (S4). Pure types + pure folding. The BYTES live only in a private store addressed by an opaque random
// key; the database holds metadata and an append-only event log. Nothing about a document is ever written to a native Growth Suite
// custom-object field, and nothing here points at a public bucket or URL.
import type { ActorKind } from '../enrollment-requirements/types.ts';

export const DOC_TYPES = ['pdf', 'png', 'jpeg'] as const;
export type DocType = (typeof DOC_TYPES)[number];
export const MIME_FOR: Record<DocType, string> = { pdf: 'application/pdf', png: 'image/png', jpeg: 'image/jpeg' };
export const EXT_FOR: Record<DocType, string> = { pdf: 'pdf', png: 'png', jpeg: 'jpg' };

/** Immutable record of ONE uploaded file. A replacement is a NEW version; old versions and their bytes are never edited or deleted. */
export interface DocumentVersion {
  id: string; schoolId: string; assignmentId: string;
  enrollmentObjectId: string; studentObjectId: string; studentPermanentId: string; enrollmentPermanentId: string;
  version: number;                 // 1..n per requirement assignment
  uploadedBy: string;              // guardian id
  at: string; idempotencyKey: string;
  displayName: string;             // SAFE name (never used as a path)
  storageKey: string;              // opaque 32-hex key into the private store
  sha256: string; sizeBytes: number;
  detectedType: DocType;           // from the file's CONTENT, not its name or declared MIME
  declaredMime: string;
}

export type ScanStatus = 'pending' | 'clean' | 'infected' | 'failed' | 'not_configured';
export type DocEventType = 'uploaded' | 'scan_recorded' | 'superseded' | 'approved' | 'correction_requested' | 'security_rejected' | 'url_issued' | 'viewed';
export interface DocumentEvent {
  id: string; schoolId: string; assignmentId: string; versionId: string | null; at: string;
  type: DocEventType; actorKind: ActorKind; actorId: string | null; detail: Record<string, string>;
}
export type ReviewStatus = 'pending' | 'approved' | 'correction_requested' | 'security_rejected';
export interface VersionStatus { scan: ScanStatus; scanEngine: string | null; review: ReviewStatus; superseded: boolean }

/** Current status of a version, derived ONLY from its append-only events (so history is never overwritten). */
export function foldVersion(versionId: string, events: readonly DocumentEvent[]): VersionStatus {
  let scan: ScanStatus = 'pending', scanEngine: string | null = null, review: ReviewStatus = 'pending', superseded = false;
  for (const e of events) {
    if (e.versionId !== versionId) continue;
    if (e.type === 'scan_recorded') { scan = (e.detail.status as ScanStatus) ?? 'failed'; scanEngine = e.detail.engine ?? null; }
    else if (e.type === 'approved') review = 'approved';
    else if (e.type === 'correction_requested') review = 'correction_requested';
    else if (e.type === 'security_rejected') review = 'security_rejected';
    else if (e.type === 'superseded') superseded = true;
  }
  return { scan, scanEngine, review, superseded };
}

/** Policy for whether a version may be handed out / approved. Infected, failed and still-pending scans NEVER release. */
export type UnscannedPolicy = 'hold' | 'allow_staff_review';
export function isReleasable(s: VersionStatus, unscanned: UnscannedPolicy): boolean {
  if (s.review === 'security_rejected') return false;
  if (s.scan === 'clean') return true;
  return s.scan === 'not_configured' && unscanned === 'allow_staff_review';   // explicit opt-in, labelled "not malware-scanned" everywhere it is shown
}
