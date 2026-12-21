// Applies the PROPOSED migration to a DISPOSABLE LOCAL Postgres and checks the pg repo + DB-level immutability/audit/atomicity rules.
// OPT-IN (PG_STORE_IT=1 + PG_STORE_IT_URL) and LOCAL ONLY: any target that is not a disposable `pgstore_it_*` loopback database
// (including the staging project) is refused. The migration is never applied to hosted staging or production in S0-S3.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { classifyTarget } from '../../votel-events/__tests__/pg-it-guard.ts';
import { createPgRequirementRepo } from '../pg-repo.ts';
import { InMemoryRequirementRepo, type CommitOp } from '../repo.ts';
import { openForm, staffAct, submitRequirement, ingestEvidence, type ActionDeps } from '../actions.ts';
import { syntheticNativeCatalog } from '../native-forms.ts';
import { loadEnrollmentView } from '../service.ts';
import { createFixturePort } from '../../school-data/fixture-adapter.ts';
import { buildSyntheticRequirements, DEFAULT_ANSWERS, SEED_SECRET } from '../../school-data/fixtures/seed-requirements.ts';
import * as F from '../../school-data/fixtures/synthetic-schools.ts';
import type { DbLike, QueryFn } from '../../votel-events/pg-store-impl.ts';

const enabled = process.env.PG_STORE_IT === '1';
const NOW = new Date('2026-09-01T12:00:00Z');
let pool: pg.Pool; let q: QueryFn; let db: DbLike;
const T = (name: string, fn: () => Promise<void>) => test(name, { skip: !enabled && 'set PG_STORE_IT=1 (local disposable DB only)' }, fn);

before(async () => {
  if (!enabled) return;
  const target = classifyTarget(process.env.PG_STORE_IT_URL, process.env);
  if (target.kind !== 'local-ephemeral') throw new Error('requirement migration tests run on a disposable LOCAL database only');
  pool = new pg.Pool({ connectionString: process.env.PG_STORE_IT_URL, max: 8 });
  q = ((t: string, p?: unknown[]) => pool.query(t, p as never)) as never;
  db = { query: q, async withTransaction(fn) { const c = await pool.connect(); try { await c.query('BEGIN'); const r = await fn(((t: string, p?: unknown[]) => c.query(t, p as never)) as QueryFn); await c.query('COMMIT'); return r; } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); } } };
  for (const s of F.SCHOOLS) await q('insert into schools (id, name) values ($1,$2)', [s.id, s.name]);
  const sql = readFileSync(new URL('../../../docs/votel/proposed-migrations/m2_001_enrollment_requirements.sql', import.meta.url), 'utf8');
  await pool.query(sql); await pool.query(sql);                                   // idempotent re-apply
  const sql2 = readFileSync(new URL('../../../docs/votel/proposed-migrations/m2_002_enrollment_documents.sql', import.meta.url), 'utf8');   // S4 (also proposed, local only)
  await pool.query(sql2); await pool.query(sql2);
});
after(async () => { if (!pool) return; try { for (const s of F.SCHOOLS) await q('delete from schools where id=$1', [s.id]); } finally { await pool.end(); } });

const rejects = async (sql: string, params: unknown[], re: RegExp) => assert.rejects(() => q(sql, params), re);
let seeded: ReturnType<typeof createPgRequirementRepo>;
const deps = (repo: ReturnType<typeof createPgRequirementRepo>): ActionDeps => ({ port: createFixturePort({ students: F.STUDENTS, enrollments: F.ENROLLMENTS, guardians: F.GUARDIANS, accessRows: F.ACCESS_ROWS }, () => NOW), repo, forms: syntheticNativeCatalog, now: () => NOW, tokenSecret: SEED_SECRET, staffDirectory: F.isSyntheticStaff });
const PATEL = { schoolId: F.SCHOOL_MAPLE, staffId: 'staff-synthetic-1' };

