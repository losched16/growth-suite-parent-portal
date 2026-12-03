// Legacy-page regression sweep + production-flag check. LOCAL disposable DB. Synthetic data.
//  - Two phases against the SAME ports (Next dev allows one instance per checkout): REG_MODE=on (Votel flags set), REG_MODE=off (flags unset, as production), then REG_MODE=compare.
//  - "OFF" servers run with the Votel flags unset (what production runs): every Votel route must 404 and every LEGACY page must behave
//    exactly as it does with the flags ON (same status, no new error text). Pages that need external services (GHL/Stripe) fail the same way in both.
import { createRequire } from 'node:module'; const require = createRequire('/home/user/growth-suite-parent-portal/');
const { chromium } = require('playwright'); import fs from 'node:fs'; import pg from 'pg';
const creds = JSON.parse(fs.readFileSync(process.env.E2E_CREDS, 'utf8'));
const db = new pg.Client({ connectionString: 'postgres://postgres@127.0.0.1:55432/votel_e2e' }); await db.connect();
const results = []; const rec = (n, ok, d = '') => { results.push({ n, ok, d }); console.log(ok ? 'PASS' : 'FAIL', n, d); };
const MODE = process.env.REG_MODE;
if (MODE === 'compare') {
  const on = JSON.parse(fs.readFileSync('/tmp/reg-on.json', 'utf8')), off = JSON.parse(fs.readFileSync('/tmp/reg-off.json', 'utf8'));
  const norm = (f) => f.replace(/^\/onboarding\/.+/, '/onboarding/<per-visit token>');
  const diff = (a, b) => Object.keys(a).filter((p) => a[p].status !== b[p].status || a[p].bad !== b[p].bad || norm(a[p].final) !== norm(b[p].final));
  const pd = diff(on.portal, off.portal), dd = diff(on.dash, off.dash);
  rec(`R1 ${Object.keys(on.portal).length} legacy parent pages: flags OFF behaves identically to flags ON (status, redirects, no new errors)`, pd.length === 0, JSON.stringify(pd.map((p) => [p, on.portal[p], off.portal[p]])));
  const pb = Object.keys(off.portal).filter((p) => off.portal[p].bad || off.portal[p].status >= 500);
  rec('R2 no legacy parent page errors (5xx / crash text) with flags off', pb.length === 0, pb.join(','));
  rec(`R5 ${Object.keys(on.dash).length} untouched legacy school dashboard pages: flags OFF identical to flags ON`, dd.length === 0, JSON.stringify(dd.map((p) => [p, on.dash[p], off.dash[p]])));
  const db_ = Object.keys(off.dash).filter((p) => off.dash[p].bad || off.dash[p].status >= 500);
  rec('R6 no legacy dashboard page crashes with flags off', db_.length === 0, db_.join(','));
  for (const r of off.checks) rec(r.n, r.ok, r.d);
  console.log('   statuses (OFF) portal:', JSON.stringify(Object.fromEntries(Object.entries(off.portal).map(([k, v]) => [k, v.status]))));
  console.log('   statuses (OFF) dash  :', JSON.stringify(Object.fromEntries(Object.entries(off.dash).map(([k, v]) => [k, v.status]))));
  fs.writeFileSync('/tmp/regression.json', JSON.stringify({ results, on, off }, null, 1));
  console.log(`\n${results.filter((r) => r.ok).length}/${results.length} passed`); await db.end(); process.exit(results.every((r) => r.ok) ? 0 : 1);
}
const b = await chromium.launch();
const PORTAL = 'http://localhost:3100', DASH = 'http://localhost:3200';
const PORTAL_PAGES = ['/home', '/forms', '/forms-v2', '/forms-v2/history', '/family', '/messages', '/attendance', '/billing', '/billing/payment-methods', '/billing/subscriptions', '/resources', '/help', '/notifications', '/settings', '/tuition', '/financial-aid', '/products', '/new-application'];
const DASH_PAGES = ['', '/families', '/forms', '/documents', '/enrollments', '/attendance-history', '/payments', '/resources', '/settings', '/staff-directory', '/roster-settings', '/notifications', '/menus', '/lunch-roster', '/gallery', '/dashboards', '/data-catalog', '/onboarding', '/family-hub-settings', '/teacher-forms', '/staff-requests', '/website-documents'];
const BAD = /Application error|Unhandled Runtime Error|Internal Server Error|TypeError|is not a function/i;
const sweep = async (page, base, paths) => { const out = {}; for (const p of paths) { const r = await page.goto(base + p, { waitUntil: 'domcontentloaded' }).catch(() => null); const t = r ? (await page.locator('body').innerText().catch(() => '')) : ''; out[p || '/'] = { status: r?.status() ?? 0, bad: BAD.test(t), final: new URL(page.url()).pathname }; } return out; };
const cookieHdr = async (p) => (await p.context().cookies()).map((c) => `${c.name}=${c.value}`).join('; ');
const parent = async () => { const c = await b.newContext(); const p = await c.newPage(); await p.goto(`${PORTAL}/login`); await p.fill('input[name=email]', 'sarah.johnson@example.invalid'); await p.getByRole('button', { name: 'Continue' }).click(); await p.waitForLoadState('networkidle'); await p.fill('input[type=password]', creds.PW.sarah); await p.locator('form button').last().click(); await p.waitForLoadState('networkidle'); return p; };
const staff = async (email) => { const c = await b.newContext(); const p = await c.newPage(); await p.goto(`${DASH}/staff`); await p.fill('input[name=email]', email); await p.getByRole('button', { name: /sign-in link/i }).click(); await p.waitForLoadState('networkidle'); const tok = (await db.query(`SELECT token FROM staff_login_tokens WHERE lower(email)=$1 AND used_at IS NULL ORDER BY created_at DESC LIMIT 1`, [email])).rows[0].token; await p.goto(`${DASH}/api/auth/staff/verify?token=${tok}`); await p.waitForLoadState('networkidle'); return p; };
const pp = await parent(), dp = await staff('admin@maple.example.invalid');
const out = { mode: MODE, portal: await sweep(pp, PORTAL, PORTAL_PAGES), dash: await sweep(dp, `${DASH}/school/LOC-MAPLE`, DASH_PAGES), checks: [] };
if (MODE === 'off') {
  const v = [await pp.goto(`${PORTAL}/forms-votel`), await pp.goto(`${PORTAL}/forms-votel/00000000-0000-4000-8000-0000000000f1`)];
  const sub = await fetch(`${PORTAL}/api/votel-forms/submit`, { method: 'POST', body: new FormData(), headers: { cookie: await cookieHdr(pp) } });
  out.checks.push({ n: 'R3 flags off: Votel parent routes are 404 (list, form, submit API)', ok: v.every((r) => r.status() === 404) && sub.status === 404, d: `${v.map((r) => r.status())} submit=${sub.status}` });
  const rc = await fetch(`${PORTAL}/api/cron/votel-reconcile`, { headers: { authorization: 'Bearer e2e-recon' } });
  out.checks.push({ n: 'R4 flags off: reconcile route is 404 (no Votel access at all)', ok: rc.status === 404, d: `status=${rc.status}` });
  const vf = await dp.goto(`${DASH}/school/LOC-MAPLE/votel-forms`);
  out.checks.push({ n: 'R7 flag off: the Votel Forms admin screen is 404', ok: vf.status() === 404, d: `status=${vf.status()}` });
  const mal = await fetch(`${DASH}/school/LOC-MAPLE/votel-forms`, { redirect: 'manual' });
  out.checks.push({ n: 'R8 flag off + anonymous: never the screen (redirect to sign-in)', ok: [307, 303, 404].includes(mal.status), d: `status=${mal.status}` });
}
fs.writeFileSync(`/tmp/reg-${MODE}.json`, JSON.stringify(out, null, 1)); console.log(`sweep ${MODE} done: ${Object.keys(out.portal).length} portal + ${Object.keys(out.dash).length} dashboard pages`);
await b.close(); await db.end();
