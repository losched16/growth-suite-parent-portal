// REAL-DATABASE tests. Runs the proposed migration and the actual SQL in lib/votel/pg-repo.ts against a
// disposable PostgreSQL database seeded with SYNTHETIC data. Skipped unless VOTEL_TEST_PG_ADMIN_URL is set.
//   VOTEL_TEST_PG_ADMIN_URL=postgres://postgres@127.0.0.1:55432/postgres npm run test:votel:db
// It creates and drops its own database; it never touches any other database.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import pg from 'pg';
import { hashPassword, verifyPassword } from '../../../auth/password.ts';
import { ID, NODES, WRITABLE, FakeVotel, lead } from '../fixtures.ts';
import type { VotelNode } from '../../types.ts';
import { syncSubmission, reconcileDue, type SyncDeps } from '../../sync.ts';
import { submitVotelForm, VotelSubmitError } from '../../submit.ts';
import { VotelAuthzError } from '../../authz.ts';

const ADMIN = process.env.VOTEL_TEST_PG_ADMIN_URL;
const skip = !ADMIN;
const ROOT = process.cwd();
const dbName = 'votel_t_' + crypto.randomBytes(4).toString('hex');
const here = import.meta.dirname;
const MIGRATION = fs.readFileSync(path.join(ROOT, 'docs/votel/proposed-migrations/votel_001_foundation.sql'), 'utf8');
const ROLLBACK = fs.readFileSync(path.join(ROOT, 'docs/votel/proposed-migrations/votel_001_rollback.sql'), 'utf8');
const CLEANUP = fs.readFileSync(path.join(ROOT, 'docs/votel/proposed-migrations/votel_001_rebuild_cleanup.sql'), 'utf8');
const BASELINE = fs.readFileSync(path.join(here, 'baseline-schema.sql'), 'utf8');

const U = {
  famC: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', parentC: 'c0000000-0000-4000-8000-00000000000c',
  stuC1: 'd4000000-0000-4000-8000-0000000000c1', contactC: 'cc000000-0000-4000-8000-0000000000cc', assignC: 'e0000000-0000-4000-8000-0000000000f4',
  histForm: 'f0000000-0000-4000-8000-000000000001',
};
const PW = { A: 'correct horse battery A', A2: 'co-parent pass 2222', B: 'family-b-passw0rd', C: 'school-two-pass-33' };
const claims = (parent: string, school: string, family: string) => ({ parent_id: parent, school_id: school, family_id: family });
const cA = claims(ID.parentA, ID.school, ID.famA), cA2 = claims(ID.parentA2, ID.school, ID.famA), cB = claims(ID.parentB, ID.school, ID.famB), cC = claims(U.parentC, ID.otherSchool, U.famC);

let admin: pg.Client; let q: pg.Client;       // admin (postgres db) and per-test-db client
let repo: typeof import('../../pg-repo.ts');
let dbmod: typeof import('@/lib/db');
let baselineSums: Record<string, string>;
const TABLES = ['schools', 'families', 'parents', 'students', 'parent_student_assignments', 'school_branding', 'parent_sessions', 'portal_form_definitions', 'portal_form_submissions', 'parent_uploads'];
const sums = async () => { const o: Record<string, string> = {}; for (const t of TABLES) o[t] = (await q.query(`SELECT md5(coalesce(string_agg(x::text,'|' ORDER BY x::text),'')) m, count(*)::int n FROM ${t} x`)).rows.map((r) => `${r.m}:${r.n}`)[0]; return o; };
const sql = async (text: string, p: unknown[] = []) => (await q.query(text, p)).rows;
const mk = (over: Partial<SyncDeps> & { votel: FakeVotel }): SyncDeps => ({ mapping: repo.pgMappingRepo, subs: repo.pgSubmissionRepo, ...over });
const goodAnswers = (extra: Record<string, string> = {}) => ({ n_s1a: 'Tree nuts', ...extra });
const idem = () => crypto.randomBytes(12).toString('hex');
const world = () => { const v = new FakeVotel(); v.leads.set(ID.contactA, lead(ID.contactA)); v.leads.set(ID.contactA2, lead(ID.contactA2, { custom_fields: {} })); v.leads.set(ID.contactB, lead(ID.contactB, { custom_fields: { custom_student_1_allergies: 'FAMILY-B-SECRET' } })); v.leads.set(U.contactC, lead(U.contactC)); return v; };

