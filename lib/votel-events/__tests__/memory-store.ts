import type { NormalizedEvent } from '../envelope.ts';
import type { EndpointConfig, EventStore, HealthCounts, RecordOutcome } from '../store.ts';

interface State { versionKind: 'seq' | 'ts'; versionNum: number; status: 'active' | 'deactivated' | 'missing'; data: Record<string, string>; lastEventId: string }
/** In-memory EventStore with the same semantics the Postgres store must provide. */
export class MemoryStore implements EventStore {
  endpoints = new Map<string, EndpointConfig>();
  inbox = new Map<string, { status: 'applied' | 'stale' | 'rejected'; at: Date }>();   // key school|eventId
  state = new Map<string, State>();                                                    // key school|type|id
  rejects: Array<{ schoolId: string; eventId?: string; reason: string }> = [];
  failNext = false;
  now = new Date('2026-12-20T12:00:00Z');

  async getEndpoint(schoolId: string) { return this.endpoints.get(schoolId) ?? null; }
  async record(e: NormalizedEvent): Promise<RecordOutcome> {
    if (this.failNext) { this.failNext = false; throw new Error('db down'); }
    const ik = `${e.schoolId}|${e.eventId}`;
    if (this.inbox.has(ik)) return { outcome: 'duplicate' };
    const sk = `${e.schoolId}|${e.objectType}|${e.objectId}`;
    const cur = this.state.get(sk);
    if (cur && cur.versionKind !== e.versionKind) { this.inbox.set(ik, { status: 'rejected', at: this.now }); return { outcome: 'version_kind_mismatch' }; }   // kept for audit, like the Postgres store
    if (cur && cur.versionNum >= e.versionNum) { this.inbox.set(ik, { status: 'stale', at: this.now }); return { outcome: 'stale' }; }
    this.state.set(sk, { versionKind: e.versionKind, versionNum: e.versionNum, status: e.op === 'deactivate' ? 'deactivated' : 'active', data: e.op === 'deactivate' ? (cur?.data ?? {}) : e.data, lastEventId: e.eventId });
    this.inbox.set(ik, { status: 'applied', at: this.now });
    return { outcome: 'applied' };
  }
  async reject(schoolId: string, raw: { eventId?: string; reason: string }) { this.rejects.push({ schoolId, ...raw }); }
  async health(schoolId: string): Promise<HealthCounts> {
    const mine = [...this.inbox.entries()].filter(([k]) => k.startsWith(`${schoolId}|`)).map(([, v]) => v);
    const last = (s?: string) => mine.filter((m) => !s || m.status === s).map((m) => m.at).sort((a, b) => b.getTime() - a.getTime())[0] ?? null;
    return { received: mine.length, applied: mine.filter((m) => m.status === 'applied').length, stale: mine.filter((m) => m.status === 'stale').length,
      rejected: this.rejects.filter((r) => r.schoolId === schoolId).length + mine.filter((m) => m.status === 'rejected').length, lastReceivedAt: last(), lastAppliedAt: last('applied'), oldestUnappliedAt: null };
  }
}
