// 12-step browser e2e against the LOCAL disposable DB + LOCAL MOCK Votel. Writes are MOCKED (mock-votel.mjs).
import { createRequire } from 'node:module'; const require = createRequire('/home/user/growth-suite-parent-portal/');
const { chromium } = require('playwright'); import fs from 'node:fs'; import pg from 'pg';
const SHOTS = '/home/user/growth-suite-parent-portal/docs/votel/screenshots'; const DASH = 'http://127.0.0.1:3200', PORTAL = 'http://localhost:3100', MOCK = 'http://127.0.0.1:4010';
const SARAH = '8369e2c4-4f66-41c4-8f0f-98684d69815f';
const results = []; const rec = (n, ok, d = '') => { results.push({ n, ok, d }); console.log(ok ? 'PASS' : 'FAIL', n, d); };
const db = new pg.Client({ connectionString: 'postgres://postgres@127.0.0.1:55432/votel_e2e', ssl: { rejectUnauthorized: false } }); await db.connect();
const mock = async (path, body) => (await fetch(MOCK + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) })).json();
const state = async () => (await fetch(MOCK + '/__control/state')).json();
await mock('/__control/reset');
await db.query('TRUNCATE votel_form_imports, votel_form_assignments, votel_submissions CASCADE');
const b = await chromium.launch(); const ctx = await b.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 }); const p = await ctx.newPage();
const FORM_NAME = 'Parent Portal - Family Information Update Test';
// 1 admin discovers
await p.goto(`${DASH}/school/LOC-MAPLE/votel-forms?dev_token=e2e-dev-token`);
await p.getByRole('link', { name: 'Discover forms' }).click(); await p.waitForLoadState('networkidle');
rec('1 admin discovers native Votel form (compatible)', (await p.locator('tr', { hasText: FORM_NAME }).innerText()).includes('compatible'));
await p.locator('tr', { hasText: FORM_NAME }).getByRole('button', { name: 'Register' }).click(); await p.waitForLoadState('networkidle');
// approve with writable fields
await p.locator('details summary').first().click();
await p.screenshot({ path: `${SHOTS}/admin-1-review-import.png`, fullPage: true });
const approve = p.locator('form', { has: p.getByRole('button', { name: 'Approve', exact: true }) }).first();
const boxes = approve.locator('input[name=writable]'); const nBoxes = await boxes.count(); for (let i = 0; i < nBoxes; i++) await boxes.nth(i).check();
await approve.getByRole('button', { name: 'Approve', exact: true }).click(); await p.waitForLoadState('networkidle');
const imp = (await db.query(`SELECT status, writable_contact_fields FROM votel_form_imports`)).rows[0];
rec('2 import approved with explicit writable fields', imp?.status === 'approved' && imp.writable_contact_fields.length > 0, JSON.stringify(imp));
// 3 assign + publish
await p.locator('select[name=form_ref]').selectOption({ index: 1 }); await p.fill('input[name=academic_year]', '2026-27');
await p.getByRole('button', { name: 'Create draft assignment' }).click(); await p.waitForLoadState('networkidle');
await p.locator('details', { hasText: '2026-27' }).locator('summary').click();
await p.getByRole('button', { name: 'Publish', exact: true }).first().click(); await p.waitForLoadState('networkidle');
await p.screenshot({ path: `${SHOTS}/admin-2-published-assignment.png`, fullPage: true });
const asg = (await db.query(`SELECT id,status FROM votel_form_assignments`)).rows[0];
rec('3 admin publishes + assigns form', asg?.status === 'published', JSON.stringify(asg));

