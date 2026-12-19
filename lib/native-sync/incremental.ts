// Pure planning logic for syncing native Votel custom objects (read-only source). No I/O, no deletes, no authorization.
// Assumptions are NOT verified live: updated_at may not change on association change, stage move or deactivation,
// which is why full reconciliation (below) is mandatory and incremental sync is only an optimisation.

export interface SyncState { watermark: string | null; lastFullReconcileAt: string | null; lastSuccessAt: string | null }
export interface Window { since: string | null; until: string }   // since=null => initial full enumeration

/** since = watermark - overlap. The watermark is the START time of the last fully-paginated successful run
 *  (captured before the first request), so writes landing during a run are re-read next time; overlap absorbs clock skew. */
export function nextWindow(s: SyncState, nowIso: string, overlapSec = 600): Window {
  if (!s.watermark) return { since: null, until: nowIso };
  const t = Date.parse(s.watermark); if (Number.isNaN(t)) return { since: null, until: nowIso };
  return { since: new Date(t - overlapSec * 1000).toISOString(), until: nowIso };
}
/** Advance only when the run completed every page. A failed/partial run leaves the watermark untouched. */
export function advanceWatermark(s: SyncState, runStartIso: string, completed: boolean): SyncState {
  return completed ? { ...s, watermark: runStartIso, lastSuccessAt: runStartIso } : s;
}

export interface NativeRecord { id: string; updatedAt?: string | null; [k: string]: unknown }
export interface PageCheck { records: NativeRecord[]; duplicateIds: string[]; cursorLoop: boolean }
/** Collapse pages into unique records (keep the newest updatedAt), reporting duplicates and repeated cursors. */
export function collectPages(pages: Array<{ cursor?: string | null; records: NativeRecord[] }>): PageCheck {
  const byId = new Map<string, NativeRecord>(); const dups: string[] = []; const seen = new Set<string>(); let loop = false;
  for (const p of pages) {
    if (p.cursor) { if (seen.has(p.cursor)) loop = true; seen.add(p.cursor); }
    for (const r of p.records) {
      const prev = byId.get(r.id);
      if (prev) { dups.push(r.id); if ((r.updatedAt ?? '') > (prev.updatedAt ?? '')) byId.set(r.id, r); } else byId.set(r.id, r);
    }
  }
  return { records: [...byId.values()], duplicateIds: dups, cursorLoop: loop };
}

export interface UpsertKey { tenantId: string; objectId: string }
export const upsertKey = (tenantId: string, r: NativeRecord): UpsertKey => ({ tenantId, objectId: r.id });
/** Idempotent: applying the same record twice, or an older copy after a newer one, is a no-op. */
export function shouldApply(local: { updatedAt?: string | null } | undefined, remote: NativeRecord): boolean {
  if (!local) return true;
  if (!remote.updatedAt || !local.updatedAt) return true;      // unknown ordering: apply (content-idempotent upsert)
  return remote.updatedAt >= local.updatedAt;
}

/** Missing detection from a COMPLETE full enumeration only. Never deletes: yields records to flag `missing`
 *  after `threshold` consecutive complete runs lacking them; a reappearing record clears its counter. */
export function planMissing(localActive: string[], remoteSeen: Set<string>, misses: Record<string, number>, complete: boolean, threshold = 2) {
  if (!complete) return { flagMissing: [] as string[], misses, cleared: [] as string[] };   // a partial run proves nothing
  const next: Record<string, number> = {}; const flag: string[] = [];
  for (const id of localActive) if (!remoteSeen.has(id)) { next[id] = (misses[id] ?? 0) + 1; if (next[id] >= threshold) flag.push(id); }
  const cleared = Object.keys(misses).filter((id) => remoteSeen.has(id));
  return { flagMissing: flag, misses: next, cleared };
}

/** Guardian association drift. Output is a REVIEW signal only: CRM associations never grant or revoke access;
 *  access remains in guardian_student_access (explicit, default-deny). */
export function diffGuardianAssociations(localLinked: Set<string>, remoteLinked: Set<string>) {
  return { newInCrm: [...remoteLinked].filter((x) => !localLinked.has(x)), goneFromCrm: [...localLinked].filter((x) => !remoteLinked.has(x)), grantsAccess: false as const };
}

export function syncHealth(s: SyncState, nowIso: string, o = { maxIncrementalAgeMin: 30, maxFullAgeHours: 36 }) {
  const age = (iso: string | null) => (iso ? (Date.parse(nowIso) - Date.parse(iso)) / 60000 : Infinity);
  if (!s.lastSuccessAt) return 'never_synced' as const;
  if (age(s.lastSuccessAt) > o.maxIncrementalAgeMin) return 'stale_incremental' as const;
  if (age(s.lastFullReconcileAt) > o.maxFullAgeHours * 60) return 'reconcile_overdue' as const;
  return 'ok' as const;
}