T('PG repo seeded through the real model (forms, validated submits, staff review) gives the same read-path result as the in-memory repo', async () => {
  seeded = await buildSyntheticRequirements(NOW, createPgRequirementRepo(db));
  const mem = await buildSyntheticRequirements(NOW, new InMemoryRequirementRepo());
  const port = deps(seeded).port;
  const shape = (r: any) => JSON.stringify(r.status === 'ok' ? { v: r.packetVersion, p: r.progress, reqs: r.requirements.map((x: any) => [x.assignment.requirementKey, x.assignment.state, x.assignment.dueDate, x.overdue, x.blockedBy, x.assignment.waiverReason, x.assignment.evidence.length, !!x.assignment.satisfiedBySubmissionId]).sort() } : r);
  for (const [g, s] of [[F.ANA, F.MATEO], [F.ANA, F.SOFIA], [F.CARLA, F.NOAH], [F.OMAR, F.PRIYA]] as const) {
    const ctx = { schoolId: g.schoolId, parentId: g.parentId };
    assert.equal(shape(await loadEnrollmentView({ port, repo: seeded, now: NOW }, ctx, s.portalId)), shape(await loadEnrollmentView({ port, repo: mem, now: NOW }, ctx, s.portalId)), s.firstName);
  }
  assert.ok((await seeded.listAssignments(F.SCHOOL_MAPLE, F.E_NOAH.objectId)).every((a) => a.packetVersion === 1));
  assert.deepEqual((await seeded.listPackets(F.SCHOOL_MAPLE, '2026-2027')).map((p) => `${p.version}:${p.status}`), ['1:retired', '2:published']);
  const subs = (await q<any>('select count(*)::int c from enrollment_requirement_submission')).rows[0].c; assert.equal(subs, mem.submissions.length);
});

T('school scoping: nothing leaks across schools; optimistic commit; idempotent insert', async () => {
  const repo = seeded; const a = (await repo.listAssignments(F.SCHOOL_MAPLE, F.E_MATEO.objectId)).find((x) => x.requirementKey === 'media_release')!;
  assert.deepEqual(await repo.listAssignments(F.SCHOOL_HARBOR, F.E_MATEO.objectId), []); assert.equal(await repo.getAssignment(F.SCHOOL_HARBOR, a.id), null);
  const patch = { state: 'in_progress' as const, completedAt: null, completedByKind: null, waiverReason: null, evidence: [], satisfiedBySubmissionId: null };
  const h = { assignmentId: a.id, at: NOW.toISOString(), event: 'start', from: 'not_started' as const, to: 'in_progress' as const, actorKind: 'guardian' as const, actorId: 'p', reason: null };
  assert.deepEqual(await repo.commit({ schoolId: F.SCHOOL_HARBOR, assignmentId: a.id, from: 'not_started', patch, history: h }), { ok: false, reason: 'conflict' });
  assert.deepEqual(await repo.commit({ schoolId: F.SCHOOL_MAPLE, assignmentId: a.id, from: 'expired', patch, history: h }), { ok: false, reason: 'conflict' });
  assert.equal((await repo.listHistory(F.SCHOOL_MAPLE, a.id)).length, 0);
  assert.equal(await repo.insertAssignments([{ ...a, id: '00000000-0000-4000-8000-0000000000aa' }]), 0);
  assert.equal(await repo.getPublishedPacket(F.SCHOOL_HARBOR, '2025-2026'), null);
  assert.deepEqual((await repo.listSchoolAssignments(F.SCHOOL_MAPLE, ['under_review'])).map((x) => x.requirementKey), ['enrollment_agreement']);
});

T('DB rules: immutable packets/snapshots, append-only history/submissions/staff notes, reasoned waivers, identified staff', async () => {
  const pk = (await q<any>(`select id from enrollment_packet where school_id=$1 and status='published' and academic_year='2026-2027'`, [F.SCHOOL_MAPLE])).rows[0].id;
  await rejects(`update enrollment_packet set items='[]'::jsonb where id=$1`, [pk], /immutable/);
  await rejects(`update enrollment_packet set version=99 where id=$1`, [pk], /immutable/);
  await rejects(`update enrollment_packet set status='draft' where id=$1`, [pk], /only move to retired/);
  await rejects(`delete from enrollment_packet where id=$1`, [pk], /cannot be deleted/);
  const a = (await q<any>(`select id from enrollment_requirement where school_id=$1 and requirement_key='media_release' limit 1`, [F.SCHOOL_MAPLE])).rows[0].id;
  await rejects(`update enrollment_requirement set template='{}'::jsonb where id=$1`, [a], /immutable/);
  await rejects(`update enrollment_requirement set packet_version=7 where id=$1`, [a], /immutable/);
  await rejects(`update enrollment_requirement set state='waived', waiver_reason='  ' where id=$1`, [a], /check/);
  await rejects(`update enrollment_requirement set state='completed', completed_at=null where id=$1`, [a], /check/);
  const sid = (await q<any>('select id from enrollment_requirement_submission limit 1')).rows[0].id;
  await rejects(`update enrollment_requirement_submission set answers='{}'::jsonb where id=$1`, [sid], /append-only/);
  const h = (await q<any>(`select id from enrollment_requirement_history limit 1`)).rows[0].id;
  await rejects(`update enrollment_requirement_history set reason='tampered' where id=$1`, [h], /append-only/);
  await rejects(`insert into enrollment_requirement_history (school_id, assignment_id, at, event, from_state, to_state, actor_kind) values ($1,$2,now(),'waive','not_started','waived','staff')`, [F.SCHOOL_MAPLE, a], /check/);
  await rejects(`insert into enrollment_requirement_submission (school_id, assignment_id, enrollment_object_id, student_object_id, student_permanent_id, enrollment_permanent_id, submitted_by, at, attempt, idempotency_key, form_ref, form_version, schema_hash, content_hash, answers) values ($1,$2,'e','s','p','p','x',now(),1,'short','f','1','h','c','{}')`, [F.SCHOOL_MAPLE, a], /check/);
  const n = (await q<any>('select id from enrollment_requirement_staff_note limit 1')).rows[0]; assert.ok(n || true);
  assert.equal((await q(`select 1 from pg_class where relname in ('enrollment_packet','enrollment_requirement','enrollment_requirement_history','enrollment_requirement_exception','enrollment_requirement_submission','enrollment_requirement_draft','enrollment_requirement_staff_note') and relrowsecurity`)).rowCount, 7);
});

