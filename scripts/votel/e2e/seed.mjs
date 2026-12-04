#!/usr/bin/env node
// Seeds the e2e database with SYNTHETIC fictional schools/families/parents (real scrypt hashes) and legacy history.
// usage: DATABASE_URL=... node --experimental-strip-types seed.mjs   (also creates the schema from real migrations)
import fs from 'node:fs'; import crypto from 'node:crypto'; import path from 'node:path'; import { execFileSync } from 'node:child_process'; import pg from 'pg';
import { hashPassword } from '../../../lib/auth/password.ts';
const URL_ = process.env.DATABASE_URL; if (!URL_) throw new Error('DATABASE_URL required');
// Remote provisioning (hosted STAGING only): needs STAGING_PROVISION=ack-isolated-staging, the host in STAGING_DB_HOST_ALLOWLIST AND containing STAGING_EXPECTED_PROJECT_REF.
const REMOTE = process.env.STAGING_PROVISION === 'ack-isolated-staging';
if (!/127\.0\.0\.1|localhost/.test(URL_)) {
  const host = new URL(URL_).hostname; const allow = (process.env.STAGING_DB_HOST_ALLOWLIST ?? '').split(',').map((x) => x.trim()).filter(Boolean); const ref = process.env.STAGING_EXPECTED_PROJECT_REF ?? '';
  if (!REMOTE || !allow.includes(host) || !ref || !(host.includes(ref) || URL_.includes('.' + ref + ':') || URL_.includes('.' + ref + '@'))) throw new Error('refusing: remote seed needs STAGING_PROVISION=ack-isolated-staging, host in STAGING_DB_HOST_ALLOWLIST and STAGING_EXPECTED_PROJECT_REF matching the connection');
}
const R = path.resolve(import.meta.dirname, '../../..'); const D = path.resolve(R, '../growth-suite-dashboards');
const psql = (f) => execFileSync('psql', [URL_, '-q', '-f', f], { stdio: ['ignore', 'ignore', 'ignore'] });
const c = new pg.Client({ connectionString: URL_.replace(/[?&]sslmode=[^&]*/, ''), ssl: URL_.includes('sslmode=require') ? { rejectUnauthorized: false } : undefined }); await c.connect();
if ((await c.query(`SELECT to_regclass('public.schools') r`)).rows[0].r === null) {
  psql(path.join(R, 'scripts/votel/e2e/core-schema.sql'));
  for (const f of fs.readdirSync(path.join(R, 'migrations')).sort()) psql(path.join(R, 'migrations', f));
  for (const f of fs.readdirSync(path.join(D, 'migrations')).sort()) psql(path.join(D, 'migrations', f));
  psql(path.join(R, 'docs/votel/proposed-migrations/votel_001_foundation.sql'));
}
const S1 = '11111111-1111-4111-8111-111111111111', S2 = '22222222-2222-4222-8222-222222222222';
const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const SS = process.env.STAGING_SEED_SECRET; // hosted staging: deterministic, secret-derived passwords (never stored in the repo)
const derive = (n) => 'Gs-' + crypto.createHmac('sha256', SS).update('pw:' + n).digest('base64url').slice(0, 18) + '!9';
const rnd = () => 'Gs-' + crypto.randomBytes(12).toString('base64url') + '!9';
const PW = REMOTE ? Object.fromEntries(['sarah', 'michael', 'coparent', 'other'].map((n) => [n, SS ? derive(n) : rnd()])) : { sarah: 'Sarah-Test-Pass-1!', michael: 'Michael-Test-Pass-2!', coparent: 'Pat-Test-Pass-3!', other: 'Other-School-Pass-4!' };
if (REMOTE) { // never truncate a database that holds anything but our own synthetic schools
  const foreign = (await c.query(`SELECT count(*)::int n FROM schools WHERE slug NOT IN ('maple','harbor')`)).rows[0].n;
  if (foreign) throw new Error(`refusing: database holds ${foreign} non-synthetic school(s)`);
  if (!SS && (!process.env.STAGING_CREDS_OUT || process.env.STAGING_CREDS_OUT.startsWith(R))) throw new Error('STAGING_CREDS_OUT must be a path OUTSIDE the repository');
}
await c.query(`TRUNCATE schools CASCADE`);
await c.query(`INSERT INTO schools (id,name,slug,ghl_location_id,require_staff_login) VALUES ($1,'Maple Grove Montessori (synthetic)','maple','LOC-MAPLE',true),($2,'Harbor Light Academy (synthetic)','harbor','LOC-HARBOR',true)`, [S1, S2]);
await c.query(`INSERT INTO school_branding (school_id,display_name,primary_color,primary_color_soft,primary_color_fg,support_email) VALUES ($1,'Maple Grove Montessori','#047857','#d1fae5','#064e3b','office@maple.example.invalid'),($2,'Harbor Light Academy','#1d4ed8','#dbeafe','#1e3a8a','office@harbor.example.invalid')`, [S1, S2]);
await c.query(`INSERT INTO families (id,school_id,display_name) VALUES ($1,$4,'Johnson Family'),($2,$4,'Smith Family'),($3,$5,'Rivera Family')`, [id(1), id(2), id(3), S1, S2]);
const ph = Object.fromEntries(await Promise.all(Object.entries(PW).map(async ([k, v]) => [k, await hashPassword(v)])));
await c.query(`INSERT INTO parents (id,family_id,school_id,is_primary,email,first_name,last_name,phone,password_hash,password_set_at) VALUES
  ($1,$5,$8,true,'sarah.johnson@example.invalid','Sarah','Johnson','555-0101',$9,now()),
  ($2,$5,$8,false,'pat.johnson@example.invalid','Pat','Johnson','555-0103',$10,now()),
  ($3,$6,$8,true,'michael.smith@example.invalid','Michael','Smith','555-0102',$11,now()),
  ($4,$7,$12,true,'dana.rivera@example.invalid','Dana','Rivera','555-0104',$13,now())`,
  [id(11), id(12), id(13), id(14), id(1), id(2), id(3), S1, ph.sarah, ph.coparent, ph.michael, S2, ph.other]);
