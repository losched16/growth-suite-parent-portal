// The demo upload/download routes and pages authenticate ONLY through demoGuardian/demoStaff, which re-check the fixture guard.
// In any production-like environment they must resolve to null (=> the routes answer 404) even with a validly signed cookie.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { demoGuardian, demoStaff } from '../../enrollment-demo/context.ts';
import { signGuardian, signStaff } from '../../enrollment-demo/session.ts';
import * as F from '../../school-data/fixtures/synthetic-schools.ts';

const withEnv = async (env: Record<string, string | undefined>, fn: () => void) => {
  const saved = { ...process.env }; for (const k of ['ENROLLMENT_DEMO', 'NODE_ENV', 'VERCEL_ENV', 'GS_ENVIRONMENT']) delete (process.env as Record<string, unknown>)[k];
  Object.assign(process.env, env); try { fn(); } finally { for (const k of ['ENROLLMENT_DEMO', 'NODE_ENV', 'VERCEL_ENV', 'GS_ENVIRONMENT']) delete (process.env as Record<string, unknown>)[k]; Object.assign(process.env, saved); }
};
test('signed synthetic cookies authenticate only where the demo guard allows it', async () => {
  const g = signGuardian(F.RAUL.parentId), s = signStaff('staff-synthetic-3');
  await withEnv({ ENROLLMENT_DEMO: 'true', NODE_ENV: 'development' }, () => { assert.ok(demoGuardian(g)); assert.ok(demoStaff(s)); });
  for (const env of [{ ENROLLMENT_DEMO: 'true', NODE_ENV: 'production' }, { ENROLLMENT_DEMO: 'true', NODE_ENV: 'development', VERCEL_ENV: 'production' }, { ENROLLMENT_DEMO: 'true', NODE_ENV: 'development', GS_ENVIRONMENT: 'production' }, { NODE_ENV: 'development' }, { ENROLLMENT_DEMO: 'false', NODE_ENV: 'development' }])
    await withEnv(env, () => { assert.equal(demoGuardian(g), null, JSON.stringify(env)); assert.equal(demoStaff(s), null, JSON.stringify(env)); });
  await withEnv({ ENROLLMENT_DEMO: 'true', NODE_ENV: 'development' }, () => { assert.equal(demoGuardian('x.y'), null); assert.equal(demoGuardian(g.replace(/.$/, 'A')), null, 'tampered signature'); assert.equal(demoGuardian(s), null, 'a staff cookie is not a guardian cookie'); });
});
test('both document routes authenticate via the guarded helpers and answer 404 (never 401/403) for unauthorized callers', () => {
  const up = readFileSync(new URL('../../../app/api/enrollment-demo/documents/upload/route.ts', import.meta.url), 'utf8');
  const dl = readFileSync(new URL('../../../app/api/enrollment-demo/documents/[versionId]/route.ts', import.meta.url), 'utf8');
  assert.match(up, /demoGuardian\(/); assert.match(up, /status: 404/); assert.match(up, /HARD_MAX_BYTES/); assert.match(up, /content-length/i);
  assert.match(dl, /demoStaff\(/); assert.match(dl, /demoGuardian\(/); assert.match(dl, /status: 404/); assert.match(dl, /attachment/); assert.match(dl, /nosniff/); assert.match(dl, /no-store/);
  assert.doesNotMatch(up + dl, /status: 40[13]/);
});
