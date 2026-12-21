// Server-side wiring for the demo pages. Only reachable through fixtureAllowedFor(); everything here is SYNTHETIC.
import { createFixturePort } from '../school-data/fixture-adapter.ts';
import { ACCESS_ROWS, ENROLLMENTS, GUARDIANS, STUDENTS, type FxGuardian } from '../school-data/fixtures/synthetic-schools.ts';
import { buildSyntheticRequirements } from '../school-data/fixtures/seed-requirements.ts';
import type { InMemoryRequirementRepo } from '../enrollment-requirements/repo.ts';
import { fixtureAvailability, fixtureAllowedFor } from '../school-data/fixture-guard.ts';
import { readGuardian } from './session.ts';
import type { SchoolDataPort } from '../school-data/port.ts';

export const demoEnabled = () => fixtureAvailability(process.env).available;
let repoP: Promise<InMemoryRequirementRepo> | null = null;
export interface Demo { port: SchoolDataPort; repo: InMemoryRequirementRepo; now: Date }
export async function demo(): Promise<Demo> {
  repoP ??= buildSyntheticRequirements(new Date());
  return { port: createFixturePort({ students: STUDENTS, enrollments: ENROLLMENTS, guardians: GUARDIANS, accessRows: ACCESS_ROWS }), repo: await repoP, now: new Date() };
}
/** The signed-in synthetic guardian, or null. Also re-checks the guard for the guardian's school. */
export function demoGuardian(cookie: string | undefined): FxGuardian | null {
  const g = readGuardian(cookie);
  return g && fixtureAllowedFor(process.env, g.schoolId) ? g : null;
}
