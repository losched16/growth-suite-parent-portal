// S4 on a DISPOSABLE LOCAL Postgres: the proposed m2_002 migration + the pg repo's document evidence. Opt-in and local-only
// (same fail-closed guard as S3). Never run against a hosted database.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import pg from 'pg';
import { classifyTarget } from '../../votel-events/__tests__/pg-it-guard.ts';
import { createPgRequirementRepo } from '../../enrollment-requirements/pg-repo.ts';
import { InMemoryRequirementRepo } from '../../enrollment-requirements/repo.ts';
import { buildSyntheticRequirements } from '../../school-data/fixtures/seed-requirements.ts';
import { seedCedar } from '../../school-data/fixtures/seed-s4.ts';
import * as F from '../../school-data/fixtures/synthetic-schools.ts';
import { queryStaffQueue } from '../../enrollment-requirements/queue.ts';
import { MemoryDocumentStore } from '../storage.ts';
import { openUpload, staffDocumentAct, staffDocumentData, uploadDocument, issueDownloadUrl, redeemDownload, type DocDeps } from '../actions.ts';
import { syntheticPdf } from '../testing.ts';
import type { DbLike, QueryFn } from '../../votel-events/pg-store-impl.ts';

const enabled = process.env.PG_STORE_IT === '1';
const NOW = new Date('2026-09-01T12:00:00Z');
let pool: pg.Pool; let q: QueryFn; let db: DbLike; let repo: ReturnType<typeof createPgRequirementRepo>; let store: MemoryDocumentStore; let d: DocDeps;
const T = (name: string, fn: () => Promise<void>) => test(name, { skip: !enabled && 'set PG_STORE_IT=1 (local disposable DB only)' }, fn);
const SC = { schoolId: F.SCHOOL_CEDAR, staffId: 'staff-synthetic-3' };

before(async () => {
  if (!enabled) return;
  const target = classifyTarget(process.env.PG_STORE_IT_URL, process.env);
  if (target.kind !== 'local-ephemeral') throw new Error('document migration tests run on a disposable LOCAL database only');
  pool = new pg.Pool({ connectionString: process.env.PG_STORE_IT_URL, max: 10 });
  q = ((t: string, p?: unknown[]) => pool.query(t, p as never)) as never;
  db = { query: q, async withTransaction(fn) { const c = await pool.connect(); try { await c.query('BEGIN'); const r = await fn(((t: string, p?: unknown[]) => c.query(t, p as never)) as QueryFn); await c.query('COMMIT'); return r; } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); } } };
  for (const s of F.SCHOOLS) await q('insert into schools (id, name) values ($1,$2) on conflict do nothing', [s.id, s.name]);
  for (const f of ['m2_001_enrollment_requirements', 'm2_002_enrollment_documents']) {
    const sql = readFileSync(new URL(`../../../docs/votel/proposed-migrations/${f}.sql`, import.meta.url), 'utf8'); await pool.query(sql); await pool.query(sql);   // idempotent re-apply
  }
  repo = createPgRequirementRepo(db); store = new MemoryDocumentStore();
  d = (await seedCedar(await buildSyntheticRequirements(NOW, repo) as never, NOW, store)).deps as DocDeps;
});
after(async () => { if (!pool) return; try { for (const s of F.SCHOOLS) await q('delete from schools where id=$1', [s.id]); } finally { await pool.end(); } });

const rejects = (sql: string, params: unknown[], re: RegExp) => assert.rejects(() => q(sql, params), re);
const asg = async (e: F.FxEnrollment, k: string) => (await repo.listAssignments(F.SCHOOL_CEDAR, e.objectId)).find((a) => a.requirementKey === k)!;
const stu = (e: F.FxEnrollment) => F.STUDENTS.find((s) => s.objectId === e.studentObjectId)!.portalId;
const ctx = (g: F.FxGuardian) => ({ schoolId: g.schoolId, parentId: g.parentId });