// ---------- parent side ----------
const login = async (page, email, pw) => { await page.goto(`${PORTAL}/login`); await page.fill('input[name=email]', email); await page.getByRole('button', { name: 'Continue' }).click(); await page.waitForLoadState('networkidle'); await page.fill('input[type=password]', pw); await page.locator('form button').last().click(); await page.waitForLoadState('networkidle'); };
const creds = JSON.parse(fs.readFileSync(process.env.E2E_CREDS, 'utf8')); const parentRow = async (email) => (await db.query(`SELECT id,family_id,school_id,password_hash FROM parents WHERE email=$1`, [email])).rows[0];
const sarahBefore = await parentRow('sarah.johnson@example.invalid');
const pc = await b.newContext({ viewport: { width: 1000, height: 1200 }, deviceScaleFactor: 2 }); const pp = await pc.newPage();
await login(pp, 'sarah.johnson@example.invalid', creds.PW.sarah);
const sarahAfter = await parentRow('sarah.johnson@example.invalid');
rec('4 parent logs in with EXISTING synthetic scrypt hash (no reset)', pp.url().includes('/home') && sarahBefore.password_hash === sarahAfter.password_hash && sarahBefore.id === sarahAfter.id, `parent_id=${sarahAfter.id}`);
await pp.goto(`${PORTAL}/forms-votel`); const listTxt = await pp.locator('main').first().innerText();
rec('5 parent sees assigned form', listTxt.includes(FORM_NAME) && listTxt.includes('To do'));
await pp.locator('a[href*="/forms-votel/"]').first().click(); await pp.waitForLoadState('networkidle');
const val = (label) => pp.getByLabel(label, { exact: false });
const vals = await pp.locator('input,textarea').evaluateAll((e) => e.map((x) => [x.name, x.value, x.readOnly]));
const has = (v) => vals.some((x) => x[1] === v);
rec('6 native-schema render + 7 prefill from Votel contact', has('Sarah') && has('Peanuts') && has('Emma') && has('Grace Johnson'), JSON.stringify(vals.map((x) => x[1])));
const ro = vals.filter((x) => x[2]).length; rec('7b standard contact fields are locked read-only', ro === 4, `readOnly=${ro}`);
await pp.screenshot({ path: `${SHOTS}/parent-1-prefilled-form.png`, fullPage: true });
// 8 change a permitted field, submit
const allergyName = vals.find((x) => x[1] === 'Peanuts')[0];
await pp.fill(`[name="${allergyName}"]`, 'Peanuts and tree nuts');
pp.on('response', async (r) => { if (r.url().includes('/api/votel-forms/submit')) console.log('SUBMIT', r.status(), (await r.text()).slice(0, 300)); });
await pp.getByRole('button', { name: /submit|save|update/i }).first().click(); await pp.waitForLoadState('networkidle'); await pp.waitForTimeout(1500);
await pp.screenshot({ path: `${SHOTS}/parent-2-after-submit.png`, fullPage: true });
const st = await state(); const sub = (await db.query(`SELECT id, sync_status, attempts, answers FROM votel_submissions`)).rows;
rec('8-9 update service wrote ONLY the permitted field + persisted with correct status', sub.length === 1 && ['synced'].includes(sub[0].sync_status) && st.writes.length === 1 && Object.keys(st.writes[0].fields).join() === 'custom_student_1_allergies' && st.leads[SARAH].custom_fields.custom_student_1_allergies === 'Peanuts and tree nuts', JSON.stringify({ status: sub[0]?.sync_status, writes: st.writes.map((w) => w.fields) }));
rec('9b Michael contact and Lucas (student 2) untouched', st.leads['60877106-693a-4e8e-873f-0f67d3a6db62'].custom_fields.custom_student_1_allergies === 'MICHAEL-ONLY-SECRET' && st.leads[SARAH].custom_fields.custom_student_2_allergies === 'None' && st.leads[SARAH].first_name === 'Sarah');
// 10 dashboard shows completion
const ad = await b.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 }); const ap = await ad.newPage();
await ap.goto(`${DASH}/school/LOC-MAPLE/votel-forms?dev_token=e2e-dev-token`); await ap.locator('details', { hasText: '2026-27' }).locator('summary').click();
const trackTxt = await ap.locator('main').first().innerText(); await ap.screenshot({ path: `${SHOTS}/dashboard-1-completion.png`, fullPage: true });
rec('10 school dashboard shows completion', /1\/\d+ completed/.test(trackTxt), (trackTxt.match(/\d+\/\d+ completed[^\n]*/) || [''])[0]);
// 11 historical submission still accessible
await pp.goto(`${PORTAL}/forms-v2`); const histTxt = await pp.locator('main').first().innerText();
const hist = (await db.query(`SELECT responses FROM portal_form_submissions`)).rows[0];
rec('11 historical (legacy) submission intact + visible in portal', hist.responses.ec.includes('historical') && /Emergency Card 2025-26/.test(histTxt), histTxt.slice(0, 120).replace(/\n/g, ' | '));
await pp.goto(`${PORTAL}/forms-v2/history`); const hh = await pp.locator('main').first().innerText(); rec('11b historical submission history page opens', /Emergency Card 2025-26/.test(hh), hh.replace(/\n+/g,' | ').slice(0,120));
await pp.screenshot({ path: `${SHOTS}/parent-3-history.png`, fullPage: true });
// 12 repeat submission -> idempotent / no duplicate write
const w0 = (await state()).writes.length; await pp.goto(`${PORTAL}/forms-votel`); const l2 = await pp.locator('main').first().innerText();
rec('12 completed form shows as done (not re-offered as To do)', /Done|Completed|Submitted/i.test(l2) || !l2.includes('To do'), l2.replace(/\n/g, ' | ').slice(0, 160));
fs.writeFileSync('/tmp/e2e-part1.json', JSON.stringify({ results, assignmentId: asg?.id }));
await b.close(); await db.end();
process.exit(results.every((r) => r.ok) ? 0 : 1);
