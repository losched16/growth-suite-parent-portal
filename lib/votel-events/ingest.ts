// Inbound Votel event handling. Pure over EventStore + a secret resolver, so every branch is unit-tested.
//
// Order of operations (each is a security boundary):
//   1. endpoint must exist and be active for THIS school (path param); unknown/disabled => 404 (no oracle)
//   2. signature over the RAW body against that school's secret(s)           => 401 (generic)
//   3. flat-envelope validation (contract in envelope.ts)                    => 400 (kept as `rejected` for audit)
//   4. idempotent, ordered record (duplicate / stale / applied)              => 200
//   5. store failure                                                         => 503 so Votel retries
// HTTP semantics: 200 = "do not retry" (applied, duplicate, stale); 4xx = fix the sender; 503 = please retry.
import { normalizeEvent, parseBody } from './envelope.ts';
import { verifySignature } from './signing.ts';
import type { EventStore } from './store.ts';

export interface IngestInput { schoolId: string; rawBody: string; contentType: string | null; signature: string | null; nowSec: number }
export interface IngestDeps { store: EventStore; resolveSecret: (ref: string) => string | undefined }
export interface IngestResult { status: 200 | 400 | 401 | 404 | 503; body: { ok: boolean; outcome?: string; error?: string } }

export async function handleVotelEvent(i: IngestInput, d: IngestDeps): Promise<IngestResult> {
  let ep;
  try { ep = await d.store.getEndpoint(i.schoolId); } catch { return { status: 503, body: { ok: false, error: 'unavailable' } }; }
  if (!ep || ep.status !== 'active' || ep.schoolId !== i.schoolId) return { status: 404, body: { ok: false, error: 'not_found' } };

  const secrets = ep.secretRefs.map((r) => d.resolveSecret(r)).filter((s): s is string => !!s);
  const sig = verifySignature(i.signature, i.rawBody, secrets, i.nowSec);
  if (!sig.ok) return { status: 401, body: { ok: false, error: 'unauthorized' } };       // reason is NOT returned

  const fields = parseBody(i.rawBody, i.contentType);
  if (!fields) {
    await safeReject(d.store, i.schoolId, undefined, 'bad_body');
    return { status: 400, body: { ok: false, error: 'bad_body' } };
  }
  const n = normalizeEvent(i.schoolId, fields);
  if (!n.ok) {
    await safeReject(d.store, i.schoolId, /^[A-Za-z0-9._:\-]{1,128}$/.test(fields.event_id ?? '') ? fields.event_id : undefined, n.error);
    return { status: 400, body: { ok: false, error: n.error } };
  }

  try {
    const r = await d.store.record(n.event);
    if (r.outcome === 'version_kind_mismatch') {
      await safeReject(d.store, i.schoolId, n.event.eventId, 'version_kind_mismatch');
      return { status: 400, body: { ok: false, error: 'version_kind_mismatch' } };
    }
    return { status: 200, body: { ok: true, outcome: r.outcome } };
  } catch { return { status: 503, body: { ok: false, error: 'unavailable' } }; }
}

async function safeReject(store: EventStore, schoolId: string, eventId: string | undefined, reason: string) {
  try { await store.reject(schoolId, { eventId, reason }); } catch { /* audit is best effort; the 4xx stands */ }
}