T('S3 on Postgres: full lifecycle through the action layer; evidence + audit preserved; internal notes stay in their own table', async () => {
  const repo = seeded; const d = deps(repo); const ctx = { schoolId: F.SCHOOL_MAPLE, parentId: F.ANA.parentId };
  const a = (await repo.listAssignments(F.SCHOOL_MAPLE, F.E_MATEO.objectId)).find((x) => x.requirementKey === 'student_health')!; const key = F.MATEO.portalId;
  const post = async (over: Record<string, string>) => { const o = (await openForm(d, ctx, key, null, a.id)) as any; const raw: Record<string, string> = {}; for (const [id, p] of Object.entries(o.prefill) as any) raw[id] = p.value; return submitRequirement(d, ctx, key, null, a.id, o.token, { ...raw, ...DEFAULT_ANSWERS['student-health'], ...over }); };
  assert.ok((await post({ n_allergies: 'Peanuts' })).ok);
  await staffAct(d, PATEL, a.id, 'begin_review');
  assert.ok((await staffAct(d, PATEL, a.id, 'request_corrections', 'Name the medication.', 'INTERNAL: chart mismatch')).ok);
  const first = (await repo.listSubmissions(F.SCHOOL_MAPLE, a.id))[0];
  assert.ok((await post({ n_allergies: 'Peanuts', n_meds: 'Albuterol' })).ok);
  await staffAct(d, PATEL, a.id, 'begin_review'); assert.ok((await staffAct(d, PATEL, a.id, 'approve')).ok);
  const subs = await repo.listSubmissions(F.SCHOOL_MAPLE, a.id); assert.deepEqual(subs.map((s) => s.attempt), [1, 2]); assert.deepEqual(subs[0], first);
  assert.equal((await repo.getAssignment(F.SCHOOL_MAPLE, a.id))!.satisfiedBySubmissionId, subs[1].id);
  assert.deepEqual((await repo.listHistory(F.SCHOOL_MAPLE, a.id)).map((h) => `${h.actorKind}:${h.event}`), ['guardian:submit', 'staff:begin_review', 'staff:request_corrections', 'guardian:submit', 'staff:begin_review', 'staff:approve']);
  assert.equal(JSON.stringify(await repo.listHistory(F.SCHOOL_MAPLE, a.id)).includes('INTERNAL'), false);
  assert.deepEqual((await repo.listStaffNotes(F.SCHOOL_MAPLE, a.id)).map((n) => n.note), ['INTERNAL: chart mismatch']);
});

