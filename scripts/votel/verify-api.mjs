#!/usr/bin/env node
/**
 * Votel API verification (Phase 1) — READ ONLY.
 *
 * Guarantees enforced in code (not just convention):
 *   - Only GET requests, plus ONE read-only POST (submission reporting query)
 *     that is pinned to the sandbox form id. Everything else throws.
 *   - Only the allowlisted path patterns below can be requested.
 *   - Contact ids are restricted to the two fictional sandbox contacts.
 *   - The list-contacts endpoint (GET /leads) is never called, so no
 *     unrelated contact data is retrieved.
 *   - The API key is read from VOTEL_API_KEY (server-side env) and sent only
 *     in the X-API-Key header. It is never logged. In the Claude sandbox the
 *     egress proxy injects credentials for app.votel.ai, so the variable may
 *     be unset there.
 *   - Everything written to disk is redacted (PII values replaced; keys,
 *     types and structure kept).
 *
 * Usage:  node scripts/votel/verify-api.mjs [outDir]
 * Output: <outDir>/NN_name.json (redacted body) + manifest.json (status codes)
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const BASE = process.env.VOTEL_API_BASE || 'https://app.votel.ai/api';
const KEY = process.env.VOTEL_API_KEY || '';

export const FIXTURE = {
  formId: '3b45cea2-5cf7-4335-975e-266440f8995f',
  sarahId: '8369e2c4-4f66-41c4-8f0f-98684d69815f',
  michaelId: '60877106-693a-4e8e-873f-0f67d3a6db62',
};
const CONTACT_IDS = new Set([FIXTURE.sarahId, FIXTURE.michaelId]);

const UUID = '[0-9a-f-]{36}';
const ALLOWED_GET = [
  /^\/forms(\?limit=\d{1,3})?$/,
  new RegExp(`^/forms/${FIXTURE.formId}$`),
  new RegExp(`^/forms/${FIXTURE.formId}/field-configurations$`),
  new RegExp(`^/forms/${FIXTURE.formId}/responses\\?limit=\\d{1,2}$`),
  new RegExp(`^/leads/(${UUID})$`),
  new RegExp(`^/leads/(${UUID})/view$`),
  new RegExp(`^/forms/submissions/by-lead/(${UUID})$`),
  /^\/lead-fields\/configurations$/,
  /^\/form-submission-reporting\/columns$/,
];
const ALLOWED_READONLY_POST = [/^\/form-submission-reporting\/query$/];

/** Throws unless the request is on the allowlist. Exported for tests. */
export function assertAllowed(method, path, body) {
  if (method === 'GET') {
    const hit = ALLOWED_GET.some((re) => re.test(path));
    if (!hit) throw new Error(`blocked GET ${path}`);
    const m = path.match(/^\/(?:leads|forms\/submissions\/by-lead)\/([0-9a-f-]{36})/);
    if (m && !CONTACT_IDS.has(m[1])) throw new Error(`blocked: contact ${m[1]} is not a sandbox fixture`);
    return;
  }
  if (method === 'POST' && ALLOWED_READONLY_POST.some((re) => re.test(path))) {
    // NOTE: a top-level `form_id` is silently IGNORED by this endpoint (verified 2026-12-03).
    // Scoping only works through filters[{field:'form_id',...}], so that is what we require.
    const pinned = Array.isArray(body?.filters) && body.filters.some((f) => f.field === 'form_id' && f.operator === 'equals' && f.value === FIXTURE.formId);
    if (!pinned) throw new Error('blocked: reporting query must be pinned to the fixture form via filters');
    return;
  }
  throw new Error(`blocked ${method} ${path} (writes are not permitted in Phase 1)`);
}

// ---- redaction -------------------------------------------------------------
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const PHONE = /\+?\d[\d\s().-]{8,}\d/g;
const PII_KEYS = /(^|_)(email|phone|name|notes|address|ip_address|user_agent|url|owner_id|created_by|external_id)$/i;
const ISO_TS = /^\d{4}-\d{2}-\d{2}T[\d:.+Z-]+$/;

/**
 * mode 'pii'    : lead / submission bodies — scrub values of PII-looking keys and every custom_* value.
 * mode 'schema' : form / field-catalog bodies — only scrub emails, phones and foreign uuids.
 */
export function redact(v, key = '', mode = 'pii') {
  if (v === null || v === undefined) return v;
  if (Array.isArray(v)) return v.map((x) => redact(x, key, mode));
  if (typeof v === 'object') {
    if ((key === 'response_data' || key === 'responses') && !Array.isArray(v)) {
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, `<redacted:${String(x).length}ch>`]));
    }
    const out = {};
    for (const [k, x] of Object.entries(v)) out[k] = redact(x, k, mode);
    return out;
  }
  if (typeof v === 'string') {
    if (v === '') return v;
    // Submission payloads arrive as JSON *strings*: parse and scrub every leaf value.
    if (key === 'response_data' || key === 'responses') {
      try {
        const o = JSON.parse(v);
        return JSON.stringify(Object.fromEntries(Object.entries(o).map(([k, x]) => [k, `<redacted:${String(x).length}ch>`])));
      } catch { /* fall through */ }
    }
    // Sandbox ids are fixtures supplied by the user; keep them for traceability.
    if (v === FIXTURE.formId || CONTACT_IDS.has(v)) return v;
    if (ISO_TS.test(v)) return v;
    if (/^[0-9a-f-]{36}$/.test(v)) return '<uuid>';
    if (mode === 'pii' && (/^custom_/.test(key) || PII_KEYS.test(key))) return `<redacted:${v.length}ch>`;
    return v.replace(EMAIL, '<email>').replace(PHONE, '<phone>');
  }
  return v;
}

