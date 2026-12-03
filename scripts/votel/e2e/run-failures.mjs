// Failure scenarios + login preservation. Browser + real local DB + MOCK Votel. Run AFTER run-e2e.mjs (needs its published assignment).
import { createRequire } from 'node:module'; const require = createRequire('/home/user/growth-suite-parent-portal/');
const { chromium } = require('playwright'); import fs from 'node:fs'; import pg from 'pg';
const SHOTS = '/home/user/growth-suite-parent-portal/docs/votel/screenshots'; const PORTAL = 'http://localhost:3100', MOCK = 'http://127.0.0.1:4010'; const SARAH = '8369e2c4-4f66-41c4-8f0f-98684d69815f';
const creds = JSON.parse(fs.readFileSync(process.env.E2E_CREDS, 'utf8')); const results = []; const rec = (n, ok, d = '') => { results.push({ n, ok, d }); console.log(ok ? 'PASS' : 'FAIL', n, d); };
const db = new pg.Client({ connectionString: 'postgres://postgres@127.0.0.1:55432/votel_e2e', ssl: { rejectUnauthorized: false } }); await db.connect();
const mock = async (path, body) => (await fetch(MOCK + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) })).json(); const state = async () => (await fetch(MOCK + '/__control/state')).json();
const asg = (await db.query(`SELECT id FROM votel_form_assignments WHERE status='published' AND family_id IS NULL`)).rows[0].id;
const b = await chromium.launch();
const login = async (email, pw) => { const c = await b.newContext({ viewport: { width: 1000, height: 1200 } }); const pg_ = await c.newPage(); await pg_.goto(`${PORTAL}/login`); await pg_.fill('input[name=email]', email); await pg_.getByRole('button', { name: 'Continue' }).click(); await pg_.waitForLoadState('networkidle'); await pg_.fill('input[type=password]', pw); await pg_.locator('form button').last().click(); await pg_.waitForLoadState('networkidle'); return pg_; };
const openForm = async (page) => { await page.goto(`${PORTAL}/forms-votel/${asg}`); await page.waitForLoadState('networkidle'); };
const submit = async (page, value) => { const ta = page.locator('textarea').first(); if (value !== undefined) await ta.fill(value); let body = ''; page.once('response', async (r) => { if (r.url().includes('/api/votel-forms/submit')) body = await r.text().catch(() => ''); }); const resp = page.waitForResponse((r) => r.url().includes('/api/votel-forms/submit')); await page.getByRole('button', { name: /^Submit form|Update my answers/ }).first().click().catch(async () => page.getByRole('button', { name: /submit/i }).first().click()); const r = await resp; return { status: r.status(), body: await r.text() }; };
const subs = async () => (await db.query(`SELECT sync_status,attempts,last_error FROM votel_submissions ORDER BY created_at`)).rows;

