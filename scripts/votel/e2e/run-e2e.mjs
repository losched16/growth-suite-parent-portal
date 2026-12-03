// Staging-readiness browser e2e. LOCAL disposable DB + LOCAL MOCK Votel (writes are MOCKED). Synthetic data only.
// Admin signs in through the EXISTING standalone staff magic-link flow (no dev bypass). Everything is driven through the real UI.
import { createRequire } from 'node:module'; const require = createRequire('/home/user/growth-suite-parent-portal/');
const { chromium } = require('playwright'); import fs from 'node:fs'; import pg from 'pg';
const SHOTS = '/home/user/growth-suite-parent-portal/docs/votel/screenshots/staging'; fs.mkdirSync(SHOTS, { recursive: true });
const DASH = 'http://localhost:3200', PORTAL = 'http://localhost:3100', MOCK = 'http://127.0.0.1:4010';
const SARAH = '8369e2c4-4f66-41c4-8f0f-98684d69815f', MICHAEL = '60877106-693a-4e8e-873f-0f67d3a6db62';
const results = []; const rec = (n, ok, d = '') => { results.push({ n, ok, d }); console.log(ok ? 'PASS' : 'FAIL', n, d); };
const db = new pg.Client({ connectionString: 'postgres://postgres@127.0.0.1:55432/votel_e2e', ssl: { rejectUnauthorized: false } }); await db.connect();
const mock = async (path, body) => (await fetch(MOCK + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) })).json();
const state = async () => (await fetch(MOCK + '/__control/state')).json();
await mock('/__control/reset');
await db.query('TRUNCATE votel_form_imports, votel_form_assignments, votel_submissions, staff_login_tokens CASCADE');
const b = await chromium.launch();
const shot = (page, name) => page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true });
const FORM_NAME = 'Parent Portal - Family Information Update Test';
const creds = JSON.parse(fs.readFileSync(process.env.E2E_CREDS, 'utf8'));

// ================= ADMIN: standalone staff login (magic link) =================
const staffLogin = async (page, email) => {
  await page.goto(`${DASH}/staff`); await page.fill('input[name=email]', email); await page.getByRole('button', { name: /sign-in link/i }).click(); await page.waitForLoadState('networkidle');
  const tok = (await db.query(`SELECT token FROM staff_login_tokens WHERE lower(email)=$1 AND used_at IS NULL ORDER BY created_at DESC LIMIT 1`, [email])).rows[0]?.token;   // staging: the link is in the server log (no email is sent)
  return tok;
};
const ad = await b.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 }); const ap = await ad.newPage();
const tok = await staffLogin(ap, 'admin@maple.example.invalid');
rec('A1 staff magic link issued (no email sent; no Resend key in staging)', !!tok);
await ap.goto(`${DASH}/api/auth/staff/verify?token=${tok}`); await ap.waitForLoadState('networkidle');
rec('A2 staff signs in via the existing magic-link mechanism and lands on their school', ap.url().includes('/school/LOC-MAPLE'), ap.url());
const replay = await b.newContext(); const rp = await replay.newPage(); await rp.goto(`${DASH}/api/auth/staff/verify?token=${tok}`);
rec('A3 magic link is single-use (replay refused)', rp.url().includes('/staff') && rp.url().includes('err=expired'), rp.url());
// cross-school: Harbor's staff must not manage Maple's forms
const hc = await b.newContext(); const hp = await hc.newPage(); const htok = await staffLogin(hp, 'admin@harbor.example.invalid'); await hp.goto(`${DASH}/api/auth/staff/verify?token=${htok}`);
await hp.goto(`${DASH}/school/LOC-MAPLE/votel-forms`);
rec('A4 another school\'s staff session cannot open this school\'s forms screen (sent to staff sign-in)', hp.url().includes('/staff') && !(await hp.locator('body').innerText()).includes('Votel Forms'), `url=${hp.url()}`);
const anon = await b.newContext(); const anp = await anon.newPage(); await anp.goto(`${DASH}/school/LOC-MAPLE/votel-forms`);
rec('A4b anonymous visitor is sent to staff sign-in (location id alone grants nothing for standalone schools)', anp.url().includes('/staff'), anp.url());
await hc.close(); await replay.close(); await anon.close();

