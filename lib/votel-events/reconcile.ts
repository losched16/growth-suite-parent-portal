// Reconciler SKELETON (pure). Detects records the portal NEVER received, which a lookup of already-known ids cannot do.
//
// Mechanism: a periodic Votel workflow pushes a full SNAPSHOT of one object type for one school in batches, then a
// manifest {run_id, object_type, expected_count, checksum}. The reconciler only trusts a snapshot that is COMPLETE
// (received count and checksum match the manifest); an incomplete snapshot is reported and nothing is inferred from it.
// Comparing a complete snapshot with the read model yields:
//   missing_locally     in Votel, absent here          -> we lost/never got the event: fetch/apply from the snapshot
//   stale_locally       here has an OLDER version      -> apply the snapshot's newer version
//   unexpected_locally  here (active), absent in Votel -> mark `missing` (NEVER hard-delete; a human confirms)
// Applying the plan is a later milestone; M1 produces and tests the plan.
import { createHash } from 'node:crypto';

export interface SnapshotItem { objectId: string; versionNum: number; versionKind: 'seq' | 'ts' }
export interface SnapshotManifest { runId: string; objectType: string; expectedCount: number; checksum: string }
export interface LocalItem { objectId: string; versionNum: number; versionKind: 'seq' | 'ts'; status: 'active' | 'deactivated' | 'missing' }

export function snapshotChecksum(items: readonly SnapshotItem[]): string {
  const lines = items.map((i) => `${i.objectId}|${i.versionKind}|${i.versionNum}`).sort();
  return createHash('sha256').update(lines.join('\n')).digest('hex');
}

export type SnapshotCheck = { complete: true } | { complete: false; reason: 'count_mismatch' | 'checksum_mismatch' | 'duplicate_ids' };
export function checkSnapshot(items: readonly SnapshotItem[], m: SnapshotManifest): SnapshotCheck {
  if (new Set(items.map((i) => i.objectId)).size !== items.length) return { complete: false, reason: 'duplicate_ids' };
  if (items.length !== m.expectedCount) return { complete: false, reason: 'count_mismatch' };
  if (snapshotChecksum(items) !== m.checksum) return { complete: false, reason: 'checksum_mismatch' };
  return { complete: true };
}

export interface ReconcilePlan {
  complete: boolean; reason?: string;
  missingLocally: string[]; staleLocally: string[]; unexpectedLocally: string[];
}
export function planReconcile(snapshot: readonly SnapshotItem[], manifest: SnapshotManifest, local: readonly LocalItem[]): ReconcilePlan {
  const chk = checkSnapshot(snapshot, manifest);
  if (!chk.complete) return { complete: false, reason: chk.reason, missingLocally: [], staleLocally: [], unexpectedLocally: [] };
  const L = new Map(local.map((l) => [l.objectId, l]));
  const S = new Map(snapshot.map((s) => [s.objectId, s]));
  const missingLocally: string[] = [], staleLocally: string[] = [], unexpectedLocally: string[] = [];
  for (const s of snapshot) {
    const l = L.get(s.objectId);
    if (!l || l.status === 'missing') { missingLocally.push(s.objectId); continue; }
    if (l.versionKind !== s.versionKind) { staleLocally.push(s.objectId); continue; }   // kind drift: re-apply from snapshot, flagged
    if (l.versionNum < s.versionNum) staleLocally.push(s.objectId);
  }
  for (const l of local) if (l.status === 'active' && !S.has(l.objectId)) unexpectedLocally.push(l.objectId);
  const by = (a: string, b: string) => a.localeCompare(b);
  return { complete: true, missingLocally: missingLocally.sort(by), staleLocally: staleLocally.sort(by), unexpectedLocally: unexpectedLocally.sort(by) };
}
