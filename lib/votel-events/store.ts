// Persistence port for the event inbox + read-model state. The Postgres binding (pg-store.ts) must make `record`
// ATOMIC: inbox insert + ordered state update commit together or not at all.
import type { NormalizedEvent } from './envelope.ts';

export type RecordOutcome =
  | { outcome: 'applied' }
  | { outcome: 'stale' }                 // an equal-or-newer version is already applied; event kept in the inbox for audit
  | { outcome: 'duplicate' }             // event_id already received: no side effects
  | { outcome: 'version_kind_mismatch' };// object is pinned to the other version kind: rejected, not applied

export interface EndpointConfig { schoolId: string; status: 'active' | 'disabled'; secretRefs: string[] }

export interface HealthCounts {
  received: number; applied: number; stale: number; rejected: number;
  lastReceivedAt: Date | null; lastAppliedAt: Date | null; oldestUnappliedAt: Date | null;
}

export interface EventStore {
  getEndpoint(schoolId: string): Promise<EndpointConfig | null>;
  record(e: NormalizedEvent): Promise<RecordOutcome>;
  /** Signed but invalid events are kept (audit / dead letter) with a reason; never applied. */
  reject(schoolId: string, raw: { eventId?: string; reason: string }): Promise<void>;
  health(schoolId: string): Promise<HealthCounts>;
}