T('Cedar seeded through the real actions on Postgres gives the same staff queue as the in-memory repo (parity)', async () => {
  const mem = (await seedCedar(await buildSyntheticRequirements(NOW, new InMemoryRequirementRepo()) as never, NOW, new MemoryDocumentStore())).deps;
  const shape = (r: any) => JSON.stringify(r.rows.map((x: any) => [x.student.name, x.requirement.key, x.requirement.state, x.documentVersions, x.latestDocument]).sort()) + JSON.stringify(r.counts);
  assert.equal(shape(await queryStaffQueue(d, SC, { view: 'all' })), shape(await queryStaffQueue(mem, SC, { view: 'all' })));
});
T('DB rules: versions and events are append-only; unsafe names, bad keys, oversize and wrong types are refused by the database itself', async () => {
  const v = (await q<any>(`select id, assignment_id, school_id from enrollment_document_version limit 1`)).rows[0];
  await rejects(`update enrollment_document_version set sha256=$2 where id=$1`, [v.id, 'a'.repeat(64)], /append-only/);
  await rejects(`update enrollment_document_event set type='viewed' where seq=(select min(seq) from enrollment_document_event)`, [], /append-only/);
  const base = (over: Record<string, unknown>) => { const o: any = { id: crypto.randomUUID(), name: 'ok.pdf', key: 'b'.repeat(32), sha: 'c'.repeat(64), size: 10, type: 'pdf', ver: 99, idem: 'idem-12345678', ...over };
    return q(`insert into enrollment_document_version (id,school_id,assignment_id,enrollment_object_id,student_object_id,student_permanent_id,enrollment_permanent_id,version,uploaded_by,at,idempotency_key,display_name,storage_key,sha256,size_bytes,detected_type,declared_mime)
      select $1,school_id,assignment_id,enrollment_object_id,student_object_id,student_permanent_id,enrollment_permanent_id,$8,'p',now(),$9,$2,$3,$4,$5,$6,'application/pdf' from enrollment_document_version where id=$7`, [o.id, o.name, o.key, o.sha, o.size, o.type, v.id, o.ver, o.idem]); };
  await base({});                                                                                  // control: a valid row inserts
  for (const [over, re] of [[{ name: '../x.pdf', ver: 100, idem: 'idem-aaaaaaa1', key: 'd'.repeat(32) }, /check/], [{ name: 'x.pdf', key: 'not-hex', ver: 101, idem: 'idem-aaaaaaa2' }, /check/], [{ name: 'x.pdf', size: 10485761, ver: 102, key: 'e'.repeat(32), idem: 'idem-aaaaaaa3' }, /check/], [{ name: 'x.pdf', type: 'exe', ver: 103, key: 'f'.repeat(32), idem: 'idem-aaaaaaa4' }, /check/], [{ name: 'x.pdf', ver: 99, key: '1'.repeat(32), idem: 'idem-aaaaaaa5' }, /unique|duplicate/], [{ name: 'x.pdf', ver: 104, key: 'b'.repeat(32), idem: 'idem-aaaaaaa6' }, /unique|duplicate/], [{ name: 'x.pdf', ver: 105, key: '2'.repeat(32), idem: 'idem-12345678' }, /unique|duplicate/]] as const)
    await assert.rejects(() => base(over as never), re, JSON.stringify(over));
});
T('DB rules: a guardian can never approve or request corrections; approval needs an identified staff member; scan results are system-only', async () => {
  const v = (await q<any>(`select id, assignment_id, school_id from enrollment_document_version limit 1`)).rows[0];
  const ev = (type: string, kind: string, actor: string | null) => q(`insert into enrollment_document_event (id,school_id,assignment_id,version_id,at,type,actor_kind,actor_id) values ($1,$2,$3,$4,now(),$5,$6,$7)`, [crypto.randomUUID(), v.school_id, v.assignment_id, v.id, type, kind, actor]);
  for (const [t, k, a] of [['approved', 'guardian', 'p'], ['approved', 'system', null], ['approved', 'staff', null], ['correction_requested', 'guardian', 'p'], ['scan_recorded', 'staff', 's'], ['scan_recorded', 'guardian', 'p'], ['security_rejected', 'staff', 's'], ['nonsense', 'system', null]] as const)
    await assert.rejects(() => ev(t, k, a), /check/, `${t}/${k}/${a}`);
  await ev('scan_recorded', 'system', null); await ev('approved', 'staff', 's-1'); await ev('viewed', 'guardian', 'p');
  assert.equal((await q<any>(`select count(*)::int c from pg_class where relname in ('enrollment_document_version','enrollment_document_event') and relrowsecurity`)).rows[0].c, 2, 'RLS enabled on both tables');
});
T('ATOMIC: a commit that includes a document version and violates a constraint rolls back state, history, version AND events', async () => {
  const a = await asg(F.E_TOMAS, 'medication_authorization'); const before = await repo.getAssignment(F.SCHOOL_CEDAR, a.id);
  const ok = await uploadVia(a.id, F.RAUL, F.E_TOMAS, 'atomic-one'); assert.ok(ok.ok);
  const [v1] = await repo.listDocumentVersions(F.SCHOOL_CEDAR, a.id);
  const countsBefore = (await q<any>(`select (select count(*) from enrollment_document_version where assignment_id=$1)::int v,(select count(*) from enrollment_document_event where assignment_id=$1)::int e,(select count(*) from enrollment_requirement_history where assignment_id=$1)::int h`, [a.id])).rows[0];
  const dupe = await repo.commit({ schoolId: F.SCHOOL_CEDAR, assignmentId: a.id, from: 'submitted', patch: { state: 'corrections_required', completedAt: null, completedByKind: null, waiverReason: null, evidence: [], satisfiedBySubmissionId: null },
    history: { assignmentId: a.id, at: NOW.toISOString(), event: 'request_corrections', from: 'submitted', to: 'corrections_required', actorKind: 'staff', actorId: 's', reason: 'r' },
    documentVersion: { ...v1, id: crypto.randomUUID(), storageKey: '9'.repeat(32), idempotencyKey: 'brand-new-key-1' }, documentEvents: [{ id: crypto.randomUUID(), schoolId: F.SCHOOL_CEDAR, assignmentId: a.id, versionId: v1.id, at: NOW.toISOString(), type: 'superseded', actorKind: 'guardian', actorId: 'p', detail: {} }] } as never).catch((e) => ({ ok: false, reason: String(e) }));
  assert.equal((dupe as { ok: boolean }).ok, false);
  assert.deepEqual((await q<any>(`select (select count(*) from enrollment_document_version where assignment_id=$1)::int v,(select count(*) from enrollment_document_event where assignment_id=$1)::int e,(select count(*) from enrollment_requirement_history where assignment_id=$1)::int h`, [a.id])).rows[0], countsBefore);
  assert.equal((await repo.getAssignment(F.SCHOOL_CEDAR, a.id))!.state, 'submitted'); assert.ok(before);
});
async function uploadVia(assignmentId: string, g: F.FxGuardian, e: F.FxEnrollment, seed: string) {
  const o = await openUpload(d, ctx(g), stu(e), e.permanentId, assignmentId); if (!o.ok) return o;
  return uploadDocument(d, ctx(g), stu(e), e.permanentId, assignmentId, o.token, { name: 'a.pdf', declaredMime: 'application/pdf', bytes: syntheticPdf(seed) });
}
T('REAL concurrency on separate connections: 6 simultaneous uploads from one opened panel/set of panels produce exactly one version and no orphan blob', async () => {
  const a = await asg(F.E_TOMAS, 'other_documents'); const before = (await repo.listDocumentVersions(F.SCHOOL_CEDAR, a.id)).length;
  const opens = await Promise.all(Array.from({ length: 6 }, () => openUpload(d, ctx(F.RAUL), stu(F.E_TOMAS), F.E_TOMAS.permanentId, a.id)));
  const rs = await Promise.all(opens.map((o, i) => uploadDocument(d, ctx(F.RAUL), stu(F.E_TOMAS), F.E_TOMAS.permanentId, a.id, o.ok ? o.token : '', { name: 'a.pdf', declaredMime: 'application/pdf', bytes: syntheticPdf('conc-' + i) })));
  assert.equal(rs.filter((r) => r.ok).length, 1, JSON.stringify(rs.map((r) => (r.ok ? 'ok' : r.error))));
  assert.equal((await repo.listDocumentVersions(F.SCHOOL_CEDAR, a.id)).length, before + 1);
  const known = new Set((await repo.listSchoolDocumentVersions(F.SCHOOL_CEDAR)).map((v) => v.storageKey)); assert.deepEqual((await store.keys()).filter((k) => !known.has(k)), []);
  assert.equal((await q<any>(`select count(*)::int c from enrollment_requirement_history where assignment_id=$1 and event='submit'`, [a.id])).rows[0].c, 1);
});
T('lifecycle on Postgres: upload -> corrections -> replacement -> approval; satisfied_by_document_version_id persisted; all versions, events and bytes kept; staff download audited', async () => {
  const a = await asg(F.E_TOMAS, 'immunization_record'); assert.ok((await uploadVia(a.id, F.RAUL, F.E_TOMAS, 'pg-1')).ok);
  const v1 = (await repo.listDocumentVersions(F.SCHOOL_CEDAR, a.id)).at(-1)!;
  await staffDocumentAct(d, SC, a.id, 'begin_review'); assert.ok((await staffDocumentAct(d, SC, a.id, 'request_corrections', { versionId: v1.id, reason: 'blurry' })).ok);
  assert.ok((await uploadVia(a.id, F.RAUL, F.E_TOMAS, 'pg-2')).ok); const v2 = (await repo.listDocumentVersions(F.SCHOOL_CEDAR, a.id)).at(-1)!; assert.equal(v2.version, 2);
  await staffDocumentAct(d, SC, a.id, 'begin_review'); assert.equal(((await staffDocumentAct(d, SC, a.id, 'approve', { versionId: v1.id })) as { error: string }).error, 'stale_version');
  assert.ok((await staffDocumentAct(d, SC, a.id, 'approve', { versionId: v2.id })).ok);
  const row = (await q<any>(`select state, satisfied_by_document_version_id s from enrollment_requirement where id=$1`, [a.id])).rows[0]; assert.deepEqual([row.state, row.s], ['completed', v2.id]);
  const data = (await staffDocumentData(d, SC, a.id))!; assert.deepEqual(data.versions.map((x) => x.version.version), [1, 2]); assert.ok(await store.get(v1.storageKey));
  const url = (await issueDownloadUrl(d, { kind: 'staff', ...SC }, v1.id)) as { token: string }; assert.equal((await redeemDownload(d, url.token)).ok, true);
  assert.ok((await q<any>(`select count(*)::int c from enrollment_document_event where version_id=$1 and type='viewed' and actor_kind='staff'`, [v1.id])).rows[0].c >= 1);
});
T('school scoping on Postgres: another school can neither read nor reference Cedar documents; deleting a school removes only its own document rows', async () => {
  const some = (await repo.listSchoolDocumentVersions(F.SCHOOL_CEDAR))[0]; assert.ok(some);
  assert.deepEqual(await repo.listSchoolDocumentVersions(F.SCHOOL_MAPLE), []); assert.equal(await repo.getDocumentVersion(F.SCHOOL_MAPLE, some.id), null);
  assert.deepEqual(await repo.listDocumentVersions(F.SCHOOL_MAPLE, some.assignmentId), []);
  const others = (await q<any>(`select count(*)::int c from enrollment_document_version where school_id<>$1`, [F.SCHOOL_CEDAR])).rows[0].c;
  await q('delete from schools where id=$1', [F.SCHOOL_CEDAR]);
  assert.equal((await q<any>(`select count(*)::int c from enrollment_document_version where school_id=$1`, [F.SCHOOL_CEDAR])).rows[0].c, 0);
  assert.equal((await q<any>(`select count(*)::int c from enrollment_document_version where school_id<>$1`, [F.SCHOOL_CEDAR])).rows[0].c, others);
});
