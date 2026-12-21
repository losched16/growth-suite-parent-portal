// Applies the PROPOSED migration to a DISPOSABLE LOCAL Postgres and checks the pg repo + DB-level immutability/audit rules.
// OPT-IN (PG_STORE_IT=1 + PG_STORE_IT_URL) and LOCAL ONLY: any target that is not a disposable `pgstore_it_*` loopback database
// (including the staging project) is refused. The migration is never applied to hosted staging or production in S0-S2.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { classifyTarget } from '../../votel-events/__tests__/pg-it-guard.ts';
import { createPgRequirementRepo } from '../pg-repo.ts';
import { InMemoryRequirementRepo } from '../repo.ts';
import { loadEnrollmentView } from '../service.ts';
import { createFixturePort } from '../../school-data/fixture-adapter.ts';
import { buildSyntheticRequirements } from '../../school-data/fixtures/seed-requirements.ts';
import * as F from '../../school-data/fixtures/synthetic-schools.ts';
import type { QueryFn } from '../../votel-events/pg-store-impl.ts';

const enabled = process.env.PG_STORE_IT === '1';
const NOW = new Date('2026-09-01T12:00:00Z');
let pool: pg.Pool; let q: QueryFn;
const T = (name: string, fn: () => Promise<void>) => test(name, { skip: !enabled && 'set PG_STORE_IT=1 (local disposable DB only)' }, fn);

before(async () => {
  if (!enabled) return;
  const target = classifyTarget(process.env.PG_STORE_IT_URL, process.env);
  if (target.kind !== 'local-ephemeral') throw new Error('requirement migration tests run on a disposable LOCAL database only');
  pool = new pg.Pool({ connectionString: process.env.PG_STORE_IT_URL, max: 4 });
  q = ((t: string, p?: unknown[]) => pool.query(t, p as never)) as never;
  for (const s of F.SCHOOLS) await q('insert into schools (id, name) values ($1,$2)', [s.id, s.name]);
  await pool.query(readFileSync(new URL('../../../docs/votel/proposed-migrations/m2_001_enrollment_requirements.sql', import.meta.url), 'utf8'));
  await pool.query(readFileSync(new URL('../../../docs/votel/proposed-migrations/m2_001_enrollment_requirements.sql', import.meta.url), 'utf8'));   // idempotent re-apply
});
after(async () => { if (!pool) return; try { for (const s of F.SCHOOLS) await q('delete from schools where id=$1', [s.id]); } finally { await pool.end(); } });

const rejects = async (sql: string, params: unknown[], re: RegExp) => assert.rejects(() => q(sql, params), re);

T('PG repo seeded through the real model gives the same read-path result as the in-memory repo', async () => {
  const pgRepo = await buildSyntheticRequirements(NOW, createPgRequirementRepo(q));
  const mem = await buildSyntheticRequirements(NOW, new InMemoryRequirementRepo());
  const fx = { students: F.STUDENTS, enrollments: F.ENROLLMENTS, guardians: F.GUARDIANS, accessRows: F.ACCESS_ROWS };
  const port = createFixturePort(fx, () => NOW);
  const shape = (r: any) => JSON.stringify(r.status === 'ok' ? { v: r.packetVersion, p: r.progress, reqs: r.requirements.map((x: any) => [x.assignment.requirementKey, x.assignment.state, x.assignment.dueDate, x.overdue, x.blockedBy, x.assignment.waiverReason, x.assignment.evidence.length]).sort() } : r);
  for (const [g, s] of [[F.ANA, F.MATEO], [F.ANA, F.SOFIA], [F.CARLA, F.NOAH], [F.OMAR, F.PRIYA]] as const) {
    const ctx = { schoolId: g.schoolId, parentId: g.parentId };
    assert.equal(shape(await loadEnrollmentView({ port, repo: pgRepo, now: NOW }, ctx, s.portalId)), shape(await loadEnrollmentView({ port, repo: mem, now: NOW }, ctx, s.portalId)), s.firstName);
  }
  const noah = await pgRepo.listAssignments(F.SCHOOL_MAPLE, F.E_NOAH.objectId);
  assert.ok(noah.length > 0 && noah.every((a) => a.packetVersion === 1));
  assert.deepEqual((await pgRepo.listPackets(F.SCHOOL_MAPLE, '2026-2027')).map((p) => `${p.version}:${p.status}`), ['1:retired', '2:published']);
});