await c.query(`INSERT INTO students (id,family_id,first_name,last_name,grade) VALUES ($1,$4,'Emma','Johnson','3'),($2,$4,'Lucas','Johnson','1'),($3,$5,'Noah','Smith','2'),($6,$7,'Ivy','Rivera','K')`, [id(21), id(22), id(23), id(1), id(2), id(24), id(3)]);
await c.query(`INSERT INTO enrollments (student_id,school_id,academic_year,status) SELECT s.id,f.school_id,'2026-27','enrolled' FROM students s JOIN families f ON f.id=s.family_id`);
await c.query(`UPDATE students s SET school_id=f.school_id FROM families f WHERE f.id=s.family_id`);
// standalone staff (magic-link login; migration 056): synthetic admins, one per school
await c.query(`INSERT INTO school_staff (school_id,email,name,role) VALUES ($1,'admin@maple.example.invalid','Maple Admin (synthetic)','admin'),($2,'admin@harbor.example.invalid','Harbor Admin (synthetic)','admin')`, [S1, S2]);
// Votel mappings: school->account, parent->contact (the family primary's contact is the write target), student->slot
await c.query(`INSERT INTO votel_school_accounts (school_id,votel_account_id) VALUES ($1,'30e29ef3-ec18-4f86-a520-1658744681bb'),($2,'99999999-9999-4999-8999-999999999999')`, [S1, S2]);
await c.query(`INSERT INTO votel_parent_contacts (parent_id,votel_contact_id) VALUES ($1,'8369e2c4-4f66-41c4-8f0f-98684d69815f'),($2,'8369e2c4-4f66-41c4-8f0f-98684d69815f'),($3,'60877106-693a-4e8e-873f-0f67d3a6db62')`, [id(11), id(12), id(13)]);
await c.query(`INSERT INTO votel_student_slots (student_id,slot) VALUES ($1,1),($2,2),($3,1),($4,1)`, [id(21), id(22), id(23), id(24)]);
// co-parent Pat is RESTRICTED to Emma only (blended-family rule)
await c.query(`INSERT INTO parent_student_assignments (school_id,parent_id,student_id) VALUES ($1,$2,$3)`, [S1, id(12), id(21)]);
// legacy HISTORY that must survive: a historical form + submission + a signed document
await c.query(`INSERT INTO portal_form_definitions (id,school_id,slug,display_name,category,per_student,field_schema) VALUES ($1,$2,'legacy-emergency','Emergency Card 2025-26 (historical)','medical',false,'[{"type":"text","key":"ec","label":"Emergency contact"}]'::jsonb)`, [id(31), S1]);
await c.query(`INSERT INTO portal_form_submissions (school_id,form_definition_id,family_id,parent_id,academic_year,responses) VALUES ($1,$2,$3,$4,'2025-26','{"ec":"Grace Johnson (historical answer)"}'::jsonb)`, [S1, id(31), id(1), id(11)]);
await c.query(`INSERT INTO parent_uploads (school_id,family_id,parent_id,display_name,original_filename,mime_type,size_bytes,contents) VALUES ($1,$2,$3,'Signed enrollment contract (synthetic)','contract.pdf','application/pdf',14,$4)`, [S1, id(1), id(11), Buffer.from('%PDF-synthetic\n')]);
const sum = (await c.query(`SELECT (SELECT count(*) FROM parents) p,(SELECT count(*) FROM students) s,(SELECT count(*) FROM portal_form_submissions) h`)).rows[0];
if (REMOTE) { await c.query(fs.readFileSync(path.join(R, 'docs/votel/proposed-migrations/votel_002_ghl_sync_backstop.sql'), 'utf8')); await c.query(`UPDATE schools SET sync_mode='off', require_staff_login=true`); }
fs.writeFileSync(REMOTE ? (SS ? '/dev/null' : process.env.STAGING_CREDS_OUT) : (process.env.E2E_CREDS_OUT || '/dev/null'), JSON.stringify({ PW: SS ? 'derived' : PW, ids: { S1, S2, sarah: id(11), coparent: id(12), michael: id(13), other: id(14), famJ: id(1), famS: id(2), emma: id(21), lucas: id(22) } }));
console.log('seeded', sum); await c.end(); if (REMOTE && !SS) fs.chmodSync(process.env.STAGING_CREDS_OUT, 0o600);
