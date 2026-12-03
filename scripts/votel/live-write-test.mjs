#!/usr/bin/env node
/**
 * Votel LIVE WRITE TEST — executes only with --execute + VOTEL_LIVE_WRITE_APPROVED (user-approved 2026-12-03).
 *
 * Changes exactly ONE field on exactly ONE fictional contact:
 *     Sarah Johnson (8369e2c4-…)  ·  custom_student_1_allergies
 * then proves nothing else changed, then restores the original value.
 *
 * Default = DRY RUN (reads only; prints the exact requests it WOULD send).
 * To execute, BOTH are required:
 *     --execute
 *     VOTEL_LIVE_WRITE_APPROVED=8369e2c4-4f66-41c4-8f0f-98684d69815f   (the contact id, typed on purpose)
 * Additional hard stops: contact must carry the `sandbox-test` tag; any key other
 * than the one field is refused; the client allowlist is the single sandbox contact.
 *
 * Evidence: written to VOTEL_EVIDENCE_PATH (default docs/votel/live-write-evidence.json, values redacted).
 * Original snapshot: VOTEL_SNAPSHOT_PATH (default outside the repo; chmod 600; never committed).
 * Run:  NODE_USE_ENV_PROXY=1 node --experimental-strip-types scripts/votel/live-write-test.mjs [--execute]
 * (In the Claude sandbox the egress proxy injects the key; elsewhere set VOTEL_API_KEY.)
 */
import fs from 'node:fs';
import { VotelClient } from '../../lib/votel/client.ts';

const SARAH = '8369e2c4-4f66-41c4-8f0f-98684d69815f';
const MICHAEL = '60877106-693a-4e8e-873f-0f67d3a6db62';
const ACCOUNT = '30e29ef3-ec18-4f86-a520-1658744681bb';
const FIELD = 'custom_student_1_allergies';
const BASE = (process.env.VOTEL_API_BASE || 'https://app.votel.ai/api').replace(/\/+$/, '');
const KEY = process.env.VOTEL_API_KEY || 'proxy-injected'; // placeholder is replaced by the sandbox proxy
const execute = process.argv.includes('--execute');
// --repro422: send the ORIGINAL (documented-incorrectly) body ONCE, with a NO-OP value (the current value), purely to capture the full 422 body. Never the update/restore path.
const repro422 = process.argv.includes('--repro422');
const approved = process.env.VOTEL_LIVE_WRITE_APPROVED === SARAH;
const SNAP = process.env.VOTEL_SNAPSHOT_PATH || '/tmp/votel-live-write-snapshot.json';
const EVID = process.env.VOTEL_EVIDENCE_PATH || 'docs/votel/live-write-evidence.json';

const evidence = { run_at: new Date().toISOString(), account_id: ACCOUNT, contact_id: SARAH, field: FIELD, requests: [], checks: {} };

/** Independent verification read: bypasses VotelClient entirely. */
async function rawGet(path) {
  const r = await fetch(BASE + path, { headers: { 'X-API-Key': KEY, Accept: 'application/json' } });
  if (!r.ok) throw new Error(`GET ${path} -> ${r.status}`);
  return r.json();
}
const schemaOf = (v) => v === null ? 'null' : Array.isArray(v) ? [v.length ? schemaOf(v[0]) : 'empty'] : typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, schemaOf(x)])) : typeof v;
const strip = (o) => { const c = JSON.parse(JSON.stringify(o)); delete c.updated_at; return c; };   // updated_at moves with nightly batch jobs
const same = (a, b) => JSON.stringify(strip(a)) === JSON.stringify(strip(b));
const diffKeys = (a, b) => { const out = []; const f = (x, y, pre) => { for (const k of new Set([...Object.keys(x || {}), ...Object.keys(y || {})])) { if (k === 'updated_at' && !pre) continue; const xv = x?.[k], yv = y?.[k]; if (xv && yv && typeof xv === 'object' && typeof yv === 'object' && !Array.isArray(xv)) f(xv, yv, pre + k + '.'); else if (JSON.stringify(xv) !== JSON.stringify(yv)) out.push(pre + k); } }; f(a, b, ''); return out; };