// ================= ADMIN: refresh, compatibility, register, approve, assign =================
await ap.goto(`${DASH}/school/LOC-MAPLE/votel-forms`); await shot(ap, '01-forms-screen-before-refresh');
await ap.getByTestId('refresh-forms').click(); await ap.waitForLoadState('networkidle');
const row = ap.locator('tr', { hasText: FORM_NAME });
rec('B1 Refresh lists native Votel forms; the supported form is marked compatible', (await row.innerText()).includes('compatible'));
const inc = ap.getByTestId('incompat'); const nInc = await inc.count();
for (let i = 0; i < nInc; i++) await inc.nth(i).locator('summary').click();
const incTxt = nInc ? (await inc.allInnerTexts()).join('\n') : '';
rec('B2 unsupported forms get a plain-language explanation (never silently omitted)', nInc > 0 && /not supported|rules the portal would ignore|Payment fields/.test(incTxt) && /Votel/.test(incTxt), `${nInc} incompatible form(s); sample: ${incTxt.replace(/\n+/g, ' ').slice(0, 160)}`);
await shot(ap, '02-refresh-compatibility-explained');
await row.getByRole('button', { name: 'Register' }).click(); await ap.getByRole('status').filter({ hasText: 'Imported' }).waitFor();
await ap.locator('details summary').first().click(); await shot(ap, '03-review-import');
const approve = ap.locator('form', { has: ap.getByRole('button', { name: 'Approve', exact: true }) }).first();
const boxes = approve.locator('input[name=writable]'); for (let i = 0; i < await boxes.count(); i++) await boxes.nth(i).check();
await approve.getByRole('button', { name: 'Approve', exact: true }).click(); await ap.getByRole('status').filter({ hasText: 'Import approved' }).waitFor();
const imp = (await db.query(`SELECT status, writable_contact_fields FROM votel_form_imports`)).rows[0];
rec('B3 import approved with explicit writable fields', imp?.status === 'approved' && imp.writable_contact_fields.length > 0, JSON.stringify(imp));
// assignment 1: school-wide, required, deadline, academic year
await ap.locator('[data-testid=form-ref]').selectOption({ index: 1 }); await ap.fill('input[name=academic_year]', '2026-27'); await ap.fill('input[name=due_date]', '2026-12-31'); await ap.getByTestId('required').check();
await ap.getByRole('button', { name: 'Create draft assignment' }).click(); await ap.waitForLoadState('networkidle');
// assignment 2: per-student (pick family -> pick student)
await ap.getByTestId('pick-family').selectOption({ label: 'Johnson Family' }); await ap.waitForLoadState('networkidle');
await ap.locator('[data-testid=form-ref]').selectOption({ index: 1 }); await ap.fill('input[name=academic_year]', '2026-27'); await ap.getByTestId('pick-student').selectOption({ label: 'Emma Johnson' });
await shot(ap, '04-assign-per-student');
await ap.getByRole('button', { name: 'Create draft assignment' }).click(); await ap.waitForLoadState('networkidle');
const asgs = (await db.query(`SELECT id,status,family_id,student_id,required,due_date::text d,academic_year FROM votel_form_assignments ORDER BY created_at`)).rows;
rec('B4 school-wide required assignment (deadline + academic year) and per-student assignment created as drafts', asgs.length === 2 && asgs[0].required === true && asgs[0].d === '2026-12-31' && asgs[0].family_id === null && asgs[1].student_id !== null && asgs[1].family_id !== null && asgs.every((a) => a.status === 'draft'), JSON.stringify(asgs.map((a) => ({ req: a.required, fam: !!a.family_id, stu: !!a.student_id, d: a.d }))));
for (let i = 0; i < 2; i++) { await ap.goto(`${DASH}/school/LOC-MAPLE/votel-forms`); await ap.locator('details', { hasText: '2026-27' }).nth(i).locator('summary').click(); await ap.getByRole('button', { name: 'Publish', exact: true }).first().click(); await ap.waitForLoadState('networkidle'); }
rec('B5 both assignments published', (await db.query(`SELECT count(*)::int n FROM votel_form_assignments WHERE status='published'`)).rows[0].n === 2);
const [wide, perStu] = asgs.map((a) => a.id);