before(async () => {
  if (skip) return;
  admin = new pg.Client({ connectionString: ADMIN, ssl: { rejectUnauthorized: false } }); await admin.connect();
  await admin.query(`CREATE DATABASE ${dbName}`);
  const url = new URL(ADMIN!); url.pathname = '/' + dbName;
  process.env.DATABASE_URL = url.toString();
  q = new pg.Client({ connectionString: url.toString(), ssl: { rejectUnauthorized: false } }); await q.connect();
  await q.query(BASELINE);
  // ---- synthetic pre-existing data: two schools, three families, real scrypt hashes ----
  await q.query(`INSERT INTO schools (id,name,slug,ghl_location_id) VALUES ($1,'Synthetic School One','one','loc1'),($2,'Synthetic School Two','two','loc2')`, [ID.school, ID.otherSchool]);
  await q.query(`INSERT INTO school_branding (school_id,display_name,logo_url,primary_color) VALUES ($1,'One Montessori','https://example.invalid/1.png','#047857'),($2,'Two Academy','https://example.invalid/2.png','#1d4ed8')`, [ID.school, ID.otherSchool]);
  await q.query(`INSERT INTO families (id,school_id,display_name) VALUES ($1,$2,'Family A'),($3,$2,'Family B'),($4,$5,'Family C')`, [ID.famA, ID.school, ID.famB, U.famC, ID.otherSchool]);
  const ph = { A: await hashPassword(PW.A), A2: await hashPassword(PW.A2), B: await hashPassword(PW.B), C: await hashPassword(PW.C) };
  await q.query(`INSERT INTO parents (id,family_id,school_id,is_primary,email,first_name,last_name,password_hash,password_set_at) VALUES
    ($1,$5,$6,true,'a@example.invalid','Pat','Tester',$9,now()),($2,$5,$6,false,'a2@example.invalid','Casey','Tester',$10,now()),
    ($3,$7,$6,true,'b@example.invalid','Bo','Other',$11,now()),($4,$8,$12,true,'c@example.invalid','Cy','School2',$13,now())`,
    [ID.parentA, ID.parentA2, ID.parentB, U.parentC, ID.famA, ID.school, ID.famB, U.famC, ph.A, ph.A2, ph.B, ID.otherSchool, ph.C]);
  await q.query(`INSERT INTO students (id,family_id,first_name,last_name) VALUES ($1,$4,'Ann','Tester'),($2,$4,'Ben','Tester'),($3,$5,'Bea','Other'),($6,$7,'Cal','School2')`, [ID.stuA1, ID.stuA2, ID.stuB1, ID.famA, ID.famB, U.stuC1, U.famC]);
  // co-parent A2 is RESTRICTED to student A1 (blended-family rule)
  await q.query(`INSERT INTO parent_student_assignments (school_id,parent_id,student_id) VALUES ($1,$2,$3)`, [ID.school, ID.parentA2, ID.stuA1]);
  await q.query(`INSERT INTO portal_form_definitions (id,school_id,slug,display_name) VALUES ($1,$2,'legacy','Legacy Emergency Card')`, [U.histForm, ID.school]);
  await q.query(`INSERT INTO portal_form_submissions (school_id,form_definition_id,family_id,parent_id,student_id,responses) VALUES ($1,$2,$3,$4,$5,'{"allergies":"Peanuts (historical)"}')`, [ID.school, U.histForm, ID.famA, ID.parentA, ID.stuA1]);
  await q.query(`INSERT INTO parent_uploads (school_id,family_id,parent_id,student_id,display_name,original_filename,mime_type,size_bytes,contents) VALUES ($1,$2,$3,$4,'Signed enrollment (synthetic)','signed.pdf','application/pdf',12,$5)`, [ID.school, ID.famA, ID.parentA, ID.stuA1, Buffer.from('%PDF-synthetic')]);
  await q.query(`INSERT INTO parent_sessions (parent_id,school_id,expires_at) VALUES ($1,$2,now()+interval '1 day')`, [ID.parentA, ID.school]);
  baselineSums = await sums();
  repo = await import('../../pg-repo.ts');
  dbmod = await import('@/lib/db');
});
after(async () => {
  if (skip) return;
  try { await dbmod?.getPool().end(); } catch { /* ignore */ }
  await q?.end(); await admin?.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`); await admin?.end();
});
const T = (name: string, fn: () => Promise<void>) => test(name, { skip }, fn);

// ============================== migration ==============================
T('migration applies cleanly, twice (idempotent), and leaves every pre-existing table byte-identical', async () => {
  await q.query(MIGRATION); await q.query(MIGRATION);
  assert.deepEqual(await sums(), baselineSums);
  const t = (await sql(`SELECT table_name FROM information_schema.tables WHERE table_name LIKE 'votel_%' ORDER BY 1`)).map((r) => r.table_name);
  assert.deepEqual(t, ['votel_form_assignments', 'votel_form_imports', 'votel_forms', 'votel_parent_contacts', 'votel_school_accounts', 'votel_student_slots', 'votel_submission_files', 'votel_submissions']);
  const cols = (await sql(`SELECT column_name FROM information_schema.columns WHERE table_name='parents' ORDER BY 1`)).map((r) => r.column_name);
  assert.ok(!cols.some((c) => c.includes('votel')), 'parents table must not gain columns');
});

T('seed Votel mappings (accounts, parent contacts, slots, forms, imports, assignments)', async () => {
  await q.query(`INSERT INTO votel_school_accounts (school_id,votel_account_id) VALUES ($1,$3),($2,'99999999-9999-4999-8999-999999999999')`, [ID.school, ID.otherSchool, ID.account]);
  await q.query(`INSERT INTO votel_parent_contacts (parent_id,votel_contact_id) VALUES ($1,$4),($2,$5),($3,$6),($7,$8)`, [ID.parentA, ID.parentA2, ID.parentB, ID.contactA, ID.contactA2, ID.contactB, U.parentC, U.contactC]);
  await q.query(`INSERT INTO votel_student_slots (student_id,slot) VALUES ($1,1),($2,2),($3,1),($4,1)`, [ID.stuA1, ID.stuA2, ID.stuB1, U.stuC1]);
  const imp = `INSERT INTO votel_form_imports (school_id,votel_form_id,version,schema_hash,status,nodes,compat_report,writable_contact_fields,approved_at) VALUES ($1,$2,$3,$4,$5,$6::jsonb,'{"ok":true,"issues":[]}'::jsonb,$7,now())`;
  await q.query(imp, [ID.school, ID.formId, '1.1', 'h-1.1', 'approved', JSON.stringify(NODES), WRITABLE]);
  await q.query(imp, [ID.school, ID.formId, '1.2', 'h-1.2', 'pending_review', JSON.stringify(NODES), []]);
  await q.query(imp, [ID.school, ID.formId, '1.3', 'h-1.3', 'rejected', JSON.stringify(NODES), []]);
  await q.query(imp, [ID.otherSchool, ID.formId, '1.1', 'h-other', 'approved', JSON.stringify(NODES), WRITABLE]);
  const asg = `INSERT INTO votel_form_assignments (id,school_id,votel_form_id,version,status,family_id,student_id,academic_year) VALUES ($1,$2,$3,'1.1',$4,$5,$6,'2026-27')`;
  await q.query(asg, [ID.assignFamily, ID.school, ID.formId, 'published', null, null]);
  await q.query(asg, [ID.assignStu1, ID.school, ID.formId, 'published', ID.famA, ID.stuA1]);
  await q.query(asg, [ID.assignFamB, ID.school, ID.formId, 'published', ID.famB, null]);
  await q.query(asg, [U.assignC, ID.otherSchool, ID.formId, 'published', U.famC, null]);
  await q.query(`INSERT INTO votel_form_assignments (id,school_id,votel_form_id,version,status,academic_year) VALUES ('e0000000-0000-4000-8000-0000000000f9',$1,$2,'1.1','draft','2026-27')`, [ID.school, ID.formId]);
});

// ============================== pgMappingRepo ==============================
T('mapping repo: school→account, parent→contact, student slots (real SQL)', async () => {
  const m = repo.pgMappingRepo;
  assert.deepEqual(await m.getSchoolAccount(ID.school), { schoolId: ID.school, votelAccountId: ID.account });
  assert.notEqual((await m.getSchoolAccount(ID.otherSchool))!.votelAccountId, ID.account, 'schools map to different accounts');
  assert.equal(await m.getSchoolAccount('99999999-0000-4000-8000-000000000000'), null);
  const p = (await m.getParent(ID.parentA))!;
  assert.deepEqual([p.familyId, p.schoolId, p.isPrimary, p.votelContactId], [ID.famA, ID.school, true, ID.contactA]);
  assert.equal((await m.getParent(ID.parentA2))!.votelContactId, ID.contactA2);
  assert.equal((await m.getFamilyPrimary(ID.famA))!.parentId, ID.parentA);
  assert.equal((await m.getFamilyPrimary(ID.famB))!.votelContactId, ID.contactB);
  assert.deepEqual(await m.getStudent(ID.stuA2), { id: ID.stuA2, familyId: ID.famA, schoolId: ID.school, slot: 2 });
  assert.deepEqual((await m.listFamilyStudents(ID.famA)).map((s) => [s.id, s.slot]).sort(), [[ID.stuA1, 1], [ID.stuA2, 2]].sort());
  assert.equal(await m.getParent('99999999-0000-4000-8000-000000000001'), null);
});

T('mapping repo: inactive parents are invisible; unmapped parent has null contact', async () => {
  const m = repo.pgMappingRepo;
  await q.query(`UPDATE parents SET status='inactive' WHERE id=$1`, [ID.parentA2]);
  assert.equal(await m.getParent(ID.parentA2), null);
  await q.query(`UPDATE parents SET status='active' WHERE id=$1`, [ID.parentA2]);
  await q.query(`DELETE FROM votel_parent_contacts WHERE parent_id=$1`, [ID.parentA2]);
  assert.equal((await m.getParent(ID.parentA2))!.votelContactId, null);
  await q.query(`INSERT INTO votel_parent_contacts (parent_id,votel_contact_id) VALUES ($1,$2)`, [ID.parentA2, ID.contactA2]);
});

T('mapping repo: parent_student_assignments restriction is honoured (legacy rule reused)', async () => {
  const m = repo.pgMappingRepo;
  assert.equal(await m.parentMayAccessStudent(ID.parentA, ID.stuA2), true, 'unrestricted parent');
  assert.equal(await m.parentMayAccessStudent(ID.parentA2, ID.stuA1), true);
  assert.equal(await m.parentMayAccessStudent(ID.parentA2, ID.stuA2), false, 'restricted co-parent must not reach sibling');
});

T('form import + versioning: only the approved version of the caller\'s school resolves', async () => {
  const m = repo.pgMappingRepo;
  const ok = (await m.getApprovedImport(ID.school, ID.formId, '1.1'))!;
  assert.equal(ok.schemaHash, 'h-1.1'); assert.equal(ok.status, 'approved'); assert.deepEqual(ok.writableContactFields, WRITABLE);
  assert.equal(await m.getApprovedImport(ID.school, ID.formId, '1.2'), null, 'pending_review');
  assert.equal(await m.getApprovedImport(ID.school, ID.formId, '1.3'), null, 'rejected');
  assert.equal(await m.getApprovedImport(ID.school, ID.formId, '9.9'), null, 'unknown version');
  assert.equal((await m.getApprovedImport(ID.otherSchool, ID.formId, '1.1'))!.schemaHash, 'h-other', 'other school gets its OWN import');
  await assert.rejects(q.query(`INSERT INTO votel_form_imports (school_id,votel_form_id,version,schema_hash,nodes,compat_report) VALUES ($1,$2,'1.1','h-1.1','[]','{}')`, [ID.school, ID.formId]), /duplicate key/, 'same version+hash cannot be re-imported');
  await assert.rejects(q.query(`INSERT INTO votel_form_imports (school_id,votel_form_id,version,schema_hash,status,nodes,compat_report) VALUES ($1,$2,'2.0','x','bogus','[]','{}')`, [ID.school, ID.formId]), /check constraint/);
  // a later edit of the SAME version number with different content is a different import row (drift is not silently trusted)
  await q.query(`INSERT INTO votel_form_imports (school_id,votel_form_id,version,schema_hash,status,nodes,compat_report) VALUES ($1,$2,'1.1','h-1.1-edited','pending_review','[]','{}')`, [ID.school, ID.formId]);
  assert.equal((await m.getApprovedImport(ID.school, ID.formId, '1.1'))!.schemaHash, 'h-1.1', 'unapproved edit does not replace the approved schema');
});

T('assignments: lookup is exact and carries scope', async () => {
  const m = repo.pgMappingRepo;
  const a = (await m.getAssignment(ID.assignStu1))!;
  assert.deepEqual([a.schoolId, a.familyId, a.studentId, a.status, a.academicYear], [ID.school, ID.famA, ID.stuA1, 'published', '2026-27']);
  assert.equal((await m.getAssignment(U.assignC))!.schoolId, ID.otherSchool);
  assert.equal(await m.getAssignment('e0000000-0000-4000-8000-0000000000aa'), null);
  assert.equal((await m.getAssignment('e0000000-0000-4000-8000-0000000000f9'))!.status, 'draft');
});

// ============================== submissions ==============================
const wipe = () => q.query('TRUNCATE votel_submissions CASCADE');

T('submission: end-to-end persist → sync → verified (real DB, mocked Votel)', async () => {
  await wipe(); const v = world(); const deps = mk({ votel: v });
  const key = idem();
  const r = await submitVotelForm({ claims: cA, assignmentId: ID.assignStu1, studentId: ID.stuA1, idempotencyKey: key, answers: goodAnswers() }, deps);
  assert.equal(r.created, true); assert.equal(r.syncStatus, 'synced');
  const [row] = await sql(`SELECT * FROM votel_submissions`);
  assert.equal(row.sync_status, 'synced'); assert.ok(row.verified_at); assert.equal(row.parent_id, ID.parentA); assert.equal(row.student_id, ID.stuA1);
  assert.equal(row.answers.n_s1a, 'Tree nuts'); assert.equal(row.patch.contactId, ID.contactA);
  assert.deepEqual(v.writes.map((w) => [w.contactId, Object.keys(w.fields)]), [[ID.contactA, ['custom_student_1_allergies']]]);
  assert.equal(v.leads.get(ID.contactA)!.custom_fields.custom_student_2_allergies, 'None', 'sibling untouched');
});

T('idempotency: sequential duplicate returns stored outcome, no second row, no second write', async () => {
  await wipe(); const v = world(); const deps = mk({ votel: v }); const key = idem();
  const a = await submitVotelForm({ claims: cA, assignmentId: ID.assignStu1, studentId: ID.stuA1, idempotencyKey: key, answers: goodAnswers() }, deps);
  const b = await submitVotelForm({ claims: cA, assignmentId: ID.assignStu1, studentId: ID.stuA1, idempotencyKey: key, answers: goodAnswers({ n_s1a: 'DIFFERENT' }) }, deps);
  assert.equal(b.created, false); assert.equal(b.submissionId, a.submissionId); assert.equal(v.writes.length, 1);
  assert.equal((await sql(`SELECT count(*)::int n FROM votel_submissions`))[0].n, 1);
  assert.equal((await sql(`SELECT answers->>'n_s1a' a FROM votel_submissions`))[0].a, 'Tree nuts', 'first answer is kept');
});

T('idempotency: unique index also covers family-level (NULL student) submissions', async () => {
  await wipe(); const key = idem();
  const ins = () => q.query(`INSERT INTO votel_submissions (school_id,family_id,parent_id,student_id,assignment_id,votel_form_id,form_version,idempotency_key,answers) VALUES ($1,$2,$3,NULL,$4,$5,'1.1',$6,'{}')`, [ID.school, ID.famA, ID.parentA, ID.assignFamily, ID.formId, key]);
  await ins(); await assert.rejects(ins(), /uq_votel_submissions_idem/);
  await q.query(`INSERT INTO votel_submissions (school_id,family_id,parent_id,student_id,assignment_id,votel_form_id,form_version,idempotency_key,answers) VALUES ($1,$2,$3,$4,$5,$6,'1.1',$7,'{}')`, [ID.school, ID.famA, ID.parentA, ID.stuA1, ID.assignFamily, ID.formId, key]); // different student scope: allowed
});

T('concurrency: 12 simultaneous submits with one key → exactly one row and exactly one Votel write', async () => {
  await wipe(); const v = world(); const deps = mk({ votel: v }); const key = idem();
  const rs = await Promise.all(Array.from({ length: 12 }, () => submitVotelForm({ claims: cA, assignmentId: ID.assignStu1, studentId: ID.stuA1, idempotencyKey: key, answers: goodAnswers() }, deps)));
  assert.equal(rs.filter((r) => r.created).length, 1);
  assert.equal(new Set(rs.map((r) => r.submissionId)).size, 1);
  assert.equal(v.writes.length, 1, 'duplicate writes to the CRM');
  assert.equal((await sql(`SELECT count(*)::int n FROM votel_submissions`))[0].n, 1);
});

T('concurrency: 6 workers syncing the SAME pending row → compare-and-set lets one perform the write', async () => {
  await wipe(); const v = world(); const deps = mk({ votel: v });
  const { submission } = await repo.pgSubmissionRepo.insertIdempotent({ schoolId: ID.school, familyId: ID.famA, parentId: ID.parentA, studentId: ID.stuA1, assignmentId: ID.assignStu1, votelFormId: ID.formId, formVersion: '1.1', idempotencyKey: idem(), answers: { n_s1a: 'Fish' }, patch: { contactId: ID.contactA, fields: { custom_student_1_allergies: 'Fish' }, before: {} }, syncStatus: 'pending' });
  await Promise.all(Array.from({ length: 6 }, () => syncSubmission(submission.id, deps)));
  assert.equal(v.writes.length, 1);
  assert.equal((await sql(`SELECT sync_status s FROM votel_submissions`))[0].s, 'synced');
});

T('concurrency: different parents submitting at once do not interfere', async () => {
  await wipe(); const v = world(); const deps = mk({ votel: v });
  const [a, b] = await Promise.all([
    submitVotelForm({ claims: cA, assignmentId: ID.assignStu1, studentId: ID.stuA1, idempotencyKey: idem(), answers: goodAnswers({ n_s1a: 'A-peanut' }) }, deps),
    submitVotelForm({ claims: cB, assignmentId: ID.assignFamB, studentId: ID.stuB1, idempotencyKey: idem(), answers: goodAnswers({ n_s1a: 'B-milk' }) }, deps),
  ]);
  assert.equal(a.syncStatus, 'synced'); assert.equal(b.syncStatus, 'synced');
  assert.equal(v.leads.get(ID.contactA)!.custom_fields.custom_student_1_allergies, 'A-peanut');
  assert.equal(v.leads.get(ID.contactB)!.custom_fields.custom_student_1_allergies, 'B-milk');
});

T('status transitions: compare-and-set semantics and CHECK constraint', async () => {
  await wipe(); const s = repo.pgSubmissionRepo;
  const { submission } = await s.insertIdempotent({ schoolId: ID.school, familyId: ID.famA, parentId: ID.parentA, studentId: null, assignmentId: ID.assignFamily, votelFormId: ID.formId, formVersion: '1.1', idempotencyKey: idem(), answers: {}, patch: null, syncStatus: 'pending' });
  assert.equal(await s.transition(submission.id, ['failed'], 'in_flight'), false, 'wrong from-state must not move');
  assert.equal(await s.transition(submission.id, ['pending'], 'in_flight', { attempts: 1 }), true);
  assert.equal(await s.transition(submission.id, ['pending'], 'in_flight'), false, 'second claimant loses');
  const g = (await s.get(submission.id))!; assert.equal(g.syncStatus, 'in_flight'); assert.equal(g.attempts, 1);
  assert.equal(await s.transition('e0000000-0000-4000-8000-0000000000bb', ['pending'], 'in_flight'), false, 'unknown id');
  await assert.rejects(s.transition(submission.id, ['in_flight'], 'synced_maybe' as never), /check constraint/);
});

T('failed sync → backoff → retry succeeds (real timestamps, real listDue SQL)', async () => {
  await wipe(); const v = world(); v.mode = 'http500_not_applied'; const key = idem();
  const t0 = Date.now(); const deps = mk({ votel: v });
  const r = await submitVotelForm({ claims: cA, assignmentId: ID.assignStu1, studentId: ID.stuA1, idempotencyKey: key, answers: goodAnswers() }, deps);
  assert.equal(r.syncStatus, 'failed'); assert.notEqual(r.syncStatus, 'synced');
  const [row] = await sql(`SELECT sync_status,attempts,next_attempt_at,last_error FROM votel_submissions`);
  assert.equal(row.attempts, 1); assert.ok(new Date(row.next_attempt_at).getTime() > t0, 'backoff scheduled'); assert.ok(row.last_error);
  assert.equal((await reconcileDue(deps)).length, 0, 'not due yet');
  v.mode = 'ok';
  const later = mk({ votel: v, now: () => new Date(Date.now() + 10 * 60_000) });
  const out = await reconcileDue(later); assert.equal(out.length, 1); assert.equal(out[0].status, 'synced');
  assert.equal(v.leads.get(ID.contactA)!.custom_fields.custom_student_1_allergies, 'Tree nuts');
});

T('failed sync: exhausts attempts → failed_permanent; never reported synced', async () => {
  await wipe(); const v = world(); v.mode = 'http400'; let day = 0; const deps = mk({ votel: v, now: () => new Date(Date.now() + day * 86_400_000) });   // virtual clock, advanced a day per pass
  await submitVotelForm({ claims: cA, assignmentId: ID.assignStu1, studentId: ID.stuA1, idempotencyKey: idem(), answers: goodAnswers() }, deps);
  for (let i = 0; i < 8; i++) { day += 1; await reconcileDue(deps); }
  assert.equal(v.writes.length, 5, 'exactly MAX_ATTEMPTS write attempts, then it stops');
  const [row] = await sql(`SELECT sync_status s, attempts a FROM votel_submissions`);
  assert.equal(row.s, 'failed_permanent'); assert.ok(row.a <= 5);
});

T('ambiguous outcome (timeout after apply) → settled by read-back, not blindly re-written', async () => {
  await wipe(); const v = world(); v.mode = 'timeout_applied'; const deps = mk({ votel: v });
  const r = await submitVotelForm({ claims: cA, assignmentId: ID.assignStu1, studentId: ID.stuA1, idempotencyKey: idem(), answers: goodAnswers() }, deps);
  assert.ok(['unverified', 'synced'].includes(r.syncStatus));
  const out = await reconcileDue(mk({ votel: v, now: () => new Date(Date.now() + 2 * 3_600_000) }));
  assert.equal((await sql(`SELECT sync_status s FROM votel_submissions`))[0].s, 'synced');
  assert.equal(v.writes.length, 1, 'settled without a second write'); void out;
});

T('"200 but ignored" and sibling-clobbering CRM responses are never reported as synced', async () => {
  for (const mode of ['ok_but_ignored', 'clobber_siblings'] as const) {
    await wipe(); const v = world(); v.mode = mode;
    const r = await submitVotelForm({ claims: cA, assignmentId: ID.assignStu1, studentId: ID.stuA1, idempotencyKey: idem(), answers: goodAnswers() }, mk({ votel: v }));
    assert.notEqual(r.syncStatus, 'synced', mode);
    assert.notEqual((await sql(`SELECT sync_status s FROM votel_submissions`))[0].s, 'synced', mode);
  }
});

T('stale in_flight rows (worker died) are picked up by listDue', async () => {
  await wipe(); const v = world();
  const { submission } = await repo.pgSubmissionRepo.insertIdempotent({ schoolId: ID.school, familyId: ID.famA, parentId: ID.parentA, studentId: ID.stuA1, assignmentId: ID.assignStu1, votelFormId: ID.formId, formVersion: '1.1', idempotencyKey: idem(), answers: { n_s1a: 'Soy' }, patch: { contactId: ID.contactA, fields: { custom_student_1_allergies: 'Soy' }, before: {} }, syncStatus: 'pending' });
  await repo.pgSubmissionRepo.transition(submission.id, ['pending'], 'in_flight', { attempts: 1 });
  await q.query(`UPDATE votel_submissions SET updated_at = now() - interval '30 minutes'`);
  const due = await repo.pgSubmissionRepo.listDue(new Date(), new Date(Date.now() - 10 * 60_000), 10);
  assert.equal(due.length, 1);
  const out = await reconcileDue(mk({ votel: v })); assert.equal(out[0]?.status, 'synced');
});

T('REAL DB: stale parent submission becomes `conflict`, is not auto-retried, no write; clear is persisted + verified', async () => {
  await wipe(); const v = world(); const deps = mk({ votel: v });
  v.leads.get(ID.contactA)!.custom_fields.custom_student_1_allergies = 'Office update: Latex';
  const r = await submitVotelForm({ claims: cA, assignmentId: ID.assignStu1, studentId: ID.stuA1, idempotencyKey: idem(), answers: { n_s1a: 'Shellfish' }, base: { n_s1a: 'Peanuts' } }, deps);
  assert.equal(r.syncStatus, 'conflict');
  const [row] = await sql(`SELECT sync_status s, last_error e, patch FROM votel_submissions`);
  assert.equal(row.s, 'conflict'); assert.match(row.e, /^conflict_changed_since_submit:/);
  assert.deepEqual(row.patch.before, { custom_student_1_allergies: 'Peanuts' }, 'baseline = what the parent saw');
  assert.equal(v.writes.length, 0);
  const out = await reconcileDue(mk({ votel: v, now: () => new Date(Date.now() + 30 * 86_400_000) }));
  assert.equal(out.length, 0, 'reconciler never touches conflict rows'); assert.equal(v.writes.length, 0);
  // intentional clear, persisted and verified by read-back
  await wipe(); const v2 = world();
  const r2 = await submitVotelForm({ claims: cA, assignmentId: ID.assignStu1, studentId: ID.stuA1, idempotencyKey: idem(), answers: { n_s1a: '' }, base: { n_s1a: 'Peanuts' } }, mk({ votel: v2 }));
  assert.equal(r2.syncStatus, 'synced'); assert.equal(v2.leads.get(ID.contactA)!.custom_fields.custom_student_1_allergies, '');
  assert.deepEqual((await sql(`SELECT patch->'fields' f FROM votel_submissions`))[0].f, { custom_student_1_allergies: '' });
});

// ============================== isolation ==============================
T('cross-family: parent B cannot use family A\'s assignment, student, or contact; nothing persisted or written', async () => {
  await wipe(); const v = world(); const deps = mk({ votel: v });
  for (const [assignmentId, studentId] of [[ID.assignStu1, ID.stuA1], [ID.assignStu1, undefined], [ID.assignFamily, ID.stuA1], [ID.assignFamB, ID.stuA1]] as const) {
    await assert.rejects(submitVotelForm({ claims: cB, assignmentId, studentId, idempotencyKey: idem(), answers: goodAnswers() }, deps), VotelAuthzError);
  }
  assert.equal(v.writes.length, 0); assert.equal((await sql(`SELECT count(*)::int n FROM votel_submissions`))[0].n, 0);
  assert.equal(v.leads.get(ID.contactA)!.custom_fields.custom_student_1_allergies, 'Peanuts');
});

T('cross-school: school-two parent cannot use school-one assignments and vice-versa', async () => {
  await wipe(); const v = world(); const deps = mk({ votel: v });
  await assert.rejects(submitVotelForm({ claims: cC, assignmentId: ID.assignFamily, idempotencyKey: idem(), answers: goodAnswers() }, deps), VotelAuthzError);
  await assert.rejects(submitVotelForm({ claims: cA, assignmentId: U.assignC, idempotencyKey: idem(), answers: goodAnswers() }, deps), VotelAuthzError);
  // forged claims: school-two parent id presented with school-one school_id
  await assert.rejects(submitVotelForm({ claims: claims(U.parentC, ID.school, U.famC), assignmentId: ID.assignFamily, idempotencyKey: idem(), answers: goodAnswers() }, deps), VotelAuthzError);
  assert.equal(v.writes.length, 0); assert.equal((await sql(`SELECT count(*)::int n FROM votel_submissions`))[0].n, 0);
});

T('restricted co-parent: can submit for A1, cannot reach sibling A2 (real parent_student_assignments)', async () => {
  await wipe(); const v = world(); const deps = mk({ votel: v });
  await assert.rejects(submitVotelForm({ claims: cA2, assignmentId: ID.assignFamily, studentId: ID.stuA2, idempotencyKey: idem(), answers: goodAnswers() }, deps), VotelAuthzError);
  assert.equal(v.writes.length, 0);
  // co-parent writes go to the FAMILY PRIMARY's contact, slot 1 only
  const r = await submitVotelForm({ claims: cA2, assignmentId: ID.assignFamily, studentId: ID.stuA1, idempotencyKey: idem(), answers: goodAnswers({ n_s1a: 'Co-parent entry' }) }, deps);
  assert.equal(r.syncStatus, 'synced'); assert.equal(v.writes[0].contactId, ID.contactA);
});

T('tamper: browser-supplied contact/account ids and unmapped keys are rejected before any DB write', async () => {
  await wipe(); const v = world(); const deps = mk({ votel: v });
  for (const evil of ['contact_id', 'account_id', 'votel_contact_id', 'custom_student_2_allergies']) {
    await assert.rejects(submitVotelForm({ claims: cA, assignmentId: ID.assignStu1, studentId: ID.stuA1, idempotencyKey: idem(), answers: { ...goodAnswers(), [evil]: ID.contactB } }, deps), (e: unknown) => e instanceof VotelSubmitError && e.code === 'unknown_field');
  }
  // slot-2 answer node on a slot-1 student assignment: accepted by form, but must be dropped from the write
  const r = await submitVotelForm({ claims: cA, assignmentId: ID.assignStu1, studentId: ID.stuA1, idempotencyKey: idem(), answers: goodAnswers({ n_s2a: 'SIBLING-OVERWRITE' }) }, deps);
  assert.equal(r.syncStatus, 'synced'); assert.deepEqual(Object.keys(v.writes[0].fields), ['custom_student_1_allergies']);
  assert.equal(v.leads.get(ID.contactA)!.custom_fields.custom_student_2_allergies, 'None');
  assert.equal((await sql(`SELECT count(*)::int n FROM votel_submissions`))[0].n, 1);
});

// ============================== files (synthetic) ==============================
const pdfBytes = (n = 200, tag = 0) => { const b = new Uint8Array(n); b.set([0x25, 0x50, 0x44, 0x46]); b[10] = tag; return b; };
const FILE_NODES: VotelNode[] = [...NODES.filter((n) => n.type !== 'button'), { id: 'n_up', type: 'file_upload', label: 'Physician form', fileOptions: { accept: ['application/pdf'], maxSize: 2, maxFiles: 2, multiple: true } }, NODES.find((n) => n.type === 'button')!];
const ASG_FILES = 'e0000000-0000-4000-8000-0000000000e1', ASG_FILES_B = 'e0000000-0000-4000-8000-0000000000e2';
T('files: seed a v1.4 form with a file_upload node + assignments', async () => {
  await q.query(`INSERT INTO votel_form_imports (school_id,votel_form_id,version,schema_hash,status,nodes,compat_report,writable_contact_fields,approved_at) VALUES ($1,$2,'1.4','h-1.4','approved',$3::jsonb,'{"ok":true,"issues":[]}'::jsonb,$4,now())`, [ID.school, ID.formId, JSON.stringify(FILE_NODES), WRITABLE]);
  for (const [id, fam, stu] of [[ASG_FILES, ID.famA, ID.stuA1], [ASG_FILES_B, ID.famB, ID.stuB1]]) await q.query(`INSERT INTO votel_form_assignments (id,school_id,votel_form_id,version,status,family_id,student_id,academic_year) VALUES ($1,$2,$3,'1.4','published',$4,$5,'2026-27')`, [id, ID.school, ID.formId, fam, stu]);
});
const filesRepo = () => import('../../pg-repo.ts').then((m) => m.pgFileRepo);
T('files: stored with the submission in ONE transaction; bytes round-trip; metadata + sha256 recorded', async () => {
  await wipe(); const v = world(); const deps = mk({ votel: v });
  const bytes = pdfBytes(300, 7);
  const r = await submitVotelForm({ claims: cA, assignmentId: ASG_FILES, studentId: ID.stuA1, idempotencyKey: idem(), answers: goodAnswers(), files: { n_up: [{ name: '../phys form.pdf', type: 'application/pdf', bytes }] } }, deps);
  assert.equal(r.syncStatus, 'synced');
  const [f] = await sql(`SELECT * FROM votel_submission_files`);
  assert.equal(f.submission_id, r.submissionId); assert.equal(f.school_id, ID.school); assert.equal(f.field_key, 'n_up');
  assert.equal(f.original_filename, 'phys form.pdf'); assert.equal(f.size_bytes, 300); assert.equal(f.uploaded_by_parent_id, ID.parentA);
  assert.equal(crypto.createHash('sha256').update(Buffer.from(bytes)).digest('hex'), f.sha256); assert.deepEqual(new Uint8Array(f.contents), bytes);
  assert.deepEqual((await (await filesRepo()).listForSubmission(r.submissionId, ID.school)).map((m) => m.originalFilename), ['phys form.pdf']);
  assert.equal((await (await filesRepo()).listForSubmission(r.submissionId, ID.otherSchool)).length, 0, 'other school sees nothing');
});
T('files: duplicate retry and 8 concurrent submits store the file exactly once', async () => {
  await wipe(); const v = world(); const deps = mk({ votel: v }); const key = idem();
  const mkReq = () => submitVotelForm({ claims: cA, assignmentId: ASG_FILES, studentId: ID.stuA1, idempotencyKey: key, answers: goodAnswers(), files: { n_up: [{ name: 'a.pdf', type: 'application/pdf', bytes: pdfBytes() }] } }, deps);
  await Promise.all(Array.from({ length: 8 }, mkReq)); await mkReq();
  assert.equal((await sql(`SELECT count(*)::int n FROM votel_submission_files`))[0].n, 1);
  assert.equal((await sql(`SELECT count(*)::int n FROM votel_submissions`))[0].n, 1);
});
T('files: atomicity — if a file row cannot be stored, the submission row is rolled back too', async () => {
  await wipe(); const v = world(); const deps = mk({ votel: v });
  // size_bytes CHECK (<= 10 MiB) is the DB's own backstop; bypass the app validator by calling the repo directly
  const huge = new Uint8Array(10 * 1048576 + 1);
  await assert.rejects(repo.pgSubmissionRepo.insertIdempotent({ schoolId: ID.school, familyId: ID.famA, parentId: ID.parentA, studentId: ID.stuA1, assignmentId: ASG_FILES, votelFormId: ID.formId, formVersion: '1.4', idempotencyKey: idem(), answers: {}, patch: null, syncStatus: 'no_changes' }, [{ fieldKey: 'n_up', originalFilename: 'h.pdf', mimeType: 'application/pdf', sizeBytes: huge.byteLength, sha256: 'x', bytes: huge }]), /check constraint/);
  assert.equal((await sql(`SELECT count(*)::int n FROM votel_submissions`))[0].n, 0, 'no orphan submission'); void deps; void v;
});
T('files: invalid uploads (spoofed type, oversize vs block cap, too many) are rejected before anything is stored', async () => {
  await wipe(); const v = world(); const deps = mk({ votel: v });
  const go = (files: Record<string, { name: string; type: string; bytes: Uint8Array }[]>) => submitVotelForm({ claims: cA, assignmentId: ASG_FILES, studentId: ID.stuA1, idempotencyKey: idem(), answers: goodAnswers(), files }, deps);
  await assert.rejects(go({ n_up: [{ name: 'a.pdf', type: 'application/pdf', bytes: new TextEncoder().encode('<html>') }] }), VotelSubmitError);
  await assert.rejects(go({ n_up: [{ name: 'a.pdf', type: 'application/pdf', bytes: pdfBytes(3 * 1048576) }] }), VotelSubmitError);
  await assert.rejects(go({ n_up: [1, 2, 3].map((i) => ({ name: `${i}.pdf`, type: 'application/pdf', bytes: pdfBytes(100, i) })) }), VotelSubmitError);
  assert.equal((await sql(`SELECT count(*)::int n FROM votel_submission_files`))[0].n, 0); assert.equal((await sql(`SELECT count(*)::int n FROM votel_submissions`))[0].n, 0); assert.equal(v.writes.length, 0);
});
T('files: access control — owner family only; other family, other school, restricted co-parent and forged claims get nothing', async () => {
  await wipe(); const v = world(); const deps = mk({ votel: v }); const fr = await filesRepo();
  const rA = await submitVotelForm({ claims: cA, assignmentId: ASG_FILES, studentId: ID.stuA1, idempotencyKey: idem(), answers: goodAnswers(), files: { n_up: [{ name: 'a.pdf', type: 'application/pdf', bytes: pdfBytes(120, 1) }] } }, deps);
  const rB = await submitVotelForm({ claims: cB, assignmentId: ASG_FILES_B, studentId: ID.stuB1, idempotencyKey: idem(), answers: goodAnswers(), files: { n_up: [{ name: 'b.pdf', type: 'application/pdf', bytes: pdfBytes(130, 2) }] } }, deps);
  const idOf = async (sub: string) => (await sql(`SELECT id FROM votel_submission_files WHERE submission_id=$1`, [sub]))[0].id as string;
  const fA = await idOf(rA.submissionId), fB = await idOf(rB.submissionId);
  assert.equal((await fr.getForParent(fA, cA))!.originalFilename, 'a.pdf', 'owner');
  assert.equal((await fr.getForParent(fA, cA2))!.originalFilename, 'a.pdf', 'co-parent allowed for student A1 (her assigned child)');
  assert.equal(await fr.getForParent(fA, cB), null, 'other family');
  assert.equal(await fr.getForParent(fB, cA), null, 'other family (reverse)');
  assert.equal(await fr.getForParent(fA, cC), null, 'other school');
  assert.equal(await fr.getForParent('e0000000-0000-4000-8000-0000000000ee', cA), null, 'unknown id');
  // restricted co-parent (only A1) must NOT get a file attached to sibling A2
  await q.query(`INSERT INTO votel_form_assignments (id,school_id,votel_form_id,version,status,family_id,student_id,academic_year) VALUES ('e0000000-0000-4000-8000-0000000000e3',$1,$2,'1.4','published',$3,$4,'2026-27')`, [ID.school, ID.formId, ID.famA, ID.stuA2]);
  const rA2 = await submitVotelForm({ claims: cA, assignmentId: 'e0000000-0000-4000-8000-0000000000e3', studentId: ID.stuA2, idempotencyKey: idem(), answers: { n_s2a: 'x' }, files: { n_up: [{ name: 'sib.pdf', type: 'application/pdf', bytes: pdfBytes(140, 3) }] } }, deps);
  const fSib = await idOf(rA2.submissionId);
  assert.equal((await fr.getForParent(fSib, cA))!.originalFilename, 'sib.pdf'); assert.equal(await fr.getForParent(fSib, cA2), null, 'restricted co-parent cannot read sibling file');
});

T('parent form list: own family + all-family assignments only; approved imports only; statuses; restricted co-parent hides sibling', async () => {
  await wipe(); const v = world(); const deps = mk({ votel: v });
  const ids = async (c: typeof cA) => (await repo.listParentAssignments(c)).map((r) => r.assignmentId);
  const a = await ids(cA);
  assert.ok(a.includes(ID.assignFamily) && a.includes(ID.assignStu1), 'own + all-family');
  assert.ok(!a.includes(ID.assignFamB), 'other family\'s assignment hidden');
  assert.ok(!a.includes('e0000000-0000-4000-8000-0000000000f9'), 'draft hidden');
  assert.ok(!a.includes(U.assignC), 'other school hidden');
  assert.deepEqual((await ids(cC)).sort(), [U.assignC], 'school two sees only its own');
  assert.ok(!(await ids(cA2)).includes('e0000000-0000-4000-8000-0000000000e3'), 'restricted co-parent does not see the sibling (A2) assignment');
  assert.ok((await ids(cA2)).includes(ID.assignStu1), 'but sees their assigned child\'s');
  // unapproved version → hidden
  await q.query(`UPDATE votel_form_imports SET status='pending_review' WHERE school_id=$1 AND version='1.4'`, [ID.school]);
  assert.ok(!(await ids(cA)).includes(ASG_FILES)); await q.query(`UPDATE votel_form_imports SET status='approved' WHERE school_id=$1 AND version='1.4'`, [ID.school]);
  // status mapping follows the family's latest submission
  const st = async () => (await repo.listParentAssignments(cA)).find((r) => r.assignmentId === ID.assignStu1)!.status;
  assert.equal(await st(), 'todo');
  v.mode = 'http500_not_applied';
  await submitVotelForm({ claims: cA, assignmentId: ID.assignStu1, studentId: ID.stuA1, idempotencyKey: idem(), answers: goodAnswers() }, deps);
  assert.equal(await st(), 'processing', 'failed-but-retrying is shown as received, not as an error');
  await q.query(`UPDATE votel_submissions SET sync_status='failed_permanent'`); assert.equal(await st(), 'needs_attention');
  await q.query(`UPDATE votel_submissions SET sync_status='synced'`); assert.equal(await st(), 'completed');
  assert.equal((await repo.listParentAssignments(cB)).find((r) => r.assignmentId === ID.assignStu1), undefined, 'other family never sees A\'s status');
});

// ============================== preservation / rebuild / rollback ==============================
T('login preservation after migration: same parent UUIDs, scrypt hashes verify, sessions + branding intact', async () => {
  const rows = await sql(`SELECT id,password_hash FROM parents ORDER BY email`);
  const byId = Object.fromEntries(rows.map((r) => [r.id, r.password_hash]));
  assert.ok(await verifyPassword(PW.A, byId[ID.parentA])); assert.ok(await verifyPassword(PW.A2, byId[ID.parentA2]));
  assert.ok(await verifyPassword(PW.B, byId[ID.parentB])); assert.ok(await verifyPassword(PW.C, byId[U.parentC]));
  assert.equal(await verifyPassword('wrong', byId[ID.parentA]), false);
  assert.deepEqual(await sums(), baselineSums, 'no pre-existing table changed by anything the Votel flow did');
  assert.equal((await sql(`SELECT responses->>'allergies' a FROM portal_form_submissions`))[0].a, 'Peanuts (historical)');
  assert.equal((await sql(`SELECT convert_from(contents,'UTF8') c FROM parent_uploads`))[0].c, '%PDF-synthetic');
});

T('CRM-sync rebuild (delete + reinsert under same ids): Votel rows, mappings and signed docs SURVIVE', async () => {
  await wipe(); const v = world(); const deps = mk({ votel: v });
  await submitVotelForm({ claims: cA, assignmentId: ID.assignStu1, studentId: ID.stuA1, idempotencyKey: idem(), answers: goodAnswers() }, deps);
  const before = { subs: await sql(`SELECT id,sync_status FROM votel_submissions`), pc: await sql(`SELECT * FROM votel_parent_contacts ORDER BY 1`), slots: await sql(`SELECT * FROM votel_student_slots ORDER BY 1`), asg: await sql(`SELECT id FROM votel_form_assignments ORDER BY 1`), up: await sql(`SELECT id FROM parent_uploads`) };
  await q.query('BEGIN');
  // Snapshot exactly what the real sync snapshots/restores itself (DATA_PRESERVE) plus the graph tables it rebuilds.
  // Votel tables and parent_uploads are deliberately NOT snapshotted: they must survive on deferred FKs alone.
  for (const t of ['families', 'parents', 'students', 'parent_student_assignments', 'portal_form_submissions', 'parent_sessions']) await q.query(`CREATE TEMP TABLE _snap_${t} ON COMMIT DROP AS SELECT * FROM ${t}`);
  await q.query(`DELETE FROM parent_student_assignments`); await q.query(`DELETE FROM students`); await q.query(`DELETE FROM parents`); await q.query(`DELETE FROM families`);
  await q.query(`INSERT INTO families SELECT * FROM _snap_families`); await q.query(`INSERT INTO parents SELECT * FROM _snap_parents`);
  await q.query(`INSERT INTO students SELECT * FROM _snap_students`); await q.query(`INSERT INTO parent_student_assignments SELECT * FROM _snap_parent_student_assignments`);
  await q.query(`INSERT INTO portal_form_submissions SELECT * FROM _snap_portal_form_submissions`); await q.query(`INSERT INTO parent_sessions SELECT * FROM _snap_parent_sessions`);
  await q.query('COMMIT');
  assert.deepEqual(await sql(`SELECT id,sync_status FROM votel_submissions`), before.subs);
  assert.deepEqual(await sql(`SELECT * FROM votel_parent_contacts ORDER BY 1`), before.pc, 'parent→contact mapping survived');
  assert.deepEqual(await sql(`SELECT * FROM votel_student_slots ORDER BY 1`), before.slots);
  assert.deepEqual(await sql(`SELECT id FROM votel_form_assignments ORDER BY 1`), before.asg);
  assert.deepEqual(await sql(`SELECT id FROM parent_uploads`), before.up);
  assert.equal((await repo.pgMappingRepo.getParent(ID.parentA))!.votelContactId, ID.contactA);
});

T('CRM-sync rebuild: a family that genuinely LEAVES the CRM blocks COMMIT until the cleanup SQL runs (documented requirement)', async () => {
  await wipe(); const v = world(); const deps = mk({ votel: v });
  await submitVotelForm({ claims: cB, assignmentId: ID.assignFamB, studentId: ID.stuB1, idempotencyKey: idem(), answers: goodAnswers() }, deps);
  const drop = async () => { await q.query(`DELETE FROM parent_student_assignments WHERE parent_id=$1`, [ID.parentB]); await q.query(`DELETE FROM parent_uploads WHERE family_id=$1`, [ID.famB]); await q.query(`DELETE FROM students WHERE family_id=$1`, [ID.famB]); await q.query(`DELETE FROM parents WHERE family_id=$1`, [ID.famB]); await q.query(`DELETE FROM families WHERE id=$1`, [ID.famB]); };
  await q.query('BEGIN'); await drop();
  await assert.rejects(q.query('COMMIT'), /violates foreign key constraint/);
  await q.query('ROLLBACK');
  assert.equal((await sql(`SELECT count(*)::int n FROM families WHERE id=$1`, [ID.famB]))[0].n, 1, 'failed commit rolled everything back');
  await q.query('BEGIN'); await drop();
  const cleanup = CLEANUP.split(/;\s*\n/).map((s) => s.replace(/^--.*$/gm, '').trim()).filter(Boolean);
  assert.equal(cleanup.length, 5, 'cleanup file has exactly the five documented statements');
  for (const stmt of cleanup) await q.query(stmt, stmt.includes("$1") ? [ID.school] : []);
  await q.query('COMMIT');
  assert.equal((await sql(`SELECT count(*)::int n FROM votel_submissions WHERE family_id=$1`, [ID.famB]))[0].n, 0);
  assert.equal((await sql(`SELECT count(*)::int n FROM votel_parent_contacts WHERE parent_id=$1`, [ID.parentB]))[0].n, 0);
  assert.equal((await sql(`SELECT count(*)::int n FROM votel_submissions`))[0].n, 0);
  // restore Family B so later tests / baseline comparisons stay meaningful
  await q.query(`INSERT INTO families (id,school_id,display_name) VALUES ($1,$2,'Family B')`, [ID.famB, ID.school]);
  await q.query(`INSERT INTO parents (id,family_id,school_id,is_primary,email,first_name,last_name,password_hash,password_set_at) VALUES ($1,$2,$3,true,'b@example.invalid','Bo','Other',$4,now())`, [ID.parentB, ID.famB, ID.school, await hashPassword(PW.B)]);
  await q.query(`INSERT INTO students (id,family_id,first_name,last_name) VALUES ($1,$2,'Bea','Other')`, [ID.stuB1, ID.famB]);
  await q.query(`INSERT INTO votel_parent_contacts (parent_id,votel_contact_id) VALUES ($1,$2)`, [ID.parentB, ID.contactB]);
  await q.query(`INSERT INTO votel_student_slots (student_id,slot) VALUES ($1,1) ON CONFLICT DO NOTHING`, [ID.stuB1]);
});

T('rollback: removes only Votel objects; every pre-existing table is byte-identical to before migration; re-apply works', async () => {
  await q.query(`DELETE FROM parents WHERE id=$1`, ['00000000-0000-0000-0000-000000000000']);
  const pre = await sums();
  // sums changed from baselineSums only because the family-B drop/restore test regenerated its rows with fresh hash salts
  await q.query(ROLLBACK);
  const gone = (await sql(`SELECT table_name FROM information_schema.tables WHERE table_name LIKE 'votel_%'`));
  assert.equal(gone.length, 0, 'all Votel tables removed');
  const after = await sums();
  for (const t of TABLES) assert.equal(after[t], pre[t], `${t} changed by rollback`);
  for (const t of ['schools', 'school_branding', 'portal_form_definitions', 'portal_form_submissions', 'parent_uploads', 'parent_sessions']) assert.equal(after[t], baselineSums[t], `${t} differs from original baseline`);
  await q.query(MIGRATION);
  assert.equal((await sql(`SELECT count(*)::int n FROM information_schema.tables WHERE table_name LIKE 'votel_%'`))[0].n, 8);
});

// ============================== votel_002 backstop: expanded matrix (REAL DB, disposable) ==============================
T('votel_002 matrix: both migrations installed; Votel schools cannot enable sync; legacy + unrelated settings unaffected; data/hashes identical; reversible; idempotent', async () => {
  const B002 = fs.readFileSync(path.join(ROOT, 'docs/votel/proposed-migrations/votel_002_ghl_sync_backstop.sql'), 'utf8');
  const R002 = fs.readFileSync(path.join(ROOT, 'docs/votel/proposed-migrations/votel_002_rollback.sql'), 'utf8');
  await wipe();
  assert.equal((await sql(`SELECT count(*)::int n FROM pg_tables WHERE tablename='votel_school_accounts'`))[0].n, 1, 'votel_001 is installed');
  const SV = ID.school, SL = ID.otherSchool;       // SV: has a votel_school_accounts row (a Votel school); SL: legacy
  const hashes = async () => (await sql(`SELECT md5(string_agg(id::text||coalesce(password_hash,''), '|' ORDER BY id)) m FROM parents`))[0].m;
  const everything = async () => JSON.stringify([await sums(), await hashes()]);
  const before = await everything();
  await q.query(`UPDATE schools SET sync_mode='snapshot' WHERE id IN ($1,$2)`, [SV, SL]);   // pre-existing (mis)configuration: must not block unrelated edits
  await q.query(`DELETE FROM votel_school_accounts WHERE school_id=$1`, [SV]);
  await q.query(`INSERT INTO votel_school_accounts (school_id, votel_account_id) VALUES ($1, gen_random_uuid())`, [SV]);   // SV is a Votel school (inserted BEFORE 002, as in a real rollout)
  await q.query(`UPDATE schools SET name = name || ' (touched while snapshot)' WHERE id=$1`, [SV]);   // trigger-free until installed
  await q.query(`UPDATE schools SET name = replace(name,' (touched while snapshot)','') WHERE id=$1`, [SV]);

  await q.query(B002); await q.query(B002);                       // installs; re-applying is idempotent
  assert.equal(await everything(), before, 'installing the triggers changes no row, hash or relationship');

  // Votel school cannot enable legacy sync
  await q.query(`UPDATE schools SET sync_mode='off' WHERE id=$1`, [SV]);
  for (const mode of ['snapshot', 'attributes_only']) await assert.rejects(() => q.query(`UPDATE schools SET sync_mode=$2 WHERE id=$1`, [SV, mode]), /must stay off/);
  assert.equal((await sql(`SELECT sync_mode m FROM schools WHERE id=$1`, [SV]))[0].m, 'off');
  // a school can't be registered for Votel while its sync is on
  await assert.rejects(() => q.query(`INSERT INTO votel_school_accounts (school_id, votel_account_id) VALUES ($1,gen_random_uuid())`, [SL]), /sync_mode = off/);
  // legacy school is unaffected: any mode change is fine
  for (const mode of ['off', 'attributes_only', 'snapshot']) await q.query(`UPDATE schools SET sync_mode=$2 WHERE id=$1`, [SL, mode]);
  // a Votel school that is (mis)configured with sync on can still have UNRELATED columns edited (trigger fires only on sync_mode)
  // -> covered above by the rename while sync_mode='snapshot' before install; after install it is 'off'.
  // unrelated settings on a Votel school and on all schools: allowed (triggers fire only on sync_mode)
  await q.query(`UPDATE schools SET name = name || ' (renamed)'`);
  await q.query(`UPDATE schools SET name = replace(name,' (renamed)','')`);
  await q.query(`UPDATE schools SET sync_mode='off' WHERE id=$1`, [SV]);                    // off -> off is a no-op
  await q.query(`UPDATE school_branding SET primary_color='#000000' WHERE school_id=$1`, [SV]);
  await q.query(`UPDATE school_branding SET primary_color='#047857' WHERE school_id=$1`, [SV]);
  // reversible, touching nothing
  await q.query(R002); await q.query(R002);
  assert.equal((await sql(`SELECT count(*)::int n FROM pg_trigger WHERE tgname LIKE 'votel\\_%'`))[0].n, 0);
  assert.equal((await sql(`SELECT count(*)::int n FROM pg_proc WHERE proname LIKE 'votel\\_%ghl\\_sync%'`))[0].n, 0);
  await q.query(`UPDATE schools SET sync_mode='snapshot' WHERE id=$1`, [SV]);                // allowed again after rollback
  await q.query(`UPDATE schools SET sync_mode='off' WHERE id=$1`, [SV]);
  assert.equal(await hashes(), JSON.parse(before)[1], 'password hashes identical after install + rollback');
});