// Records every request VotelClient makes (method, path, redacted body, status, response SCHEMA only).
let original = '';
const recordingFetch = async (url, init) => {
  const res = await fetch(url, init);
  if (init.method !== 'GET') {
    let body = null; try { body = await res.clone().json(); } catch { /* non-JSON */ }
    const reqBody = init.body ? JSON.parse(init.body) : null;
    const redact = (v) => typeof v === 'string' && original && v === original ? `<original:${v.length}ch>` : v;
    evidence.requests.push({
      method: init.method, endpoint: new URL(url).pathname.replace(SARAH, '{sarah}'),
      request_body_redacted: reqBody && { updates: Object.fromEntries(Object.entries(reqBody.updates || {}).map(([k, v]) => [k, redact(v)])) },
      http_status: res.status, response_schema: body && schemaOf(body), response_top_level_keys: body && Object.keys(body),
    });
  }
  return res;
};
const client = new VotelClient({ apiKey: KEY, baseUrl: BASE, fetchImpl: recordingFetch, writesEnabled: execute && approved, writeAllowlist: new Set([SARAH]) });
const stage = (m) => console.log(`\n== ${m}`);
const abort = (m) => { console.error('ABORT:', m); evidence.aborted = m; fs.writeFileSync(EVID, JSON.stringify(evidence, null, 2)); process.exit(2); };

// ---- preflight (reads only) ----
stage('preflight');
const sarah0 = await rawGet(`/leads/${SARAH}`);
const michael0 = await rawGet(`/leads/${MICHAEL}`);
if (sarah0.id !== SARAH) abort('contact id mismatch');
if (!(sarah0.tags ?? []).includes('sandbox-test')) abort('contact is not tagged sandbox-test');
const triggers = (await rawGet('/workflow-triggers')).triggers ?? [];
if (triggers.some((t) => t.tenant_id !== ACCOUNT)) abort('workflow trigger tenant is not the approved account');
const risky = triggers.filter((t) => t.enabled && !['form', 'manual'].includes(t.trigger_type));
if (risky.length) abort(`enabled workflow triggers that could react to contact changes: ${risky.map((t) => t.trigger_type).join(',')}`);
const runs0 = await rawGet(`/workflows/runs?lead_id=${SARAH}`);
const total0 = (await rawGet('/leads?limit=1')).pagination.total;
original = sarah0.custom_fields?.[FIELD] ?? '';
if (original === '') abort('original value empty: refusing (restore semantics for empty are unverified)');
fs.writeFileSync(SNAP, JSON.stringify({ taken_at: evidence.run_at, sarah: sarah0, michael: michael0 }, null, 1), { mode: 0o600 });
evidence.preflight = {
  tag_sandbox_test: true, contact_id_exact: true, account_id_via_workflow_trigger_tenant: ACCOUNT,
  enabled_triggers: triggers.filter((t) => t.enabled).map((t) => t.trigger_type), disabled_triggers: triggers.filter((t) => !t.enabled).map((t) => t.trigger_type),
  workflow_runs_for_contact_before: runs0.total, total_leads_before: total0, original_length: original.length, snapshot_saved: 'outside repo, mode 600',
};
console.log(JSON.stringify(evidence.preflight, null, 2));

const view0 = await rawGet(`/leads/${SARAH}/view`);
evidence.preflight.view_field_spec_for_target = (view0.field_specs ?? []).filter?.((f) => JSON.stringify(f).includes(FIELD)).slice(0, 2) ?? (view0.field_specs?.[FIELD] ?? null);
console.log('field spec:', JSON.stringify(evidence.preflight.view_field_spec_for_target));
const probe = `LIVE-TEST ${evidence.run_at}`;
stage('plan');
console.log(JSON.stringify({ method: 'PATCH', path: `/leads/${SARAH}/view`, body: { updates: { [FIELD]: probe } }, restore: { [FIELD]: `<original:${original.length}ch>` } }));
if (!execute || !approved) { console.log('\nDRY RUN — nothing was written.'); process.exit(0); }