T('school scoping: nothing leaks across schools; optimistic transition; idempotent insert', async () => {
  const repo = createPgRequirementRepo(q);
  assert.deepEqual(await repo.listAssignments(F.SCHOOL_HARBOR, F.E_MATEO.objectId), []);
  const [a] = await repo.listAssignments(F.SCHOOL_MAPLE, F.E_MATEO.objectId);
  assert.equal(await repo.transition(F.SCHOOL_HARBOR, a.id, a.state, { state: 'completed', completedAt: NOW.toISOString(), completedByKind: 'system', waiverReason: null, evidence: [] }), false);
  assert.equal(await repo.transition(F.SCHOOL_MAPLE, a.id, 'expired', { state: 'in_progress', completedAt: null, completedByKind: null, waiverReason: null, evidence: [] }), false);   // stale `from`
  assert.equal(await repo.insertAssignments([{ ...a, id: '00000000-0000-4000-8000-0000000000aa', state: 'not_started', completedAt: null, completedByKind: null, waiverReason: null }]), 0);                                             // same (enrollment,key): untouched
  assert.equal(await repo.getPublishedPacket(F.SCHOOL_HARBOR, '2025-2026'), null);
});

T('DB rules: published packets immutable, assignment snapshot immutable, history append-only, reasoned waivers, identified staff', async () => {
  const pk = (await q<any>(`select id from enrollment_packet where school_id=$1 and status='published' and academic_year='2026-2027'`, [F.SCHOOL_MAPLE])).rows[0].id;
  await rejects(`update enrollment_packet set items='[]'::jsonb where id=$1`, [pk], /immutable/);
  await rejects(`update enrollment_packet set version=99 where id=$1`, [pk], /immutable/);
  await rejects(`update enrollment_packet set status='draft' where id=$1`, [pk], /only move to retired/);
  await rejects(`delete from enrollment_packet where id=$1`, [pk], /cannot be deleted/);
  await rejects(`insert into enrollment_packet (id, school_id, academic_year, version, status, items) values ('x',$1,'2026-2027',1,'published','[]')`, [F.SCHOOL_MAPLE], /violates (check|unique)/);   // published needs published_at / unique version
  const a = (await q<any>(`select id from enrollment_requirement where school_id=$1 and requirement_key='health_form' limit 1`, [F.SCHOOL_MAPLE])).rows[0].id;
  await rejects(`update enrollment_requirement set template='{}'::jsonb where id=$1`, [a], /immutable/);
  await rejects(`update enrollment_requirement set packet_version=7 where id=$1`, [a], /immutable/);
  await rejects(`update enrollment_requirement set state='waived', waiver_reason='  ' where id=$1`, [a], /check/);
  await rejects(`update enrollment_requirement set state='completed', completed_at=null where id=$1`, [a], /check/);
  await q(`update enrollment_requirement set due_date='2027-01-01' where id=$1`, [a]);               // mutable fields still mutable
  const h = (await q<any>(`select id from enrollment_requirement_history where school_id=$1 limit 1`, [F.SCHOOL_MAPLE])).rows[0].id;
  await rejects(`update enrollment_requirement_history set reason='tampered' where id=$1`, [h], /append-only/);
  await rejects(`insert into enrollment_requirement_history (school_id, assignment_id, at, event, from_state, to_state, actor_kind) values ($1,$2,now(),'waive','not_started','waived','staff')`, [F.SCHOOL_MAPLE, a], /check/);
  await rejects(`insert into enrollment_requirement_exception (school_id, student_object_id, requirement_key, effect, reason, created_by) values ($1,'s','k','exclude','  ','x')`, [F.SCHOOL_MAPLE], /check/);
  assert.equal((await q(`select 1 from pg_class where relname in ('enrollment_packet','enrollment_requirement','enrollment_requirement_history','enrollment_requirement_exception') and relrowsecurity`)).rowCount, 4);
});

T('deleting a school removes only its own requirement rows (published packets can go only with their school)', async () => {
  const count = async (school: string) => Number((await q<any>(`select (select count(*) from enrollment_requirement where school_id=$1) + (select count(*) from enrollment_packet where school_id=$1) + (select count(*) from enrollment_requirement_history where school_id=$1) c`, [school])).rows[0].c);
  const maple = await count(F.SCHOOL_MAPLE); assert.ok(maple > 0 && (await count(F.SCHOOL_HARBOR)) > 0);
  await q('delete from schools where id=$1', [F.SCHOOL_HARBOR]);
  assert.equal(await count(F.SCHOOL_HARBOR), 0); assert.equal(await count(F.SCHOOL_MAPLE), maple);
});
