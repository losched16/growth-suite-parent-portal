// Builds the synthetic requirement data through the REAL model (publish -> materialize -> state machine), so the demo and the
// tests exercise the same code production would. Deterministic for a given `now`.
import { materializeAssignments } from '../../enrollment-requirements/materialize.ts';
import { publishPacket } from '../../enrollment-requirements/packet.ts';
import { InMemoryRequirementRepo, type RequirementRepo } from '../../enrollment-requirements/repo.ts';
import { transitionAssignment } from '../../enrollment-requirements/transition.ts';
import type { Actor, EvidenceProof, PacketConfig, RequirementAssignment } from '../../enrollment-requirements/types.ts';
import type { RequirementEvent } from '../../enrollment-requirements/state.ts';
import * as F from './synthetic-schools.ts';

export const STAFF: Actor = { kind: 'staff', id: 'staff-synthetic-1' };
export const SYSTEM: Actor = { kind: 'system', id: null };
const guardianOf = (id: string): Actor => ({ kind: 'guardian', id });

export async function buildSyntheticRequirements<R extends RequirementRepo = InMemoryRequirementRepo>(now: Date, repo: R = new InMemoryRequirementRepo() as unknown as R): Promise<R> {
  const at = now.toISOString();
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
  const prior = await publish(draft(F.SCHOOL_MAPLE, '2025-2026', F.mapleItems(now, 1).filter((i) => ['enrollment_agreement', 'health_form'].includes(i.key)).map((i) => ({ ...i, dueDate: undefined }))));
  const harbor = await publish(draft(F.SCHOOL_HARBOR, '2026-2027', F.harborItems(now)));
  for (const [p, e] of [[v2, F.E_MATEO], [v2, F.E_SOFIA], [prior, F.E_SOFIA_PRIOR], [harbor, F.E_PRIYA]] as const) await mat(p, e);

  const find = async (e: F.FxEnrollment, key: string): Promise<RequirementAssignment> => (await repo.listAssignments(e.schoolId, e.objectId)).find((a) => a.requirementKey === key)!;
  const step = async (e: F.FxEnrollment, key: string, event: RequirementEvent, actor: Actor, o: { reason?: string; validSubmission?: boolean; evidence?: EvidenceProof } = {}) => {
    const a = await find(e, key); const r = await transitionAssignment(repo, e.schoolId, e.objectId, a.id, event, actor, { at, ...o });
    if (!r.ok) throw new Error(`seed ${e.permanentId}/${key}/${event}: ${r.error}`);
  };
  const ana = guardianOf(F.ANA.parentId), carla = guardianOf(F.CARLA.parentId);
  const proof = (type: EvidenceProof['type'], ref: string): EvidenceProof => ({ type, ref, verifiedAt: at, source: 'system' });

  // Mateo (new, K): completed + under review + corrections + verified payment + untouched
  await step(F.E_MATEO, 'health_form', 'submit', ana, { validSubmission: true });
  await step(F.E_MATEO, 'enrollment_agreement', 'submit', ana, { validSubmission: true }); await step(F.E_MATEO, 'enrollment_agreement', 'begin_review', STAFF);
  await step(F.E_MATEO, 'immunization_records', 'submit', ana, { validSubmission: true }); await step(F.E_MATEO, 'immunization_records', 'begin_review', STAFF);
  await step(F.E_MATEO, 'immunization_records', 'request_corrections', STAFF, { reason: 'Page 2 of the record is cut off; please re-upload.' });
  await step(F.E_MATEO, 'application_fee', 'verify_evidence', SYSTEM, { evidence: proof('payment_provider', 'pay_synthetic_001') });
  // Sofia 2026-27 (returning, grade 3): approved, in progress, verified contract, waived deposit, expired placement
  await step(F.E_SOFIA, 'enrollment_agreement', 'submit', ana, { validSubmission: true }); await step(F.E_SOFIA, 'enrollment_agreement', 'approve', STAFF);
  await step(F.E_SOFIA, 'health_form', 'start', ana);
  await step(F.E_SOFIA, 'reenrollment_contract', 'verify_evidence', SYSTEM, { evidence: proof('contract_provider', 'ctr_synthetic_001') });
  await step(F.E_SOFIA, 'deposit', 'waive', STAFF, { reason: 'Deposit waived: sibling of a current staff member.' });
  await step(F.E_SOFIA, 'grade_placement_verification', 'expire', SYSTEM);
  // Sofia 2025-26: both completed
  await step(F.E_SOFIA_PRIOR, 'enrollment_agreement', 'submit', ana, { validSubmission: true }); await step(F.E_SOFIA_PRIOR, 'enrollment_agreement', 'approve', STAFF);
  await step(F.E_SOFIA_PRIOR, 'health_form', 'submit', ana, { validSubmission: true });
  // Noah (v1): health done
  await step(F.E_NOAH, 'health_form', 'submit', carla, { validSubmission: true });
  return repo;
}
