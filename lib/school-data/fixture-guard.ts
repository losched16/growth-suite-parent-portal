// The synthetic-data adapter and the enrollment demo must NEVER be reachable for a production school. All conditions must hold;
// any missing/unknown value means "off". Pure over an env object so it is unit-testable.
import { SYNTHETIC_SCHOOL_IDS } from './fixtures/synthetic-schools.ts';

export type FixtureAvailability = { available: true } | { available: false; reason: 'flag_off' | 'production' | 'environment_not_allowed' };
export interface FixtureEnv { ENROLLMENT_DEMO?: string; VERCEL_ENV?: string; NODE_ENV?: string; GS_ENVIRONMENT?: string }

export function fixtureAvailability(env: FixtureEnv): FixtureAvailability {
  if (env.ENROLLMENT_DEMO !== 'true') return { available: false, reason: 'flag_off' };
  if (env.VERCEL_ENV === 'production') return { available: false, reason: 'production' };
  if (env.GS_ENVIRONMENT === 'production') return { available: false, reason: 'production' };
  const ok = env.GS_ENVIRONMENT === 'staging' || env.NODE_ENV === 'development' || env.NODE_ENV === 'test';
  return ok ? { available: true } : { available: false, reason: 'environment_not_allowed' };
}
export const isSyntheticSchool = (schoolId: string) => SYNTHETIC_SCHOOL_IDS.includes(schoolId);
export const fixtureAllowedFor = (env: FixtureEnv, schoolId: string) => fixtureAvailability(env).available && isSyntheticSchool(schoolId);