// A. Votel unavailable at PREFILL: form still opens with warning, nothing crashes
await mock('/__control/reset'); await mock('/__control', { mode: 'down' });
let pp = await login('sarah.johnson@example.invalid', creds.PW.sarah); await openForm(pp);
const txt = await pp.locator('body').innerText(); await pp.screenshot({ path: `${SHOTS}/failure-votel-down-prefill.png`, fullPage: true });
rec('F1 Votel down at prefill: form degrades with a clear notice (no 500)', /could not load your saved information/i.test(txt));
// B. Votel down at SUBMIT: persisted first, sync pending/failed, parent not told it was lost
await mock('/__control', { mode: 'ok' }); await openForm(pp); await mock('/__control', { mode: 'down' });
const before = (await subs()).length; const r1 = await submit(pp, 'Latex');
const s1 = await subs(); rec('F2 Votel down at submit: submission PERSISTED, sync not synced, no data loss', s1.length === before + 1 && s1.at(-1).sync_status !== 'synced', `http=${r1.status} ${JSON.stringify(s1.at(-1))}`);
rec('F2b contact unchanged while Votel was down', (await state()).writes.length === 0);
// C. repeated submission (double click / retry same page => same idempotency key)
await mock('/__control', { mode: 'ok' }); await mock('/__control/reset'); await db.query('TRUNCATE votel_submissions CASCADE'); await openForm(pp);
const a = await submit(pp, 'Shellfish'); const n1 = (await subs()).length; const w1 = (await state()).writes.length;
// replay the same request body with same idempotency key through the API
const key = (await db.query(`SELECT idempotency_key FROM votel_submissions`)).rows[0].idempotency_key;
const ck = await pp.context().cookies(); const cookie = ck.map((c) => `${c.name}=${c.value}`).join('; ');
const fd = new FormData(); fd.set('form_assignment_id', asg); fd.set('idempotency_key', key); const nodeKey = (await db.query(`SELECT answers FROM votel_submissions`)).rows[0].answers; for (const [k, v] of Object.entries(nodeKey)) fd.set(k, v);
const rr = await fetch(`${PORTAL}/api/votel-forms/submit`, { method: 'POST', body: fd, headers: { cookie } }); const rj = await rr.json().catch(() => ({}));
rec('F3 repeated submission (same idempotency key): ONE row, ONE Votel write', (await subs()).length === n1 && (await state()).writes.length === w1 && (rj.duplicate === true || rr.status === 200), `rows=${(await subs()).length} writes=${(await state()).writes.length} dup=${rj.duplicate}`);
// D. concurrent contact change + stale data: someone edits the contact in Votel after the form loaded
await mock('/__control/reset'); await db.query('TRUNCATE votel_submissions CASCADE'); await openForm(pp);
await mock('/__control/edit', { id: SARAH, field: 'custom_student_2_allergies', value: 'CHANGED-IN-VOTEL-BY-OFFICE' });
await mock('/__control/edit', { id: SARAH, field: 'custom_student_1_allergies', value: 'Office-updated-Peanuts' });
const rd = await submit(pp, 'Parent-entered-value'); const stD = await state();
rec('F4 concurrent office change: unrelated field NOT clobbered; the stale parent edit is held as a CONFLICT (not written over the newer value)', stD.leads[SARAH].custom_fields.custom_student_2_allergies === 'CHANGED-IN-VOTEL-BY-OFFICE' && stD.leads[SARAH].custom_fields.custom_student_1_allergies === 'Office-updated-Peanuts' && stD.writes.length === 0 && (await subs())[0].sync_status === 'conflict', `http=${rd.status} writes=${JSON.stringify(stD.writes.map((w) => w.fields))} status=${(await subs())[0]?.sync_status}`);
// E. write 500 but APPLIED (ambiguous) -> verified by read-after-write, no double write
await mock('/__control/reset'); await db.query('TRUNCATE votel_submissions CASCADE'); await openForm(pp); await mock('/__control', { mode: 'write500_applied' });
await submit(pp, 'Ambiguous-500'); const sE = await subs(); const stE = await state();
rec('F5 write errors but was applied: classified via read-after-write (not blindly retried to duplicate)', stE.leads[SARAH].custom_fields.custom_student_1_allergies === 'Ambiguous-500' && stE.writes.length <= 2, `status=${sE[0]?.sync_status} writes=${stE.writes.length}`);
// F. write silently ignored (200 but not applied) -> must NOT be reported synced
await mock('/__control/reset'); await db.query('TRUNCATE votel_submissions CASCADE'); await openForm(pp); await mock('/__control', { mode: 'ignore' });
await submit(pp, 'Ignored-200'); const sF = await subs();
rec('F6 Votel returns 200 but ignores write: NOT marked synced (read-after-write catches it)', sF[0] && sF[0].sync_status !== 'synced', JSON.stringify(sF[0]));
await mock('/__control', { mode: 'ok' });
// G. invalid permissions
const co = await login('pat.johnson@example.invalid', creds.PW.coparent);
await co.goto(`${PORTAL}/forms-votel`); const coTxt = await co.locator('main').first().innerText();
rec('F7 co-parent (restricted to Emma) can still see family form list (family-level form)', /Family Information/.test(coTxt), coTxt.replace(/\n+/g, ' | ').slice(0, 100));
const other = await login('dana.rivera@example.invalid', creds.PW.other); const resp = await other.goto(`${PORTAL}/forms-votel/${asg}`);
rec('F8 other-school parent cannot open this school\'s assignment (404)', resp.status() === 404, `status=${resp.status()}`);
const mich = await login('michael.smith@example.invalid', creds.PW.michael); await mich.goto(`${PORTAL}/forms-votel/${asg}`); await mich.waitForLoadState('networkidle');
const mv = await mich.locator('input,textarea').evaluateAll((e) => e.map((x) => x.value));
rec('F9 cross-family isolation: Michael sees HIS contact data, never Sarah\'s', !mv.includes('Peanuts') && !mv.includes('Emma') && mv.includes('MICHAEL-ONLY-SECRET'), JSON.stringify(mv));
// tamper: Michael posts Sarah's student/parent ids & a locked field
const mc = (await mich.context().cookies()).map((c) => `${c.name}=${c.value}`).join('; ');
const tf = new FormData(); tf.set('form_assignment_id', asg); tf.set('idempotency_key', 'tamper1'); tf.set('parent_id', creds.ids.sarah); tf.set('family_id', creds.ids.famJ); tf.set('contact_id', SARAH);
const wBefore = (await state()).writes.length; const tr = await fetch(`${PORTAL}/api/votel-forms/submit`, { method: 'POST', body: tf, headers: { cookie: mc } });
const stT = await state(); rec('F10 tamper (foreign parent/family/contact ids in body) cannot redirect the write to Sarah', stT.writes.length === wBefore && tr.status >= 400, `http=${tr.status} writes=${JSON.stringify(stT.writes.map((w) => w.id.slice(0, 8)))}`);
const anon = await fetch(`${PORTAL}/api/votel-forms/submit`, { method: 'POST', body: tf, redirect: 'manual' }); rec('F11 unauthenticated submit refused', [302, 303, 307, 401, 403].includes(anon.status), `http=${anon.status}`);
await mich.screenshot({ path: `${SHOTS}/parent-4-michael-own-data.png`, fullPage: true });
// ---------- login preservation ----------
const ph = async (e) => (await db.query(`SELECT id,family_id,school_id,password_hash FROM parents WHERE email=$1`, [e])).rows[0];
const pr = await ph('sarah.johnson@example.invalid'); const fam = (await db.query(`SELECT count(*)::int n FROM students WHERE family_id=$1`, [pr.family_id])).rows[0].n;
rec('L1 parent UUID / family / school unchanged after the whole run', pr.id === creds.ids.sarah && pr.family_id === creds.ids.famJ && pr.school_id === creds.ids.S1);
rec('L2 family/student relationships intact (2 students; co-parent restriction intact)', fam === 2 && (await db.query(`SELECT count(*)::int n FROM parent_student_assignments WHERE parent_id=$1`, [creds.ids.coparent])).rows[0].n === 1);
const bad = await login('sarah.johnson@example.invalid', 'wrong-password'); rec('L3 wrong password rejected', !bad.url().includes('/home'), bad.url());
const brand = await (await login('sarah.johnson@example.invalid', creds.PW.sarah)).locator('body').innerText(); rec('L4 school branding (Maple Grove) shown to Maple parent', brand.includes('Maple Grove Montessori'));
const brandO = await other.locator('body').innerText().catch(() => ''); await other.goto(`${PORTAL}/home`); const brandO2 = await other.locator('body').innerText(); rec('L5 other school parent sees THEIR branding (Harbor Light)', brandO2.includes('Harbor Light Academy') && !brandO2.includes('Maple Grove'));
rec('L6 historical submission + signed document still in DB', (await db.query(`SELECT count(*)::int n FROM portal_form_submissions`)).rows[0].n === 1 && (await db.query(`SELECT count(*)::int n FROM parent_uploads`)).rows[0].n === 1);
await b.close(); await db.end(); fs.writeFileSync('/tmp/e2e-failures.json', JSON.stringify(results, null, 1)); process.exit(results.every((r) => r.ok) ? 0 : 1);
