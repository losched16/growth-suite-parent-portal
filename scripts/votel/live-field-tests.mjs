#!/usr/bin/env node
/**
 * Votel LIVE FIELD-TYPE TESTS — implements ONLY docs/votel/LIVE-FIELD-TEST-PLAN-PROPOSED.md (owner-approved 2026-12-03).
 * Contacts: Sarah / Michael only (fictional, tagged sandbox-test). One step per invocation so results can be reviewed between steps.
 *   node scripts/votel/live-field-tests.mjs --step C1a            (dry run: prints requests)
 *   VOTEL_LIVE_FIELD_APPROVED=plan-2026-12-03 CLEAR=empty|null node scripts/votel/live-field-tests.mjs --step C1a --execute
 * Hard stops: tag sandbox-test; no risky enabled workflow triggers; whole contact (both) must equal the original snapshot BEFORE each step;
 * after every request only the target key may differ; workflow-run counts and total leads unchanged; restore + verify identical after every accepted case.
 * Evidence (test values only; originals redacted): docs/votel/live-field-test-evidence.json. Snapshot outside repo, mode 600.
 */
import fs from 'node:fs';
const A = { sarah: '8369e2c4-4f66-41c4-8f0f-98684d69815f', michael: '60877106-693a-4e8e-873f-0f67d3a6db62' };
const ACCOUNT = '30e29ef3-ec18-4f86-a520-1658744681bb';
const BASE = 'https://app.votel.ai/api';
const KEY = process.env.VOTEL_API_KEY || 'proxy-injected';
const SNAP = '/tmp/votel-field-snapshot.json';
const EVID = 'docs/votel/live-field-test-evidence.json';
const long3900 = 'LIVE-TEST long ' + 'x'.repeat(3900 - 15);

// id: { contact, key, cases:[{label, value, expect}] }   value: any JSON; expect: 'accept' | 'reject'
const STEPS = {
  C1a: { c: 'sarah', k: 'custom_emergency_contact_name', cases: [{ label: 'clear with ""', value: '', expect: 'accept' }] },
  C1b: { c: 'sarah', k: 'custom_emergency_contact_name', cases: [{ label: 'clear with null', value: null, expect: 'accept' }] },
  T1: { c: 'sarah', k: 'custom_emergency_contact_name', cases: [{ label: 'text', value: 'LIVE-TEST text 2026-12-03', expect: 'accept' }] },
  T2: { c: 'sarah', k: 'custom_emergency_contact_phone', cases: [{ label: 'phone', value: '215-555-0199', expect: 'accept' }] },
  T3: { c: 'sarah', k: 'custom_student_2_allergies', cases: [{ label: 'multiline', value: 'LIVE-TEST line1\nline2', expect: 'accept' }, { label: '3900 chars', value: long3900, expect: 'accept' }] },
  T4: { c: 'sarah', k: 'custom_open_house_date', cases: [{ label: 'valid date', value: '2026-12-31', expect: 'accept' }] },
  T4b: { c: 'sarah', k: 'custom_open_house_date', cases: [{ label: 'impossible date', value: '2026-02-30', expect: 'reject' }] },
  T5: { c: 'sarah', k: 'custom_how_did_you_hear_about_us', cases: [{ label: 'valid option', value: 'referral', expect: 'accept' }] },
  T5b: { c: 'sarah', k: 'custom_how_did_you_hear_about_us', cases: [{ label: 'invalid option', value: 'not_an_option', expect: 'reject' }] },
  T6: { c: 'michael', k: 'custom_consent', cases: [{ label: 'consent "true"', value: 'true', expect: 'accept' }] },
  T7a: { c: 'sarah', k: 'custom_interested_features', cases: [{ label: 'multiselect as string', value: 'automations', expect: 'accept' }] },
  T7b: { c: 'sarah', k: 'custom_interested_features', cases: [{ label: 'multiselect as array', value: ['automations', 'ring_all_transfers'], expect: 'accept' }] },
  T8: { c: 'sarah', k: 'custom_number_of_guests', cases: [{ label: 'number as string', value: '4', expect: 'accept' }, { label: 'number as number', value: 4, expect: 'accept' }] },
  C2: { c: 'sarah', k: 'custom_emergency_contact_name', omission: true, cases: [{ label: 'empty updates', value: undefined, expect: 'accept' }, { label: 'same value no-op', value: '__CURRENT__', expect: 'accept' }] },
};

