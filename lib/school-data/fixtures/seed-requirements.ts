// Builds the synthetic requirement data through the REAL model (publish -> materialize -> open form -> validated submit -> staff
// review), so the demo and the tests exercise the same code production would. Deterministic for a given `now`.
import { materializeAssignments } from '../../enrollment-requirements/materialize.ts';
import { publishPacket } from '../../enrollment-requirements/packet.ts';
import { InMemoryRequirementRepo, type RequirementRepo } from '../../enrollment-requirements/repo.ts';
import { transitionAssignment } from '../../enrollment-requirements/transition.ts';
import { openForm, submitRequirement, staffAct, type ActionDeps, type StaffAction } from '../../enrollment-requirements/actions.ts';
import { syntheticNativeCatalog } from '../../enrollment-requirements/native-forms.ts';
import type { Actor, EvidenceProof, PacketConfig, RequirementAssignment } from '../../enrollment-requirements/types.ts';
import type { RequirementEvent } from '../../enrollment-requirements/state.ts';
import { createFixturePort } from '../fixture-adapter.ts';
import * as F from './synthetic-schools.ts';

export const STAFF: Actor = { kind: 'staff', id: 'staff-synthetic-1' };
export const SYSTEM: Actor = { kind: 'system', id: null };
export const SEED_SECRET = 'seed-secret-synthetic';
/** Realistic synthetic answers per native node id (only the fields a parent types; prefilled/locked values come from the server). */
export const DEFAULT_ANSWERS: Record<string, Record<string, string>> = {
  'emergency-contact': { n_ec_name: 'Marisol Vega', n_ec_rel: 'Grandparent', n_ec_phone: '555-0142', n_ec_pickup: 'true' },
  'student-health': { n_allergies: 'None', n_meds: 'None', n_physician: 'Dr. Lena Hart', n_physician_phone: '555-0177', n_immun: 'Yes', n_consent: 'true' },
  'parent-handbook-ack': { n_ack: 'true' },
  'enrollment-agreement': { n_plan: 'Annual', n_start: '2026-09-08', n_agree: 'true' },
  'media-release': { n_consent: 'true' },
  'harbor-enrollment': {},
};

