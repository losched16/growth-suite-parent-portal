// Postgres binding for EventStore. `record` is ONE transaction: inbox insert + ordered state upsert.
// The implementation takes its database access as a parameter so it can be exercised against a disposable database
// (see __tests__/pg-store.integration.test.ts); pg-store.ts binds it to the app's pool. SQL and behaviour are unchanged.
import type { NormalizedEvent } from './envelope.ts';
import type { EndpointConfig, EventStore, HealthCounts, RecordOutcome } from './store.ts';

export interface QueryResultLike<T> { rows: T[]; rowCount: number | null }
export type QueryFn = <T = any>(text: string, params?: unknown[]) => Promise<QueryResultLike<T>>;
export interface DbLike { query: QueryFn; withTransaction<T>(fn: (q: QueryFn) => Promise<T>): Promise<T> }

interface Ep { school_id: string; status: 'active' | 'disabled'; secret_ref: string; previous_secret_ref: string | null }

export function createPgEventStore({ query, withTransaction }: DbLike): EventStore {
  return {
    async getEndpoint(schoolId): Promise<EndpointConfig | null> {
      // schoolId comes from the URL: reject anything that is not a uuid before it reaches SQL typing.
      if (!/^[0-9a-f-]{36}$/i.test(schoolId)) return null;
      const r = await query<Ep>('select school_id, status, secret_ref, previous_secret_ref from votel_event_endpoint where school_id = $1', [schoolId]);
      const row = r.rows[0];
      if (!row) return null;
      return { schoolId: row.school_id, status: row.status, secretRefs: [row.secret_ref, row.previous_secret_ref].filter((x): x is string => !!x) };
    },

    async record(e: NormalizedEvent): Promise<RecordOutcome> {
      return withTransaction(async (q) => {
        const ins = await q(
          `insert into votel_event_inbox (school_id, event_id, object_type, object_id, op, version_text, status)
           values ($1,$2,$3,$4,$5,$6,'received') on conflict (school_id, event_id) do nothing returning 1`,
          [e.schoolId, e.eventId, e.objectType, e.objectId, e.op, e.versionText]);
        if (ins.rowCount === 0) return { outcome: 'duplicate' } as const;

        // Serialise per object, then compare versions.
        const cur = await q<{ version_kind: string; version_num: string }>(
          'select version_kind, version_num from votel_object_state where school_id=$1 and object_type=$2 and object_id=$3 for update',
          [e.schoolId, e.objectType, e.objectId]);
        const c = cur.rows[0];
        if (c && c.version_kind !== e.versionKind) {
          // roll the whole transaction back by throwing a marker; the caller records a rejection separately
          await q(`update votel_event_inbox set status='rejected', last_error='version_kind_mismatch' where school_id=$1 and event_id=$2`, [e.schoolId, e.eventId]);
          return { outcome: 'version_kind_mismatch' } as const;
        }
        if (c && Number(c.version_num) >= e.versionNum) {
          await q(`update votel_event_inbox set status='stale', processed_at=now() where school_id=$1 and event_id=$2`, [e.schoolId, e.eventId]);
          return { outcome: 'stale' } as const;
        }
        const status = e.op === 'deactivate' ? 'deactivated' : 'active';
        // The upsert is guarded on version AND kind. `select ... for update` above cannot lock a row that does not exist yet, so two
        // concurrent first events for a NEW object could otherwise both reach this statement and a stale one could overwrite a newer one.
        const up = await q(
          `insert into votel_object_state (school_id, object_type, object_id, version_kind, version_num, version_text, status, data, last_event_id, updated_at)
           values ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,now())
           on conflict (school_id, object_type, object_id) do update set
             version_num=excluded.version_num, version_text=excluded.version_text, status=excluded.status,
             data = case when excluded.status='deactivated' then votel_object_state.data else excluded.data end,
             last_event_id=excluded.last_event_id, updated_at=now()
           where votel_object_state.version_kind = excluded.version_kind and votel_object_state.version_num < excluded.version_num
           returning 1`,
          [e.schoolId, e.objectType, e.objectId, e.versionKind, e.versionNum, e.versionText, status, JSON.stringify(e.data), e.eventId]);
        if (up.rowCount === 0) {                                    // lost a race to a concurrent event: classify against the now-committed row
          const now = await q<{ version_kind: string }>('select version_kind from votel_object_state where school_id=$1 and object_type=$2 and object_id=$3', [e.schoolId, e.objectType, e.objectId]);
          if (now.rows[0] && now.rows[0].version_kind !== e.versionKind) {
            await q(`update votel_event_inbox set status='rejected', last_error='version_kind_mismatch' where school_id=$1 and event_id=$2`, [e.schoolId, e.eventId]);
            return { outcome: 'version_kind_mismatch' } as const;
          }
          await q(`update votel_event_inbox set status='stale', processed_at=now() where school_id=$1 and event_id=$2`, [e.schoolId, e.eventId]);
          return { outcome: 'stale' } as const;
        }
        await q(`update votel_event_inbox set status='applied', processed_at=now() where school_id=$1 and event_id=$2`, [e.schoolId, e.eventId]);
        return { outcome: 'applied' } as const;
      });
    },

    async reject(schoolId, raw) {
      await query(
        `insert into votel_event_inbox (school_id, event_id, status, last_error)
         values ($1, coalesce($2, 'rejected-' || gen_random_uuid()::text), 'rejected', $3)
         on conflict (school_id, event_id) do nothing`,
        [schoolId, raw.eventId ?? null, raw.reason]);
    },

    async health(schoolId): Promise<HealthCounts> {
      const r = await query<{ received: string; applied: string; stale: string; rejected: string; last_received: Date | null; last_applied: Date | null; oldest_unapplied: Date | null }>(
        `select count(*) received, count(*) filter (where status='applied') applied, count(*) filter (where status='stale') stale,
                count(*) filter (where status='rejected') rejected, max(received_at) last_received,
                max(processed_at) filter (where status='applied') last_applied,
                min(received_at) filter (where status='received') oldest_unapplied
         from votel_event_inbox where school_id=$1`, [schoolId]);
      const x = r.rows[0];
      return { received: +x.received, applied: +x.applied, stale: +x.stale, rejected: +x.rejected,
        lastReceivedAt: x.last_received, lastAppliedAt: x.last_applied, oldestUnappliedAt: x.oldest_unapplied };
    },

  };
}