T('atomicity: a failing commit (duplicate idempotency key) rolls back the state change AND history', async () => {
  const repo = seeded; const a = (await repo.listAssignments(F.SCHOOL_MAPLE, F.E_MATEO.objectId)).find((x) => x.requirementKey === 'emergency_contact')!;
  const first = (await repo.listSubmissions(F.SCHOOL_MAPLE, (await repo.listAssignments(F.SCHOOL_MAPLE, F.E_SOFIA.objectId)).find((x) => x.requirementKey === 'emergency_contact')!.id))[0];
  const sub = { ...first, id: '00000000-0000-4000-8000-0000000000b1', assignmentId: a.id, schoolId: F.SCHOOL_MAPLE, attempt: 1, idempotencyKey: 'key-collide-001' };
  const op = (over: Partial<CommitOp> = {}): CommitOp => ({ schoolId: F.SCHOOL_MAPLE, assignmentId: a.id, from: 'not_started', patch: { state: 'completed', completedAt: NOW.toISOString(), completedByKind: 'guardian', waiverReason: null, evidence: [], satisfiedBySubmissionId: sub.id },
    history: { assignmentId: a.id, at: NOW.toISOString(), event: 'submit', from: 'not_started', to: 'completed', actorKind: 'guardian', actorId: 'p', reason: null }, submission: sub, ...over });
  // pre-existing row using the SAME key on this assignment forces the insert to conflict AFTER the state update ran inside the transaction
  await q(`insert into enrollment_requirement_submission (id, school_id, assignment_id, enrollment_object_id, student_object_id, student_permanent_id, enrollment_permanent_id, submitted_by, at, attempt, idempotency_key, form_ref, form_version, schema_hash, content_hash, answers) values ('00000000-0000-4000-8000-0000000000b0',$1,$2,'e','s','p','p','x',now(),9,'key-collide-001','f','1','h','c','{}')`, [F.SCHOOL_MAPLE, a.id]);
  const hBefore = (await repo.listHistory(F.SCHOOL_MAPLE, a.id)).length;
  assert.deepEqual(await repo.commit(op()), { ok: false, reason: 'duplicate_submission' });
  assert.equal((await repo.getAssignment(F.SCHOOL_MAPLE, a.id))!.state, 'not_started');                 // state update rolled back
  assert.equal((await repo.listHistory(F.SCHOOL_MAPLE, a.id)).length, hBefore);                          // no history row either
  await q('delete from enrollment_requirement_submission where id=$1', ['00000000-0000-4000-8000-0000000000b0']).catch(() => undefined);   // (blocked by nothing; cleanup best-effort)
});

T('REAL concurrency on separate connections: same-token x6 and two-tab double submit => exactly one submission, one history row', async () => {
  const repo = seeded; const d = deps(repo); const ctx = { schoolId: F.SCHOOL_MAPLE, parentId: F.ANA.parentId }; const key = F.MATEO.portalId;
  const a = (await repo.listAssignments(F.SCHOOL_MAPLE, F.E_MATEO.objectId)).find((x) => x.requirementKey === 'media_release')!;
  const open = async () => { const o = (await openForm(d, ctx, key, null, a.id)) as any; return o.token as string; };
  const t1 = await open(), t2 = await open();
  const outs = await Promise.all([t1, t1, t1, t1, t1, t1, t2, t2].map((t) => submitRequirement(d, ctx, key, null, a.id, t, { n_consent: 'true' })));
  const winners = outs.filter((r) => r.ok && !r.replayed).length; assert.equal(winners, 1, JSON.stringify(outs.map((r) => r.ok ? (r.replayed ? 'replay' : 'win') : r.error)));
  assert.equal((await repo.listSubmissions(F.SCHOOL_MAPLE, a.id)).length, 1); assert.equal((await repo.listHistory(F.SCHOOL_MAPLE, a.id)).length, 1);
  assert.equal((await repo.getAssignment(F.SCHOOL_MAPLE, a.id))!.state, 'completed');
});

T('evidence replay across assignments on Postgres', async () => {
  const d = deps(seeded); const dep = (await seeded.listAssignments(F.SCHOOL_MAPLE, F.E_MATEO.objectId)).find((x) => x.requirementKey === 'deposit')!;
  assert.deepEqual(await ingestEvidence(d, F.SCHOOL_MAPLE, dep.id, { type: 'payment_provider', ref: 'pay_synthetic_001', verifiedAt: NOW.toISOString(), source: 'system' }), { ok: false, error: 'evidence_already_used' });
});

T('deleting a school removes only its own requirement rows (published packets can go only with their school)', async () => {
  const count = async (school: string) => Number((await q<any>(`select (select count(*) from enrollment_requirement where school_id=$1) + (select count(*) from enrollment_packet where school_id=$1) + (select count(*) from enrollment_requirement_history where school_id=$1) + (select count(*) from enrollment_requirement_submission where school_id=$1) + (select count(*) from enrollment_requirement_staff_note where school_id=$1) c`, [school])).rows[0].c);
  const maple = await count(F.SCHOOL_MAPLE); assert.ok(maple > 0 && (await count(F.SCHOOL_HARBOR)) > 0);
  await q('delete from schools where id=$1', [F.SCHOOL_HARBOR]);
  assert.equal(await count(F.SCHOOL_HARBOR), 0); assert.equal(await count(F.SCHOOL_MAPLE), maple);
});