/** Compact huge schema responses: keep structure + first items, drop the rest. */
export function summarize(v, keep = 3, nested = false) {
  if (Array.isArray(v)) {
    const items = v.slice(0, keep).map((x) => summarize(x, keep, true));
    return v.length > keep ? { _total: v.length, _sample: items } : items;
  }
  if (v && typeof v === 'object') {
    const entries = Object.entries(v);
    // Catalog keyed by field name (dozens of keys): keep a few built-ins plus the portal-relevant custom_* fields.
    if (!nested && entries.length > 25) {
      const wanted = /^custom_(student|emergency|grade|classroom|school|consent_1$)/;
      const kept = entries.filter(([k], i) => i < keep || wanted.test(k));
      return { _total_keys: entries.length, _kept: Object.fromEntries(kept.map(([k, x]) => [k, summarize(x, keep, true)])) };
    }
    const out = {};
    for (const [k, x] of entries) out[k] = summarize(x, keep, true);
    return out;
  }
  return v;
}

// ---- http ------------------------------------------------------------------
async function call(method, path, body) {
  assertAllowed(method, path, body);
  const headers = { Accept: 'application/json' };
  if (KEY) headers['X-API-Key'] = KEY;
  if (body) headers['Content-Type'] = 'application/json';
  const res = await fetch(BASE + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* non-JSON */ }
  return { status: res.status, json, raw: json ? undefined : text.slice(0, 200) };
}

// [name, method, path, body|undefined, {mode, summarize}]
const SCHEMA = { mode: 'schema' };
const PLAN = [
  ['forms_list', 'GET', '/forms?limit=100', undefined, { mode: 'schema', summarize: true }],
  ['form_get', 'GET', `/forms/${FIXTURE.formId}`, undefined, SCHEMA],
  ['form_field_configurations', 'GET', `/forms/${FIXTURE.formId}/field-configurations`, undefined, SCHEMA],
  ['form_responses', 'GET', `/forms/${FIXTURE.formId}/responses?limit=5`],
  ['lead_sarah', 'GET', `/leads/${FIXTURE.sarahId}`],
  ['lead_michael', 'GET', `/leads/${FIXTURE.michaelId}`],
  ['lead_sarah_view', 'GET', `/leads/${FIXTURE.sarahId}/view`, undefined, { mode: 'pii', keysOnly: true, summarize: true }],
  ['submissions_by_lead_sarah', 'GET', `/forms/submissions/by-lead/${FIXTURE.sarahId}`],
  ['lead_fields_configurations', 'GET', '/lead-fields/configurations', undefined, { mode: 'schema', summarize: true }],
  ['submission_reporting_columns', 'GET', '/form-submission-reporting/columns', undefined, SCHEMA],
  ['submission_reporting_query', 'POST', '/form-submission-reporting/query',
    { start_date: '2025-01-01', end_date: '2027-01-01', limit: 5, filters: [{ field: 'form_id', operator: 'equals', value: FIXTURE.formId }], columns: ['lead_email', 'submitted_at', 'response_data', 'form_id', 'form_version', 'is_final'] }],
];

function shape(r, opt) {
  let b = r.json ?? r.raw;
  if (opt.keysOnly && b && typeof b === 'object') {
    // Lead view: keep ui_config + the list of data keys, drop the (huge) values.
    b = { ...b, data: { _keys: Object.keys(b.data || {}), _custom_keys: Object.keys(b.data || {}).filter((k) => k.startsWith('custom_')).length } };
  }
  b = redact(b, '', opt.mode || 'pii');
  return opt.summarize ? summarize(b) : b;
}

async function main() {
  const outDir = process.argv[2] || 'scripts/votel/fixtures/redacted';
  mkdirSync(outDir, { recursive: true });
  const manifest = [];
  let i = 0;
  for (const [name, method, path, body, opt = {}] of PLAN) {
    i++;
    let r;
    try { r = await call(method, path, body); } catch (e) { r = { status: 0, raw: String(e.message) }; }
    const file = `${String(i).padStart(2, '0')}_${name}.json`;
    writeFileSync(join(outDir, file), JSON.stringify({ request: `${method} ${path}`, status: r.status, body: shape(r, opt) }, null, 2));
    manifest.push({ file, method, path, status: r.status });
    console.log(`${r.status}\t${method} ${path}`);
  }
  writeFileSync(join(outDir, 'manifest.json'), JSON.stringify({ base: BASE, keyHeaderSent: Boolean(KEY), results: manifest }, null, 2));
}

if (import.meta.url === `file://${process.argv[1]}`) main().catch((e) => { console.error(e.message); process.exit(1); });