const stepId = process.argv[process.argv.indexOf('--step') + 1];
const execute = process.argv.includes('--execute') && process.env.VOTEL_LIVE_FIELD_APPROVED === 'plan-2026-12-03';
const CLEAR = process.env.CLEAR === 'null' ? null : '';
const st = STEPS[stepId];
if (!st) { console.error('unknown step', Object.keys(STEPS).join(',')); process.exit(64); }

const H = { 'X-API-Key': KEY, Accept: 'application/json' };
const get = async (p) => { const r = await fetch(BASE + p, { headers: H }); if (!r.ok) throw new Error(`GET ${p} -> ${r.status}`); return r.json(); };
const patch = async (id, body) => { const r = await fetch(`${BASE}/leads/${id}/view`, { method: 'PATCH', headers: { ...H, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch { /* text */ } return { status: r.status, body: j ?? t.slice(0, 500) }; };
const strip = (o) => { const c = JSON.parse(JSON.stringify(o)); delete c.updated_at; return c; };
// Owner-approved 2026-12-04: absent and null custom-field values are equivalent.
const nn = (o) => { const c = JSON.parse(JSON.stringify(o)); for (const k of Object.keys(c.custom_fields ?? {})) if (c.custom_fields[k] === null) delete c.custom_fields[k]; return c; };
const diff0 = (a, b) => { const out = []; const f = (x, y, pre) => { for (const k of new Set([...Object.keys(x || {}), ...Object.keys(y || {})])) { if (!pre && k === 'updated_at') continue; const xv = x?.[k], yv = y?.[k]; if (xv && yv && typeof xv === 'object' && typeof yv === 'object' && !Array.isArray(xv)) f(xv, yv, pre + k + '.'); else if (JSON.stringify(xv ?? null) !== JSON.stringify(yv ?? null) || (xv === undefined) !== (yv === undefined)) out.push(pre + k); } }; f(a, b, ''); return out; };
const diff = (a, b) => diff0(nn(a), nn(b));
const counts = async () => ({ total: (await get('/leads?limit=1')).pagination.total, runs: { sarah: (await get(`/workflows/runs?lead_id=${A.sarah}`)).total, michael: (await get(`/workflows/runs?lead_id=${A.michael}`)).total } });

const log = { step: stepId, at: new Date().toISOString(), contact: st.c, key: st.k, executed: execute, cases: [] };
const redact = (v, orig) => (typeof v === 'string' && orig && v === orig ? `<original:${v.length}ch>` : v);
const save = () => { const all = fs.existsSync(EVID) ? JSON.parse(fs.readFileSync(EVID, 'utf8')) : []; all.push(log); fs.writeFileSync(EVID, JSON.stringify(all, null, 2)); };
const stop = async (msg, code = 2) => { console.error('STOP:', msg); log.stopped = msg; if (execute) save(); process.exit(code); };

// ---- preflight (reads) ----
const snapshot = async () => ({ sarah: await get(`/leads/${A.sarah}`), michael: await get(`/leads/${A.michael}`) });
let snap;
if (fs.existsSync(SNAP)) snap = JSON.parse(fs.readFileSync(SNAP, 'utf8'));
else if (execute) { snap = { taken_at: log.at, ...(await snapshot()), counts: await counts() }; fs.writeFileSync(SNAP, JSON.stringify(snap), { mode: 0o600 }); }
else snap = { taken_at: log.at, ...(await snapshot()), counts: await counts() };
const now0 = await snapshot();
for (const n of ['sarah', 'michael']) {
  if (now0[n].id !== A[n]) await stop('contact id mismatch');
  if (!(now0[n].tags ?? []).includes('sandbox-test')) await stop(`${n} not tagged sandbox-test`);
  const d = diff(snap[n], now0[n]); if (d.length) await stop(`${n} differs from original snapshot before step: ${d.join(',')}`);
}
const triggers = (await get('/workflow-triggers')).triggers ?? [];
if (triggers.some((t) => t.tenant_id !== ACCOUNT)) await stop('workflow trigger tenant mismatch');
const risky = triggers.filter((t) => t.enabled && !['form', 'manual'].includes(t.trigger_type));
if (risky.length) await stop('enabled non-form/manual triggers present');
const c0 = await counts();
if (JSON.stringify(c0) !== JSON.stringify(snap.counts)) await stop(`counts changed vs snapshot: ${JSON.stringify(c0)} vs ${JSON.stringify(snap.counts)}`);
log.preflight = { enabled_triggers: triggers.filter((t) => t.enabled).map((t) => ({ type: t.trigger_type, name: t.name })), counts: c0 };
const id = A[st.c]; const origRaw = snap[st.c].custom_fields?.[st.k]; const origExists = origRaw !== undefined && origRaw !== null;
const orig = origRaw === undefined ? null : origRaw;
console.log(`step ${stepId}: ${st.c} ${st.k} original=${origExists ? '<set>' : 'null/absent'} clear=${JSON.stringify(CLEAR)} cases=${st.cases.length}`);
if (!execute) { for (const c of st.cases) console.log('WOULD SEND', JSON.stringify(c.value === undefined ? { updates: {} } : { updates: { [st.k]: c.value === '__CURRENT__' ? orig : c.value } }), 'then restore'); process.exit(0); }

// ---- cases ----
const restoreBody = () => ({ updates: { [st.k]: origExists ? orig : CLEAR } });
for (const c of st.cases) {
  const val = c.value === '__CURRENT__' ? orig : c.value;
  const body = c.value === undefined ? { updates: {} } : { updates: { [st.k]: val } };
  const before = await get(`/leads/${id}`);
  const res = await patch(id, body);
  const after = await get(`/leads/${id}`); const afterView = await get(`/leads/${id}/view`);
  const other = st.c === 'sarah' ? 'michael' : 'sarah';
  const otherAfter = await get(`/leads/${A[other]}`);
  const changed = diff(before, after); const cn = await counts();
  const entry = {
    label: c.label, expect: c.expect, request: { method: 'PATCH', path: '/leads/{id}/view', body: JSON.parse(JSON.stringify(body, (k, x) => redact(x, orig))) },
    http_status: res.status, response: res.body, changed_keys: changed,
    readback_flat: afterView.data?.[st.k] ?? null, readback_custom_fields: after.custom_fields?.[st.k] ?? null,
    readback_type: typeof (after.custom_fields?.[st.k]) + (Array.isArray(after.custom_fields?.[st.k]) ? '[array]' : ''),
    other_contact_unchanged: diff(snap[other], otherAfter).length === 0, counts_unchanged: JSON.stringify(cn) === JSON.stringify(snap.counts),
  };
  const accepted = res.status >= 200 && res.status < 300 && res.body?.success !== false && !(res.body?.validation_errors?.length);
  entry.accepted = accepted;
  log.cases.push(entry);
  console.log(JSON.stringify({ ...entry, request: entry.request.body }, null, 1).slice(0, 1500));
  const wantKey = `custom_fields.${st.k}`;
  const unexpected = changed.filter((k) => k !== wantKey);
  // restore whenever the target key moved (or anything unexpected happened), then verify identical to original snapshot
  let needRestore = changed.length > 0;
  if (unexpected.length || !entry.other_contact_unchanged || !entry.counts_unchanged) { entry.UNEXPECTED = { unexpected, other_unchanged: entry.other_contact_unchanged, counts: cn }; needRestore = true; }
  if (needRestore) {
    const rb = restoreBody(); const rr = await patch(id, rb); const post = await get(`/leads/${id}`);
    const rd = diff(snap[st.c], post);
    entry.restore = { request: JSON.parse(JSON.stringify(rb, (k, x) => redact(x, orig))), http_status: rr.status, response: rr.body, remaining_diff_vs_original: rd, identical_to_original: rd.length === 0, readback_after_restore: post.custom_fields?.[st.k] ?? null, key_present_after_restore: Object.prototype.hasOwnProperty.call(post.custom_fields ?? {}, st.k) };
    console.log('RESTORE', JSON.stringify(entry.restore));
    const semantic = false; entry.restore.null_equals_absent_accepted = semantic; if (rd.length && !semantic) await stop(`restoration NOT identical to original: ${rd.join(',')}`, 3);
  }
  if (unexpected.length || !entry.other_contact_unchanged || !entry.counts_unchanged) await stop('unexpected change detected (restored where possible)');
  if ((c.expect === 'accept') !== accepted) { entry.expectation_mismatch = true; console.log('NOTE: outcome differs from expectation (recorded; not unsafe)'); }
}
const fin = await snapshot();
log.final = { sarah_identical: diff(snap.sarah, fin.sarah).length === 0, michael_identical: diff(snap.michael, fin.michael).length === 0, counts: await counts() };
console.log('FINAL', JSON.stringify(log.final)); save();
process.exit(log.final.sarah_identical && log.final.michael_identical ? 0 : 3);
