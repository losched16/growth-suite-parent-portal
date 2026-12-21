// Server-side wiring for the demo pages. Only reachable through fixtureAllowedFor(); everything here is SYNTHETIC.
import { createFixturePort } from '../school-data/fixture-adapter.ts';
import { ACCESS_ROWS, ENROLLMENTS, GUARDIANS, STUDENTS, type FxGuardian } from '../school-data/fixtures/synthetic-schools.ts';
import { buildSyntheticRequirements } from '../school-data/fixtures/seed-requirements.ts';
import type { InMemoryRequirementRepo } from '../enrollment-requirements/repo.ts';
import { fixtureAvailability, fixtureAllowedFor } from '../school-data/fixture-guard.ts';
import { readGuardian, readStaff } from './session.ts';
import { syntheticNativeCatalog } from '../enrollment-requirements/native-forms.ts';
import { isSyntheticStaff, type FxStaff } from '../school-data/fixtures/synthetic-schools.ts';
import type { ActionDeps } from '../enrollment-requirements/actions.ts';
import type { SchoolDataPort } from '../school-data/port.ts';
import { seedCedar, fixtureSchoolName, fixtureStaffFacts } from '../school-data/fixtures/seed-s4.ts';
import { LocalDiskDocumentStore, type PrivateDocumentStore } from '../enrollment-documents/storage.ts';
import { NotConfiguredScanner } from '../enrollment-documents/scanner.ts';
import type { DocDeps } from '../enrollment-documents/actions.ts';

export const demoEnabled = () => fixtureAvailability(process.env).available;
// Pinned on globalThis: Next bundles pages and route handlers separately, and BOTH must see the same synthetic in-memory repo and store.
const G = globalThis as unknown as { __gsDemoRepo?: Promise<InMemoryRequirementRepo>; __gsDemoStore?: PrivateDocumentStore };
/** SYNTHETIC local private store (outside the app directory, never public). Only constructed when the demo guard allows it. */
export const docStore = (): PrivateDocumentStore => (G.__gsDemoStore ??= new LocalDiskDocumentStore());
export interface Demo { port: SchoolDataPort; repo: InMemoryRequirementRepo; now: Date }
export async function demo(): Promise<Demo> {
  G.__gsDemoRepo ??= buildSyntheticRequirements(new Date()).then(async (r) => { await seedCedar(r, new Date(), docStore()); return r; });
  return { port: createFixturePort({ students: STUDENTS, enrollments: ENROLLMENTS, guardians: GUARDIANS, accessRows: ACCESS_ROWS }), repo: await G.__gsDemoRepo, now: new Date() };
}
/** The signed-in synthetic guardian, or null. Also re-checks the guard for the guardian's school. */
export function demoGuardian(cookie: string | undefined): FxGuardian | null {
  const g = readGuardian(cookie);
  return g && fixtureAllowedFor(process.env, g.schoolId) ? g : null;
}

export async function actionDeps(): Promise<ActionDeps> {
  const d = await demo();
  return { port: d.port, repo: d.repo, forms: syntheticNativeCatalog, now: () => new Date(), tokenSecret: process.env.PARENT_SESSION_SECRET || 'synthetic-demo-only', staffDirectory: isSyntheticStaff, staffFacts: fixtureStaffFacts, schoolName: fixtureSchoolName };
}
/** Document deps for the demo. No malware scanner exists here: files are labelled "not malware-scanned" and staff review is explicitly allowed for the synthetic demo only. */
export async function docDeps(): Promise<DocDeps> {
  return { ...(await actionDeps()), store: docStore(), scanner: new NotConfiguredScanner(), unscanned: 'allow_staff_review' };
}
export function demoStaff(cookie: string | undefined): FxStaff | null {
  const s = readStaff(cookie);
  return s && fixtureAllowedFor(process.env, s.schoolId) ? s : null;
}
