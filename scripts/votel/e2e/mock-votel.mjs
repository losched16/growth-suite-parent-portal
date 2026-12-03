#!/usr/bin/env node
// LOCAL MOCK of the Votel API for browser tests. NOT Votel. SYNTHETIC data only.
// Serves the schemas of the 12 sandbox forms (from the fixture) and two fictional contacts.
// Update contract implemented here: PATCH /api/leads/:id/view {updates:{...}} — Votel's published LeadViewUpdateRequest,
// verified against the sandbox by a live update+restore test (see docs/votel/live-write-evidence.json). The 422 body is the real one.
//
// Control API (test-only):  POST /__control {mode}  |  POST /__control/edit {id,field,value}  |  GET /__control/state  |  POST /__control/reset
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
const PORT = Number(process.env.MOCK_VOTEL_PORT || 4010);
const forms = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '../fixtures/redacted/12_all_forms_schema.json'), 'utf8')).forms;
const seed = () => ({
  '8369e2c4-4f66-41c4-8f0f-98684d69815f': { id: '8369e2c4-4f66-41c4-8f0f-98684d69815f', email: 'sarah.johnson@example.invalid', first_name: 'Sarah', last_name: 'Johnson', phone: '555-0101', tags: ['sandbox-test'],
    custom_fields: { custom_student_1_first_name: 'Emma', custom_student_1_last_name: 'Johnson', custom_student_1_allergies: 'Peanuts', custom_student_2_first_name: 'Lucas', custom_student_2_last_name: 'Johnson', custom_student_2_allergies: 'None', custom_emergency_contact_name: 'Grace Johnson', custom_emergency_contact_phone: '555-0199', custom_grade: '3' } },
  '60877106-693a-4e8e-873f-0f67d3a6db62': { id: '60877106-693a-4e8e-873f-0f67d3a6db62', email: 'michael.smith@example.invalid', first_name: 'Michael', last_name: 'Smith', phone: '555-0102', tags: ['sandbox-test'],
    custom_fields: { custom_student_1_first_name: 'Noah', custom_student_1_last_name: 'Smith', custom_student_1_allergies: 'MICHAEL-ONLY-SECRET', custom_emergency_contact_name: 'Rita Smith', custom_emergency_contact_phone: '555-0198' } },
});
// Field specs as Votel returns them in GET /leads/{id}/view -> field_specs (type/label/required/readonly). Types by naming convention.
const specFor = (k) => ({ type: /allergies|notes/.test(k) ? 'textarea' : /phone/.test(k) ? 'phone' : 'text', label: k, required: false, readonly: false });
const viewOf = (lead) => {
  const flat = { id: lead.id, email: lead.email, first_name: lead.first_name, last_name: lead.last_name, phone: lead.phone, tags: lead.tags, ...lead.custom_fields };
  const field_specs = { first_name: { type: 'text', label: 'First Name', required: false, readonly: false }, email: { type: 'email', label: 'Email', required: false, readonly: false } };
  for (const k of Object.keys(lead.custom_fields)) field_specs[k] = specFor(k);
  return { lead_id: lead.id, ui_config: {}, data: { ...flat, custom_fields: { ...lead.custom_fields } }, field_specs };
};
let leads = seed(); let mode = 'ok'; let writes = []; let reads = 0;
const json = (res, code, body) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
const body = (req) => new Promise((r) => { let s = ''; req.on('data', (c) => (s += c)); req.on('end', () => { try { r(s ? JSON.parse(s) : {}); } catch { r(null); } }); });
http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x'); const p = url.pathname; const m = req.method;
  if (p === '/__control' && m === 'POST') { const b = await body(req); mode = b.mode; return json(res, 200, { mode }); }
  if (p === '/__control/edit' && m === 'POST') { const b = await body(req); leads[b.id].custom_fields[b.field] = b.value; return json(res, 200, { ok: true }); }
  if (p === '/__control/state') return json(res, 200, { mode, writes, reads, leads });
  if (p === '/__control/reset' && m === 'POST') { leads = seed(); mode = 'ok'; writes = []; reads = 0; return json(res, 200, { ok: true }); }
  if (!p.startsWith('/api/')) return json(res, 404, { detail: 'not found' });
  if (mode === 'down') return json(res, 503, { detail: 'service unavailable' });
  const parts = p.slice(5).split('/');
  if (m === 'GET' && parts[0] === 'forms' && parts.length === 1) return json(res, 200, forms.map((f) => ({ ...f, created_by: null })));
  if (m === 'GET' && parts[0] === 'forms' && parts.length === 2) { const f = forms.find((x) => x.id === parts[1]); return f ? json(res, 200, f) : json(res, 404, { detail: 'not found' }); }
  if (parts[0] === 'leads' && parts[1]) {
    const lead = leads[parts[1]]; if (!lead) return json(res, 404, { detail: 'not found' });
    if (m === 'GET' && parts.length === 2) { reads++; return json(res, 200, structuredClone(lead)); }
    if (m === 'GET' && parts[2] === 'view') { reads++; return json(res, 200, viewOf(lead)); }
    if (m === 'PATCH' && parts[2] === 'view') {
      const b = await body(req); const cf = b?.updates;
      if (!cf || typeof cf !== 'object') return json(res, 422, { detail: [{ type: 'missing', loc: ['body', 'updates'], msg: 'Field required', input: b }] });
      writes.push({ id: parts[1], fields: cf, at: new Date().toISOString() });
      const unknown = Object.keys(cf).filter((k) => !(k in lead.custom_fields) && !['first_name', 'last_name', 'phone', 'email'].includes(k));
      if (unknown.length) return json(res, 200, { success: false, updated_fields: [], validation_errors: unknown.map((k) => ({ field: k, message: 'unknown field' })) });
      if (mode === 'write500_not_applied') return json(res, 500, { detail: 'boom' });
      if (mode === 'write500_applied') { Object.assign(lead.custom_fields, cf); return json(res, 500, { detail: 'boom after apply' }); }
      if (mode === 'ignore') return json(res, 200, { success: true });
      Object.assign(lead.custom_fields, cf); return json(res, 200, { success: true });
    }
  }
  return json(res, 404, { detail: 'not found' });
}).listen(PORT, '127.0.0.1', () => console.log(`mock votel on ${PORT}`));