if (repro422) {
  stage('repro422 (no-op value; expected to be rejected)');
  const sanitize = (v) => JSON.parse(JSON.stringify(v, (k, x) => (typeof x === 'string' && x === original ? `<original:${x.length}ch>` : x)));
  const r = await fetch(`${BASE}/leads/${SARAH}/view`, { method: 'PATCH', headers: { 'X-API-Key': KEY, 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ custom_fields: { [FIELD]: original } }) });
  const text = await r.text(); let parsed = null; try { parsed = JSON.parse(text); } catch { /* keep text */ }
  evidence.requests.push({ method: 'PATCH', endpoint: '/api/leads/{sarah}/view', request_body_redacted: { custom_fields: { [FIELD]: `<original:${original.length}ch>` } }, note: 'value is the CURRENT value (no-op even if accepted)', http_status: r.status, response_body_sanitized: parsed ? sanitize(parsed) : text.slice(0, 500) });
  const sarah1 = await rawGet(`/leads/${SARAH}`); const michael1 = await rawGet(`/leads/${MICHAEL}`);
  evidence.checks.after_repro = { sarah_unchanged: same(sarah0, sarah1), differing_keys: diffKeys(sarah0, sarah1), michael_unchanged: same(michael0, michael1), total_leads: (await rawGet('/leads?limit=1')).pagination.total, total_leads_before: total0 };
  console.log(JSON.stringify(evidence.requests.at(-1), null, 2)); console.log(JSON.stringify(evidence.checks.after_repro));
  fs.writeFileSync(EVID, JSON.stringify(evidence, null, 2)); process.exit(0);
}

// ---- write ----
stage('write');
let writeErr = null;
try { console.log('HTTP', await client.writeLeadCustomFields(SARAH, { [FIELD]: probe })); } catch (e) { writeErr = e; console.log('write threw:', e.message); }
const sarah1 = await rawGet(`/leads/${SARAH}`);
const michael1 = await rawGet(`/leads/${MICHAEL}`);
const changed = diffKeys(sarah0, sarah1);
evidence.checks.after_write = {
  field_updated: sarah1.custom_fields?.[FIELD] === probe, changed_keys: changed, only_target_changed: changed.length === 1 && changed[0] === `custom_fields.${FIELD}`,
  contact_id_unchanged: sarah1.id === SARAH, student2_fields_unchanged: Object.keys(sarah0.custom_fields).filter((k) => k.startsWith('custom_student_2_')).every((k) => sarah1.custom_fields?.[k] === sarah0.custom_fields[k]),
  michael_unchanged: same(michael0, michael1), total_leads: (await rawGet('/leads?limit=1')).pagination.total, workflow_runs_for_contact: (await rawGet(`/workflows/runs?lead_id=${SARAH}`)).total,
};
console.log(JSON.stringify(evidence.checks.after_write, null, 2));

// ---- restore (always attempted, original value only) ----
stage('restore');
let restoreErr = null;
try { console.log('HTTP', await client.writeLeadCustomFields(SARAH, { [FIELD]: original })); } catch (e) { restoreErr = e; console.log('restore threw:', e.message); }
const sarah2 = await rawGet(`/leads/${SARAH}`);
const michael2 = await rawGet(`/leads/${MICHAEL}`);
evidence.checks.after_restore = {
  field_restored: sarah2.custom_fields?.[FIELD] === original, whole_contact_equals_before_except_updated_at: same(sarah0, sarah2),
  differing_keys: diffKeys(sarah0, sarah2), michael_unchanged: same(michael0, michael2), total_leads: (await rawGet('/leads?limit=1')).pagination.total,
  total_leads_before: total0,
};
console.log(JSON.stringify(evidence.checks.after_restore, null, 2));
fs.writeFileSync(EVID, JSON.stringify(evidence, null, 2));
const ok = !writeErr && !restoreErr && evidence.checks.after_write.only_target_changed && evidence.checks.after_write.field_updated && evidence.checks.after_restore.whole_contact_equals_before_except_updated_at && evidence.checks.after_restore.field_restored && evidence.checks.after_restore.michael_unchanged && evidence.checks.after_restore.total_leads === total0;
console.log(ok ? '\nRESULT: PASS' : '\nRESULT: FAIL — see evidence');
process.exit(ok ? 0 : 1);