const openWide = async () => { await ap.goto(`${DASH}/school/LOC-MAPLE/votel-forms`); await ap.locator('details', { hasText: 'required' }).locator('summary').first().click(); };
// ================= PARENT =================
const login = async (page, email, pw) => { await page.goto(`${PORTAL}/login`); await page.fill('input[name=email]', email); await page.getByRole('button', { name: 'Continue' }).click(); await page.waitForLoadState('networkidle'); await page.fill('input[type=password]', pw); await page.locator('form button').last().click(); await page.waitForLoadState('networkidle'); };
const parentRow = async (email) => (await db.query(`SELECT id,password_hash FROM parents WHERE email=$1`, [email])).rows[0];
const sarahBefore = await parentRow('sarah.johnson@example.invalid');
const pc = await b.newContext({ viewport: { width: 1000, height: 1200 }, deviceScaleFactor: 2 }); const pp = await pc.newPage();
await login(pp, 'sarah.johnson@example.invalid', creds.PW.sarah);
const sarahAfter = await parentRow('sarah.johnson@example.invalid');
rec('C1 parent signs in with the EXISTING scrypt hash (unchanged)', pp.url().includes('/home') && sarahBefore.password_hash === sarahAfter.password_hash);
await pp.goto(`${PORTAL}/forms-votel`); const listTxt = await pp.locator('main').first().innerText();
rec('C2 parent sees both forms; required badge + due date; per-student form names the student', (await pp.getByTestId('votel-form-row').count()) === 2 && (await pp.getByTestId('required').count()) === 1 && listTxt.includes('due 2026-12-31') && listTxt.includes('Emma'), listTxt.replace(/\n+/g, ' | ').slice(0, 200));
await shot(pp, '05-parent-form-list');
const openForm = async (id) => { await pp.goto(`${PORTAL}/forms-votel/${id}`); await pp.waitForLoadState('networkidle'); return pp.locator('input,textarea').evaluateAll((e) => e.map((x) => [x.name, x.value, x.readOnly])); };
let vals = await openForm(wide);
const has = (v) => vals.some((x) => x[1] === v);
rec('C3 existing renderer shows the native form prefilled live from the Votel contact (read-only prefill; identity fields locked)', has('Sarah') && has('Peanuts') && has('Emma') && vals.filter((x) => x[2]).length === 4, JSON.stringify(vals.map((x) => x[1])));
await shot(pp, '06-parent-prefilled-form');
const nameOf = (v) => vals.find((x) => x[1] === v)[0];
const submit = async () => { await pp.getByRole('button', { name: /submit|save|update/i }).first().click(); await pp.waitForLoadState('networkidle'); await pp.waitForTimeout(1200); };
// ---- C4 change a permitted field
await pp.fill(`[name="${nameOf('Peanuts')}"]`, 'Peanuts and tree nuts'); await submit(); await shot(pp, '07-parent-after-submit');
let st = await state(); let subs = (await db.query(`SELECT sync_status FROM votel_submissions ORDER BY created_at`)).rows;
rec('C4 submission goes through the verified update path: ONLY the changed field is written, read back and marked synced', subs.length === 1 && subs[0].sync_status === 'synced' && st.writes.length === 1 && Object.keys(st.writes[0].fields).join() === 'custom_student_1_allergies' && st.leads[SARAH].custom_fields.custom_student_1_allergies === 'Peanuts and tree nuts', JSON.stringify({ writes: st.writes.map((w) => w.fields) }));
rec('C5 other contacts and unchanged fields untouched', st.leads[MICHAEL].custom_fields.custom_student_1_allergies === 'MICHAEL-ONLY-SECRET' && st.leads[SARAH].custom_fields.custom_student_2_allergies === 'None' && st.leads[SARAH].custom_fields.custom_emergency_contact_name === 'Grace Johnson');
// ---- C6 intentional clear vs omitted
vals = await openForm(wide); await pp.fill(`[name="${nameOf('Grace Johnson')}"]`, ''); await submit();
st = await state(); const w2 = st.writes[st.writes.length - 1];
rec('C6 an emptied optional field is an intentional CLEAR (written as "", verified); fields left alone are omitted from the write', JSON.stringify(w2.fields) === '{"custom_emergency_contact_name":""}' && st.leads[SARAH].custom_fields.custom_emergency_contact_name === '' && st.leads[SARAH].custom_fields.custom_student_1_allergies === 'Peanuts and tree nuts', JSON.stringify(w2.fields));
// ---- C7 stale form vs newer admin change -> conflict, never silently overwritten
vals = await openForm(wide);
await mock('/__control/edit', { id: SARAH, field: 'custom_student_1_allergies', value: 'Office update: Latex' });
await pp.fill(`[name="${nameOf('Peanuts and tree nuts')}"]`, 'Shellfish'); const wBefore = (await state()).writes.length; await submit();
st = await state(); subs = (await db.query(`SELECT sync_status, last_error FROM votel_submissions ORDER BY created_at`)).rows; const last = subs[subs.length - 1];
rec('C7 a newer office change is NOT overwritten by the older parent submission (status conflict, no write)', last.sync_status === 'conflict' && st.writes.length === wBefore && st.leads[SARAH].custom_fields.custom_student_1_allergies === 'Office update: Latex', JSON.stringify(last));
await pp.goto(`${PORTAL}/forms-votel`); const conflictNote = await pp.getByTestId('sync-note').first().innerText();
rec('C8 parent is told plainly: saved, the office will review (not "synced")', /office changed this record recently/.test(conflictNote), conflictNote);
await shot(pp, '08-parent-conflict-state');
await openWide();
const dtxt = await ap.locator('main').first().innerText();
rec('C9 dashboard shows the conflict with resolution choices', /Conflict/.test(dtxt) && (await ap.getByRole('button', { name: 'Keep Votel value' }).count()) === 1);
await shot(ap, '09-dashboard-conflict');
await ap.getByRole('button', { name: 'Keep Votel value' }).click(); await ap.waitForLoadState('networkidle');
rec('C10 admin keeps the office value: parent change dropped, Votel untouched', (await db.query(`SELECT sync_status FROM votel_submissions ORDER BY created_at DESC LIMIT 1`)).rows[0].sync_status === 'no_changes' && (await state()).leads[SARAH].custom_fields.custom_student_1_allergies === 'Office update: Latex');
// ---- C11 failed update stays visible; retry reconciles; no duplicates
await mock('/__control', { mode: 'write500_not_applied' });
vals = await openForm(wide); await pp.fill(`[name="${nameOf('Office update: Latex')}"]`, 'Latex and dust'); await submit();
subs = (await db.query(`SELECT id, sync_status, last_error FROM votel_submissions ORDER BY created_at`)).rows; const failed = subs[subs.length - 1];
rec('C11 Votel outage: answers are saved; sync is FAILED (visible), never reported synced', failed.sync_status === 'failed', JSON.stringify(failed));
await pp.goto(`${PORTAL}/forms-votel`); const failNote = await pp.getByTestId('sync-note').first().innerText();
rec('C12 parent sees a clear pending/failed message', /retry automatically/.test(failNote), failNote); await shot(pp, '10-parent-failed-sync');
await openWide(); await shot(ap, '11-dashboard-failed-sync');
await mock('/__control', { mode: 'ok' });
await ap.getByRole('button', { name: 'Retry', exact: true }).click(); await ap.waitForLoadState('networkidle');
const rc = await fetch(`${PORTAL}/api/cron/votel-reconcile`, { headers: { authorization: 'Bearer e2e-recon' } });
st = await state(); const fin = (await db.query(`SELECT sync_status FROM votel_submissions WHERE id=$1`, [failed.id])).rows[0].sync_status;
rec('C13 retry + reconcile (staging, manual trigger — no production cron): synced after independent read-back, one successful value, no duplicate submission', rc.ok && fin === 'synced' && st.leads[SARAH].custom_fields.custom_student_1_allergies === 'Latex and dust' && (await db.query(`SELECT count(*)::int n FROM votel_submissions`)).rows[0].n === subs.length, `reconcile=${rc.status} final=${fin}`);
// ---- C14 completion on dashboard
await openWide();
const fam = await ap.locator('details[open]').getByTestId('family-status').first().innerText(); await shot(ap, '12-dashboard-completion');
rec('C14 dashboard shows per-family completion + sync status', /Johnson Family/.test(fam) && /Completed/.test(fam) && /Smith Family/.test(fam) && /Not started/.test(fam), fam.replace(/\s+/g, ' ').slice(0, 160));
// ---- C15 per-student assignment limited to the right student/family
await pp.goto(`${PORTAL}/forms-votel/${perStu}`); const stuTxt = await pp.locator('input,textarea').evaluateAll((e) => e.map((x) => x.value));
const mpc = await b.newContext(); const mp = await mpc.newPage(); await login(mp, 'michael.smith@example.invalid', creds.PW.michael);
const mres = await mp.goto(`${PORTAL}/forms-votel/${perStu}`); const mTxt = await mp.locator('body').innerText();
rec('C15 per-student assignment: owning family can open it; another family cannot (404) and sees none of its data', stuTxt.includes('Emma') && mres.status() === 404 && !mTxt.includes('Emma') && !mTxt.includes('Peanuts'), `other family status=${mres.status()}`);
// ---- C16 history + signed docs
await pp.goto(`${PORTAL}/forms-v2/history`); const hh = await pp.locator('main').first().innerText();
rec('C16 existing history intact (historical submission visible)', /Emergency Card 2025-26/.test(hh)); await shot(pp, '13-parent-history');
const docs = (await db.query(`SELECT count(*)::int n FROM parent_uploads WHERE display_name LIKE 'Signed enrollment%'`)).rows[0].n;
await pp.goto(`${PORTAL}/forms`); const dTxt = await pp.locator('main').first().innerText();
rec('C17 existing signed documents still listed', docs === 1 && /Signed enrollment contract/.test(dTxt), dTxt.replace(/\n+/g, ' | ').slice(0, 120)); await shot(pp, '14-parent-documents');
fs.writeFileSync('/tmp/e2e-part1.json', JSON.stringify({ results, wide, perStu }));
await b.close(); await db.end();
console.log(`\n${results.filter((r) => r.ok).length}/${results.length} passed`);
process.exit(results.every((r) => r.ok) ? 0 : 1);
