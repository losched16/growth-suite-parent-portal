import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFixturePort, type FixtureData } from '../fixture-adapter.ts';
import { fixtureAllowedFor, fixtureAvailability } from '../fixture-guard.ts';
import * as F from '../fixtures/synthetic-schools.ts';
import type { GuardianAccessRow } from '../../guardian-access/policy.ts';

const NOW = new Date('2026-09-01T12:00:00Z');
const data = (over: Partial<FixtureData> = {}): FixtureData => ({ students: F.STUDENTS, enrollments: F.ENROLLMENTS, guardians: F.GUARDIANS, accessRows: F.ACCESS_ROWS, ...over });
const port = (d = data()) => createFixturePort(d, () => NOW);
const ctx = (g: F.FxGuardian) => ({ schoolId: g.schoolId, parentId: g.parentId });
const names = async (g: F.FxGuardian, p = port()) => (await p.listStudentsForGuardian(ctx(g))).map((s) => s.firstName).sort();

test('authorized-children matrix (strict default-deny)', async () => {
  assert.deepEqual(await names(F.ANA), ['Mateo', 'Sofia']);          // Ghost excluded by identity integrity despite an active row
  assert.deepEqual(await names(F.BEN), ['Mateo']);                   // Sofia revoked
  assert.deepEqual(await names(F.CARLA), ['Noah']);
  assert.deepEqual(await names(F.DEV), ['Noah']);
  assert.deepEqual(await names(F.UMA), []);                          // shares CRM contact links with Mateo and Noah; pending row for Noah; sees nothing
  assert.deepEqual(await names(F.OMAR), ['Priya']);
});

test('multiple students per guardian and multiple guardians per student', async () => {
  assert.equal((await port().listStudentsForGuardian(ctx(F.ANA))).length, 2);
  const noahViewers = [];
  for (const g of F.GUARDIANS) if ((await port().getStudent(ctx(g), F.NOAH.portalId))) noahViewers.push(g.name);
  assert.deepEqual(noahViewers.sort(), ['Carla Okafor', 'Dev Okafor']);
});

test('a shared CRM contact / shared family never grants access, and never infers identity', async () => {
  assert.ok(F.UMA.linkedContactStudentObjectIds.includes(F.MATEO.objectId));
  assert.equal(await port().getStudent(ctx(F.UMA), F.MATEO.portalId), null);
  assert.deepEqual(await port().listEnrollments(ctx(F.UMA), F.MATEO.portalId), []);
  // Ben shares Sofia's contact link, but his row is revoked
  assert.equal(await port().getStudent(ctx(F.BEN), F.SOFIA.portalId), null);
  // the objectId (native UUID) is not an accepted key: lookups are by portal id only
  assert.equal(await port().getStudent(ctx(F.ANA), F.MATEO.objectId), null);
});

test('guardian from another school: cross-school context and cross-school student lookups are empty/null', async () => {
  assert.deepEqual(await port().listStudentsForGuardian({ schoolId: F.SCHOOL_HARBOR, parentId: F.ANA.parentId }), []);   // right parent, wrong school
  assert.deepEqual(await port().listStudentsForGuardian({ schoolId: F.SCHOOL_MAPLE, parentId: F.OMAR.parentId }), []);
  assert.equal(await port().getStudent(ctx(F.OMAR), F.MATEO.portalId), null);
  assert.equal(await port().getStudent(ctx(F.ANA), F.PRIYA.portalId), null);
  // even a forged access row for the wrong school does not help
  const forged: GuardianAccessRow = { schoolId: F.SCHOOL_HARBOR, parentId: F.OMAR.parentId, studentId: F.MATEO.portalId, status: 'active', permissions: ['view_student'], effectiveFrom: null, effectiveTo: null };
  assert.equal(await port(data({ accessRows: [...F.ACCESS_ROWS, forged] })).getStudent(ctx(F.OMAR), F.MATEO.portalId), null);
});

test('no existence oracle: unknown, unauthorized and other-school students are indistinguishable', async () => {
  const p = port();
  const miss = async (key: string) => [await p.getStudent(ctx(F.UMA), key), await p.listEnrollments(ctx(F.UMA), key)];
  assert.deepEqual(await miss('00000000-0000-4000-8000-000000000000'), [null, []]);
  assert.deepEqual(await miss(F.MATEO.portalId), [null, []]);
  assert.deepEqual(await miss(F.PRIYA.portalId), [null, []]);
});

test('permission granularity and access-row lifecycle', async () => {
  const p = port();
  assert.ok(await p.getStudent(ctx(F.DEV), F.NOAH.portalId, 'view_student'));
  assert.equal(await p.getStudent(ctx(F.DEV), F.NOAH.portalId, 'submit_forms'), null);        // Dev: view only
  assert.ok(await p.getStudent(ctx(F.CARLA), F.NOAH.portalId, 'submit_forms'));
  assert.equal(await p.getStudent(ctx(F.CARLA), F.NOAH.portalId, 'view_medical'), null);
  const mk = (extra: Partial<GuardianAccessRow>): GuardianAccessRow => ({ schoolId: F.SCHOOL_MAPLE, parentId: F.CARLA.parentId, studentId: F.NOAH.portalId, status: 'active', permissions: ['view_student'], effectiveFrom: null, effectiveTo: null, ...extra });
  const only = (r: GuardianAccessRow) => port(data({ accessRows: [r] })).getStudent(ctx(F.CARLA), F.NOAH.portalId);
  assert.ok(await only(mk({})));
  assert.equal(await only(mk({ status: 'revoked' })), null);
  assert.equal(await only(mk({ status: 'pending' })), null);
  assert.equal(await only(mk({ effectiveTo: new Date('2026-08-31T00:00:00Z') })), null);      // expired
  assert.equal(await only(mk({ effectiveFrom: new Date('2026-10-01T00:00:00Z') })), null);     // not yet effective
  assert.equal(await port(data({ accessRows: [] })).getStudent(ctx(F.CARLA), F.NOAH.portalId), null);   // no row = deny
});

