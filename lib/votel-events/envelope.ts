// Event envelope. Votel's webhook step sends flat key/value pairs (NOT arbitrary JSON), so the contract is flat:
//
//   event_id     unique per event (idempotency key)                    required
//   object_type  student | application | enrollment | guardian_link    required
//   object_id    the object's record id in Votel                        required
//   op           upsert | deactivate                                    required
//   version      monotonic per object: integer sequence OR ISO time     required
//   <anything else>              the object's fields, flat key/values   optional (bounded)
//
// The SCHOOL is never read from the payload: it comes from the endpoint path and the secret that signed the body.
// `version_kind` is pinned per object (an object that started as a sequence can't switch to timestamps), because
// comparing the two kinds would silently misorder events.

export const OBJECT_TYPES = ['student', 'application', 'enrollment', 'guardian_link'] as const;
export type ObjectType = (typeof OBJECT_TYPES)[number];
export type EventOp = 'upsert' | 'deactivate';
export type VersionKind = 'seq' | 'ts';

export interface NormalizedEvent {
  schoolId: string;
  eventId: string;
  objectType: ObjectType;
  objectId: string;
  op: EventOp;
  versionKind: VersionKind;
  versionNum: number;
  versionText: string;
  data: Record<string, string>;
}

export type EnvelopeError =
  | 'bad_body' | 'too_many_fields' | 'missing_field' | 'bad_event_id' | 'bad_object_type' | 'bad_object_id' | 'bad_op'
  | 'bad_version' | 'bad_data_key' | 'value_too_long' | 'payload_too_large';

const RESERVED = new Set(['event_id', 'object_type', 'object_id', 'op', 'version', 'school_id', 'tenant_id', 'location_id']);
const ID_RE = /^[A-Za-z0-9._:\-]{1,128}$/;
const KEY_RE = /^[a-z][a-z0-9_]{0,63}$/;
export const MAX_BODY_BYTES = 32 * 1024;
export const MAX_FIELDS = 60;
export const MAX_VALUE_LEN = 2000;

export function parseBody(raw: string, contentType: string | null): Record<string, string> | null {
  if (Buffer.byteLength(raw, 'utf8') > MAX_BODY_BYTES) return null;
  try {
    if ((contentType ?? '').includes('application/x-www-form-urlencoded')) {
      const o: Record<string, string> = {};
      for (const [k, v] of new URLSearchParams(raw)) { if (k in o) return null; o[k] = v; }   // duplicate keys are ambiguous: reject
      return o;
    }
    const j = JSON.parse(raw) as unknown;
    if (!j || typeof j !== 'object' || Array.isArray(j)) return null;
    const o: Record<string, string> = {};
    for (const [k, v] of Object.entries(j as Record<string, unknown>)) {
      if (typeof v === 'string') o[k] = v;
      else if (typeof v === 'number' || typeof v === 'boolean') o[k] = String(v);
      else if (v === null) o[k] = '';
      else return null;                                   // nested values are not part of the contract
    }
    return o;
  } catch { return null; }
}

export function parseVersion(v: string): { kind: VersionKind; num: number; text: string } | null {
  const t = v.trim();
  if (/^\d{1,15}$/.test(t)) { const n = Number(t); return Number.isSafeInteger(n) ? { kind: 'seq', num: n, text: t } : null; }
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/.test(t)) {
    const ms = Date.parse(t);
    return Number.isFinite(ms) ? { kind: 'ts', num: ms, text: t } : null;
  }
  return null;
}

export function normalizeEvent(schoolId: string, f: Record<string, string>): { ok: true; event: NormalizedEvent } | { ok: false; error: EnvelopeError; field?: string } {
  const keys = Object.keys(f);
  if (keys.length > MAX_FIELDS) return { ok: false, error: 'too_many_fields' };
  for (const k of ['event_id', 'object_type', 'object_id', 'op', 'version']) if (!f[k]) return { ok: false, error: 'missing_field', field: k };
  if (!ID_RE.test(f.event_id)) return { ok: false, error: 'bad_event_id' };
  if (!(OBJECT_TYPES as readonly string[]).includes(f.object_type)) return { ok: false, error: 'bad_object_type' };
  if (!ID_RE.test(f.object_id)) return { ok: false, error: 'bad_object_id' };
  if (f.op !== 'upsert' && f.op !== 'deactivate') return { ok: false, error: 'bad_op' };
  const ver = parseVersion(f.version);
  if (!ver) return { ok: false, error: 'bad_version' };
  const data: Record<string, string> = {};
  for (const [k, v] of Object.entries(f)) {
    if (RESERVED.has(k)) continue;                         // a payload-supplied school/tenant is IGNORED, never trusted
    if (!KEY_RE.test(k)) return { ok: false, error: 'bad_data_key', field: k };
    if (v.length > MAX_VALUE_LEN) return { ok: false, error: 'value_too_long', field: k };
    data[k] = v;
  }
  return { ok: true, event: { schoolId, eventId: f.event_id, objectType: f.object_type as ObjectType, objectId: f.object_id, op: f.op as EventOp, versionKind: ver.kind, versionNum: ver.num, versionText: ver.text, data } };
}
