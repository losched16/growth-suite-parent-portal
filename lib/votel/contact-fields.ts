// Contact-field registry + per-type validation for Votel writeback.
//
// The browser NEVER names a contact field. A field may be written only when ALL hold:
//   1. it is mapped by a node of the approved, imported form (server-derived `mappings`)
//   2. the school approved that mapping for writeback (`writableContactFields`)
//   3. it is within the request's student-slot scope (`fieldInScope`)
//   4. the family primary's contact is the target (authz)
//   5. Votel's OWN field_specs (GET /leads/{id}/view) list the key, it is not `readonly`,
//      and its type is in the WRITABLE-TYPE allowlist below
//   6. the value passes that type's validation (options, calendar date, phone shape, ...)
// Layers 5+6 are re-checked at the wire boundary (client.writeLeadFields) so a bug upstream
// cannot send an unvalidated key/value.
//
// LIVE-VERIFIED vs not (see docs/votel/FIELD-SUPPORT-MATRIX.md):
//   textarea, text, phone, date, dropdown, number — verified live 2026-12-03/04 (update + independent readback + restore; docs/votel/LIVE-FIELD-TEST-RESULTS.md)
//   every other type — mocked/spec-validated only until the approved live test plan is run.
//   They are therefore OFF by default and enabled per environment via VOTEL_WRITE_TYPES.

export interface FieldSpec {
  type: string;
  label?: string;
  required?: boolean;
  readonly?: boolean;
  options?: Array<string | { value: string; label?: string }>;
  allow_future_dates?: boolean;
}
export type FieldSpecs = Record<string, FieldSpec>;

/** Types whose write has been proven against the real API. */
export const LIVE_VERIFIED_WRITE_TYPES: readonly string[] = ['textarea', 'text', 'phone', 'date', 'dropdown', 'number'];
/** Types the validator knows how to check. Anything else is never writable. */
export const KNOWN_TYPES: readonly string[] = ['text', 'textarea', 'dropdown', 'checkbox', 'multiselect', 'date', 'phone', 'number'];
/** Standard contact fields are identity: prefill-only. Email change is a separate, verified process (docs/votel/EMAIL-CHANGE-DESIGN.md). */
export const NEVER_WRITABLE_KEYS: readonly string[] = ['email', 'first_name', 'last_name', 'phone', 'id', 'tags'];

export interface WritePolicy {
  /** Which spec types may be written in this environment. Default = live-verified only. */
  writableTypes: ReadonlySet<string>;
}
export function writePolicyFromEnv(env: Record<string, string | undefined> = process.env): WritePolicy {
  const extra = (env.VOTEL_WRITE_TYPES ?? '').split(',').map((s) => s.trim()).filter((s) => KNOWN_TYPES.includes(s));
  return { writableTypes: new Set([...LIVE_VERIFIED_WRITE_TYPES, ...extra]) };
}

/** Wire value used to clear a field. LIVE: both '' and null are accepted (200); '' reads back '' and restores cleanly. */
export const CLEAR_WIRE_VALUE = '';

export type FieldCheck = { ok: true; value: string } | { ok: false; code: string };

function optionValues(spec: FieldSpec): string[] {
  return (spec.options ?? []).map((o) => (typeof o === 'string' ? o : o.value));
}
const PHONE_RE = /^[+()\-.\s\d]{7,25}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
function realDate(s: string): Date | null {
  if (!DATE_RE.test(s)) return null;
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d ? dt : null;
}

/**
 * Validate one value for one spec. `value === ''` is a CLEAR (callers decide whether a clear is
 * permitted; a required field can never be cleared). Pure.
 */