test('unknown guardian (not in the school) is denied even with a row', async () => {
  const stranger = { schoolId: F.SCHOOL_MAPLE, parentId: '11111111-1111-4111-8111-111111111111' };
  const row: GuardianAccessRow = { schoolId: F.SCHOOL_MAPLE, parentId: stranger.parentId, studentId: F.NOAH.portalId, status: 'active', permissions: ['view_student'], effectiveFrom: null, effectiveTo: null };
  assert.deepEqual(await port(data({ accessRows: [row] })).listStudentsForGuardian(stranger), []);
});

test('enrollments: siblings, multi-year, returning/new, and invalid references never surface', async () => {
  const p = port();
  const sofia = await p.listEnrollments(ctx(F.ANA), F.SOFIA.portalId);
  assert.deepEqual(sofia.map((e) => e.academicYear).sort(), ['2025-2026', '2026-2027']);
  const cur = sofia.find((e) => e.academicYear === '2026-2027')!;
  assert.equal(cur.enrollmentType, 'returning'); assert.equal(cur.priorEnrollmentObjectId, F.E_SOFIA_PRIOR.objectId); assert.equal(cur.studentObjectId, F.SOFIA.objectId);
  assert.equal((await p.listEnrollments(ctx(F.ANA), F.MATEO.portalId))[0].enrollmentType, 'new');
  assert.deepEqual(await p.listEnrollments(ctx(F.ANA), F.GHOST.portalId), []);                 // invalid student identity
  const all = (await Promise.all([F.ANA, F.BEN, F.CARLA, F.DEV, F.UMA, F.OMAR].map(async (g) => (await p.listStudentsForGuardian(ctx(g))).map((s) => p.listEnrollments(ctx(g), s.portalStudentId!))))).flat();
  const ids = (await Promise.all(all)).flat().map((e) => e.enrollmentId);
  assert.ok(!ids.includes(F.E_ORPHAN.permanentId) && !ids.includes(F.E_GHOST.permanentId));   // dangling Student ref + invalid Student never returned
});

test('records carry both native UUID and permanent ids; source is fixture', async () => {
  const [s] = (await port().listStudentsForGuardian(ctx(F.CARLA)));
  assert.equal(s.votelObjectId, F.NOAH.objectId); assert.equal(s.permanentStudentId, 'STU-2026-0003'); assert.equal(s.portalStudentId, F.NOAH.portalId); assert.equal(s.source, 'fixture');
  assert.equal(port().kind, 'fixture'); assert.equal(port().capabilities.writes, false);
});

test('fixture availability guard: off by default, never in production, only in dev/test/staging, only synthetic schools', () => {
  assert.deepEqual(fixtureAvailability({}), { available: false, reason: 'flag_off' });
  assert.deepEqual(fixtureAvailability({ ENROLLMENT_DEMO: 'true', VERCEL_ENV: 'production', NODE_ENV: 'production' }), { available: false, reason: 'production' });
  assert.deepEqual(fixtureAvailability({ ENROLLMENT_DEMO: 'true', VERCEL_ENV: 'production', NODE_ENV: 'development' }), { available: false, reason: 'production' });
  assert.deepEqual(fixtureAvailability({ ENROLLMENT_DEMO: 'true', GS_ENVIRONMENT: 'production', NODE_ENV: 'development' }), { available: false, reason: 'production' });
  assert.deepEqual(fixtureAvailability({ ENROLLMENT_DEMO: 'true', NODE_ENV: 'production' }), { available: false, reason: 'environment_not_allowed' });
  assert.deepEqual(fixtureAvailability({ ENROLLMENT_DEMO: 'TRUE', NODE_ENV: 'development' }), { available: false, reason: 'flag_off' });
  assert.equal(fixtureAvailability({ ENROLLMENT_DEMO: 'true', NODE_ENV: 'development' }).available, true);
  assert.equal(fixtureAvailability({ ENROLLMENT_DEMO: 'true', VERCEL_ENV: 'preview', GS_ENVIRONMENT: 'staging', NODE_ENV: 'production' }).available, true);
  const on = { ENROLLMENT_DEMO: 'true', NODE_ENV: 'development' };
  assert.equal(fixtureAllowedFor(on, F.SCHOOL_MAPLE), true);
  assert.equal(fixtureAllowedFor(on, '8d0e4b3a-0000-4000-8000-000000000042'), false);          // a real school id is refused even with the flag on
  assert.equal(fixtureAllowedFor({}, F.SCHOOL_MAPLE), false);
});