export async function buildSyntheticRequirements<R extends RequirementRepo = InMemoryRequirementRepo>(now: Date, repo: R = new InMemoryRequirementRepo() as unknown as R): Promise<R> {
  const at = now.toISOString();
  const deps: ActionDeps = { port: createFixturePort({ students: F.STUDENTS, enrollments: F.ENROLLMENTS, guardians: F.GUARDIANS, accessRows: F.ACCESS_ROWS }, () => now), repo, forms: syntheticNativeCatalog, now: () => now, tokenSecret: SEED_SECRET, staffDirectory: F.isSyntheticStaff };
  const draft = (schoolId: string, academicYear: string, items: PacketConfig['items']): PacketConfig => ({ id: `${schoolId}:${academicYear}:draft`, schoolId, academicYear, version: 0, status: 'draft', items, publishedAt: null });
  const publish = async (d: PacketConfig) => { const p = publishPacket({ ...d, id: `pk-${d.schoolId.slice(-2)}-${d.academicYear}-${(await repo.listPackets(d.schoolId, d.academicYear)).length + 1}` }, await repo.listPackets(d.schoolId, d.academicYear), at); await repo.savePacket(p); return p; };

  const v1 = await publish(draft(F.SCHOOL_MAPLE, '2026-2027', F.mapleItems(now, 1)));
  const facts = (e: F.FxEnrollment) => ({ schoolId: e.schoolId, studentObjectId: e.studentObjectId, enrollmentObjectId: e.objectId, academicYear: e.academicYear, program: e.program, grade: e.grade, enrollmentType: e.enrollmentType });
  const studentOf = (e: F.FxEnrollment) => F.STUDENTS.find((s) => s.objectId === e.studentObjectId)!;
  const mat = (p: PacketConfig, e: F.FxEnrollment) => materializeAssignments(repo, { packet: p, facts: facts(e), studentPermanentId: studentOf(e).permanentId, enrollmentPermanentId: e.permanentId, now: at });

  await repo.saveException({ schoolId: F.SCHOOL_MAPLE, studentObjectId: F.NOAH.objectId, enrollmentObjectId: null, requirementKey: 'deposit', effect: 'exclude', reason: 'Sibling-discount arrangement approved by the head of school', createdBy: STAFF.id!, createdAt: at });
  await mat(v1, F.E_NOAH);                                                   // Noah is assigned from v1 ...
  const v2 = await publish(draft(F.SCHOOL_MAPLE, '2026-2027', F.mapleItems(now, 2)));   // ... then v2 is published; Noah stays on v1
  await repo.retirePacket(F.SCHOOL_MAPLE, v1.id);
  const prior = await publish(draft(F.SCHOOL_MAPLE, '2025-2026', F.mapleItems(now, 1).filter((i) => ['enrollment_agreement', 'emergency_contact'].includes(i.key)).map((i) => ({ ...i, dueDate: undefined }))));
  const harbor = await publish(draft(F.SCHOOL_HARBOR, '2026-2027', F.harborItems(now)));
  for (const [p, e] of [[v2, F.E_MATEO], [v2, F.E_SOFIA], [prior, F.E_SOFIA_PRIOR], [harbor, F.E_PRIYA]] as const) await mat(p, e);

  const find = async (e: F.FxEnrollment, key: string): Promise<RequirementAssignment> => (await repo.listAssignments(e.schoolId, e.objectId)).find((a) => a.requirementKey === key)!;
  const step = async (e: F.FxEnrollment, key: string, event: RequirementEvent, actor: Actor, o: { reason?: string; evidence?: EvidenceProof } = {}) => {
    const a = await find(e, key); const r = await transitionAssignment(repo, e.schoolId, e.objectId, a.id, event, actor, { at, ...o });
    if (!r.ok) throw new Error(`seed ${e.permanentId}/${key}/${event}: ${r.error}`);
  };
  /** Guardian fills the form exactly as the UI would: open (token + prefill) -> submit what the page posts. */
  const fill = async (g: F.FxGuardian, s: F.FxStudent, e: F.FxEnrollment, key: string, overrides: Record<string, string> = {}) => {
    const a = await find(e, key); const ctx = { schoolId: g.schoolId, parentId: g.parentId };
    const o = await openForm(deps, ctx, s.portalId, e.permanentId, a.id); if (!o.ok) throw new Error(`seed open ${key}: ${o.error}`);
    const raw: Record<string, string> = {}; for (const [id, p] of Object.entries(o.prefill)) raw[id] = p.value;
    const defaults = { ...(DEFAULT_ANSWERS[a.template.ref!.formRef] ?? {}) }; if (a.template.ref!.formRef === 'parent-handbook-ack') defaults.n_signed_name = g.name;
    const r = await submitRequirement(deps, ctx, s.portalId, e.permanentId, a.id, o.token, { ...raw, ...defaults, ...overrides }); if (!r.ok) throw new Error(`seed submit ${key}: ${r.error} ${JSON.stringify((r as { fieldErrors?: unknown }).fieldErrors)}`);
  };
  const staff = (key: string, e: F.FxEnrollment, action: StaffAction, reason?: string, note?: string) => find(e, key).then((a) => staffAct(deps, { schoolId: e.schoolId, staffId: STAFF.id! }, a.id, action, reason, note)).then((r) => { if (!r.ok) throw new Error(`seed staff ${key}/${action}: ${r.error}`); });
  const proof = (type: EvidenceProof['type'], ref: string): EvidenceProof => ({ type, ref, verifiedAt: at, source: 'system' });

  // Mateo (new, K): agreement under review; fee verified; immunization needs corrections; emergency/health/handbook left NOT STARTED for the live demo
  await fill(F.ANA, F.MATEO, F.E_MATEO, 'enrollment_agreement'); await staff('enrollment_agreement', F.E_MATEO, 'begin_review');
  const imm = await find(F.E_MATEO, 'immunization_records');
  await transitionAssignment(repo, F.SCHOOL_MAPLE, F.E_MATEO.objectId, imm.id, 'submit', { kind: 'guardian', id: F.ANA.parentId }, { at, validSubmission: true });
  await step(F.E_MATEO, 'immunization_records', 'begin_review', STAFF);
  await step(F.E_MATEO, 'immunization_records', 'request_corrections', STAFF, { reason: 'Page 2 of the record is cut off; please re-upload.' });
  await step(F.E_MATEO, 'application_fee', 'verify_evidence', SYSTEM, { evidence: proof('payment_provider', 'pay_synthetic_001') });
  // Sofia 2026-27 (returning, grade 3): emergency done; health awaiting staff; agreement approved; contract verified; deposit waived; placement expired
  await fill(F.ANA, F.SOFIA, F.E_SOFIA, 'emergency_contact'); await fill(F.ANA, F.SOFIA, F.E_SOFIA, 'student_health', { n_conditions: 'Asthma' });
  await fill(F.ANA, F.SOFIA, F.E_SOFIA, 'enrollment_agreement'); await staff('enrollment_agreement', F.E_SOFIA, 'begin_review'); await staff('enrollment_agreement', F.E_SOFIA, 'approve');
  await step(F.E_SOFIA, 'reenrollment_contract', 'verify_evidence', SYSTEM, { evidence: proof('contract_provider', 'ctr_synthetic_001') });
  await step(F.E_SOFIA, 'deposit', 'waive', STAFF, { reason: 'Deposit waived: sibling of a current staff member.' });
  await step(F.E_SOFIA, 'grade_placement_verification', 'expire', SYSTEM);
  // Sofia 2025-26: both completed
  await fill(F.ANA, F.SOFIA, F.E_SOFIA_PRIOR, 'enrollment_agreement'); await staff('enrollment_agreement', F.E_SOFIA_PRIOR, 'begin_review'); await staff('enrollment_agreement', F.E_SOFIA_PRIOR, 'approve');
  await fill(F.ANA, F.SOFIA, F.E_SOFIA_PRIOR, 'emergency_contact');
  // Noah (v1): emergency contact done
  await fill(F.CARLA, F.NOAH, F.E_NOAH, 'emergency_contact');
  return repo;
}