export function validateForSpec(key: string, spec: FieldSpec | undefined, raw: string, policy: WritePolicy, now: Date = new Date()): FieldCheck {
  if (NEVER_WRITABLE_KEYS.includes(key)) return { ok: false, code: 'identity_field' };
  if (!spec) return { ok: false, code: 'field_not_in_votel_specs' };
  if (spec.readonly) return { ok: false, code: 'field_readonly' };
  if (!KNOWN_TYPES.includes(spec.type)) return { ok: false, code: `type_unsupported:${spec.type}` };
  if (!policy.writableTypes.has(spec.type)) return { ok: false, code: `type_not_enabled:${spec.type}` };
  const v = raw.trim();
  // Clearing was live-verified with '' only for string types; date/dropdown/number were cleared with null (not expressible here), so they cannot be cleared from the portal yet.
  if (v === '' && !['text', 'textarea', 'phone'].includes(spec.type)) return { ok: false, code: `clear_not_verified:${spec.type}` };
  if (v === '') return spec.required ? { ok: false, code: 'required_cannot_clear' } : { ok: true, value: CLEAR_WIRE_VALUE };
  switch (spec.type) {
    case 'text': return v.length <= 500 ? { ok: true, value: v } : { ok: false, code: 'too_long' };
    case 'textarea': return v.length <= 4000 ? { ok: true, value: v } : { ok: false, code: 'too_long' };
    case 'number': return /^-?\d{1,15}(\.\d{1,6})?$/.test(v) ? { ok: true, value: v } : { ok: false, code: 'not_a_number' };
    case 'phone': return PHONE_RE.test(v) ? { ok: true, value: v } : { ok: false, code: 'invalid_phone' };
    case 'date': {
      const d = realDate(v);
      if (!d) return { ok: false, code: 'invalid_date' };
      if (spec.allow_future_dates === false && d.getTime() > now.getTime()) return { ok: false, code: 'future_date_not_allowed' };
      return { ok: true, value: v };
    }
    case 'dropdown': return optionValues(spec).includes(v) ? { ok: true, value: v } : { ok: false, code: 'not_an_allowed_option' };
    case 'multiselect': {
      const vals = [...new Set(v.split(',').map((x) => x.trim()).filter(Boolean))];
      const allowed = optionValues(spec);
      return vals.length && vals.every((x) => allowed.includes(x)) ? { ok: true, value: vals.join(',') } : { ok: false, code: 'not_an_allowed_option' };
    }
    case 'checkbox': {
      if (['true', 'on', '1'].includes(v)) return { ok: true, value: 'true' };
      if (['false', '0'].includes(v)) return { ok: true, value: 'false' };
      return { ok: false, code: 'invalid_checkbox' };
    }
    default: return { ok: false, code: 'type_unsupported' };
  }
}

/** Validate a whole patch against Votel's specs. Returns per-key error codes (empty = ok). */
export function validatePatch(specs: FieldSpecs, fields: Record<string, string>, policy: WritePolicy, now?: Date): Record<string, string> {
  const errs: Record<string, string> = {};
  for (const [k, v] of Object.entries(fields)) {
    const r = validateForSpec(k, specs[k], v, policy, now);
    if (!r.ok) errs[k] = r.code;
  }
  return errs;
}

/** Tolerant read of GET /leads/{id}/view. Custom fields appear flat and under data.custom_fields. */
export function parseLeadView(json: unknown): { customFields: Record<string, string | null>; specs: FieldSpecs; updatedAt: string | null } {
  const j = (json ?? {}) as { data?: Record<string, unknown>; field_specs?: FieldSpecs };
  const data = j.data ?? {};
  const nested = (data.custom_fields && typeof data.custom_fields === 'object' ? data.custom_fields : {}) as Record<string, unknown>;
  const out: Record<string, string | null> = {};
  const put = (k: string, v: unknown) => { out[k] = v === null || v === undefined ? null : Array.isArray(v) ? v.join(',') : typeof v === 'boolean' ? String(v) : String(v); };
  for (const [k, v] of Object.entries(data)) if (k.startsWith('custom_') && k !== 'custom_fields') put(k, v);
  for (const [k, v] of Object.entries(nested)) put(k, v);
  return { customFields: out, specs: j.field_specs && typeof j.field_specs === 'object' ? j.field_specs : {}, updatedAt: typeof data.updated_at === 'string' ? data.updated_at : null };
}
