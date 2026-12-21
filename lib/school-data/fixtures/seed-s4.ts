// S4 synthetic seed for the third school (Cedar Ridge). Like seed-requirements.ts it drives the REAL actions (open -> upload/submit ->
// staff review), so the demo and the tests exercise the same code production would. Every file is a synthetic factory output.
import { materializeAssignments } from '../../enrollment-requirements/materialize.ts';
import { publishPacket } from '../../enrollment-requirements/packet.ts';
import type { InMemoryRequirementRepo, RequirementRepo } from '../../enrollment-requirements/repo.ts';
import { openForm, submitRequirement, staffAct, type ActionDeps } from '../../enrollment-requirements/actions.ts';
import { syntheticNativeCatalog } from '../../enrollment-requirements/native-forms.ts';
import type { StaffFact } from '../../enrollment-requirements/queue.ts';
import type { PacketConfig, RequirementAssignment } from '../../enrollment-requirements/types.ts';
import { openUpload, uploadDocument, staffDocumentAct, type DocDeps } from '../../enrollment-documents/actions.ts';
import { MemoryDocumentStore, type PrivateDocumentStore } from '../../enrollment-documents/storage.ts';
import { NotConfiguredScanner, TestDoubleScanner, EICAR, type MalwareScanner } from '../../enrollment-documents/scanner.ts';
import { syntheticJpeg, syntheticPdf, syntheticPng } from '../../enrollment-documents/testing.ts';
import { createFixturePort } from '../fixture-adapter.ts';
import * as F from './synthetic-schools.ts';

export const S4_SECRET = 'seed-secret-synthetic';
export const fixturePort = (now: () => Date) => createFixturePort({ students: F.STUDENTS, enrollments: F.ENROLLMENTS, guardians: F.GUARDIANS, accessRows: F.ACCESS_ROWS }, now);
export const fixtureStaffFacts = (schoolId: string): StaffFact[] => F.ENROLLMENTS.filter((e) => e.schoolId === schoolId).flatMap((e) => {
  const s = F.STUDENTS.find((x) => x.objectId === e.studentObjectId);
  return s && s.schoolId === schoolId ? [{ studentObjectId: s.objectId, enrollmentObjectId: e.objectId, studentName: `${s.firstName} ${s.lastName}`, studentPermanentId: s.permanentId, enrollmentPermanentId: e.permanentId, academicYear: e.academicYear, grade: e.grade, program: e.program, enrollmentType: e.enrollmentType }] : [];
});
export const fixtureSchoolName = (id: string) => F.SCHOOLS.find((s) => s.id === id)?.name ?? id;

export function s4Deps(repo: RequirementRepo, now: () => Date, o: Partial<DocDeps> = {}): DocDeps {
  return {
    port: fixturePort(now), repo, forms: syntheticNativeCatalog, now, tokenSecret: S4_SECRET, staffDirectory: F.isSyntheticStaff, staffFacts: fixtureStaffFacts, schoolName: fixtureSchoolName,
    store: new MemoryDocumentStore(), scanner: new NotConfiguredScanner(), unscanned: 'allow_staff_review', ...o,
  };
}

export const CEDAR_STAFF = { schoolId: F.SCHOOL_CEDAR, staffId: 'staff-synthetic-3' };
export const CEDAR_DOC = { pdf: () => syntheticPdf('SYNTHETIC SAMPLE - birth record'), png: () => syntheticPng(), jpeg: () => syntheticJpeg() };

export async function seedCedar<R extends RequirementRepo = InMemoryRequirementRepo>(repo: R, now: Date, store: PrivateDocumentStore = new MemoryDocumentStore()): Promise<{ repo: R; deps: DocDeps }> {
  const at = now.toISOString();
  const d = s4Deps(repo, () => now, { store });
  const draft: PacketConfig = { id: `${F.SCHOOL_CEDAR}:2026-2027:draft`, schoolId: F.SCHOOL_CEDAR, academicYear: '2026-2027', version: 0, status: 'draft', items: F.cedarItems(now), publishedAt: null };
  const pk = publishPacket({ ...draft, id: 'pk-cedar-2026-1' }, [], at); await repo.savePacket(pk);
  const prior = publishPacket({ ...draft, id: 'pk-cedar-2025-1', academicYear: '2025-2026', items: F.cedarItems(now).filter((i) => i.key === 'immunization_record').map((i) => ({ ...i, dueDate: undefined })) }, [], at); await repo.savePacket(prior);
  const facts = (e: F.FxEnrollment) => ({ schoolId: e.schoolId, studentObjectId: e.studentObjectId, enrollmentObjectId: e.objectId, academicYear: e.academicYear, program: e.program, grade: e.grade, enrollmentType: e.enrollmentType });
  const stu = (e: F.FxEnrollment) => F.STUDENTS.find((s) => s.objectId === e.studentObjectId)!;
  for (const [p, e] of [[pk, F.E_LINH], [pk, F.E_MINH], [pk, F.E_INES], [pk, F.E_TOMAS], [pk, F.E_WREN], [prior, F.E_MINH_PRIOR]] as const)
    await materializeAssignments(repo, { packet: p, facts: facts(e), studentPermanentId: stu(e).permanentId, enrollmentPermanentId: e.permanentId, now: at });
  const find = async (e: F.FxEnrollment, key: string): Promise<RequirementAssignment> => (await repo.listAssignments(e.schoolId, e.objectId)).find((a) => a.requirementKey === key)!;
  const upload = async (g: F.FxGuardian, e: F.FxEnrollment, key: string, name: string, bytes: Buffer, mime: string, scanner?: MalwareScanner) => {
    const a = await find(e, key); const ctx = { schoolId: g.schoolId, parentId: g.parentId }; const dd = scanner ? { ...d, scanner } : d;
    const o = await openUpload(dd, ctx, stu(e).portalId, e.permanentId, a.id); if (!o.ok) throw new Error(`seed openUpload ${key}: ${o.error}`);
    return uploadDocument(dd, ctx, stu(e).portalId, e.permanentId, a.id, o.token, { name, declaredMime: mime, bytes });
  };
  const must = <T extends { ok: boolean }>(r: T, what: string) => { if (!r.ok) throw new Error(`seed ${what}: ${JSON.stringify(r)}`); return r; };
  const review = async (e: F.FxEnrollment, key: string, action: 'begin_review' | 'approve' | 'request_corrections' | 'waive', reason?: string, internalNote?: string) => {
    const a = await find(e, key);
    if (action === 'approve' || action === 'request_corrections') {
      const latest = (await repo.listDocumentVersions(e.schoolId, a.id)).at(-1)!;
      return must(await staffDocumentAct(d, CEDAR_STAFF, a.id, action, { versionId: latest.id, reason, internalNote }), `${key}/${action}`);
    }
    return must(await staffDocumentAct(d, CEDAR_STAFF, a.id, action, { reason, internalNote }), `${key}/${action}`);
  };

  // Linh (K, new): birth certificate awaiting review; immunization sent back once, then REPLACED (v2 awaiting review again)
  must(await upload(F.PAULA, F.E_LINH, 'birth_certificate', 'Linh birth certificate.pdf', CEDAR_DOC.pdf(), 'application/pdf'), 'linh birth');
  must(await upload(F.PAULA, F.E_LINH, 'immunization_record', 'immunizations scan.png', CEDAR_DOC.png(), 'image/png'), 'linh imm v1');
  await review(F.E_LINH, 'immunization_record', 'begin_review');
  await review(F.E_LINH, 'immunization_record', 'request_corrections', 'The scan is too dark to read the dates. Please upload a brighter copy.', 'Blurry; second time this week a family sent a dark phone scan.');
  must(await upload(F.PAULA, F.E_LINH, 'immunization_record', 'immunizations scan 2.jpg', CEDAR_DOC.jpeg(), 'image/jpeg'), 'linh imm v2');
  // Minh (4, returning): immunization APPROVED, intake form completed (conditional answers), "other documents" waived
  must(await upload(F.PAULA, F.E_MINH, 'immunization_record', 'minh-immunizations.pdf', syntheticPdf('SYNTHETIC SAMPLE - immunizations'), 'application/pdf'), 'minh imm');
  await review(F.E_MINH, 'immunization_record', 'begin_review'); await review(F.E_MINH, 'immunization_record', 'approve', undefined, 'Matches the state registry printout.');
  {
    const a = await find(F.E_MINH, 'health_transport_intake'); const ctx = { schoolId: F.PAULA.schoolId, parentId: F.PAULA.parentId };
    const o = await openForm(d, ctx, F.MINH.portalId, F.E_MINH.permanentId, a.id); if (!o.ok) throw new Error('seed open intake');
    const raw: Record<string, string> = {}; for (const [id, p] of Object.entries(o.prefill)) raw[id] = p.value;
    must(await submitRequirement(d, ctx, F.MINH.portalId, F.E_MINH.permanentId, a.id, o.token, { ...raw, n_allergy: 'No', n_transport: 'Bus', n_bus_route: 'B-12', n_last_physical: '2026-08-15', n_policy: 'AB123456', n_notes: 'No additional notes.', n_consent: 'true' }), 'minh intake');
  }
  must(await review(F.E_MINH, 'other_documents', 'waive', 'No additional documents are needed for a returning student.'), 'minh waive');
  // Ines (7, new): birth certificate approved; immunization + previous school records awaiting review
  must(await upload(F.RAUL, F.E_INES, 'birth_certificate', 'Ines birth cert.pdf', CEDAR_DOC.pdf(), 'application/pdf'), 'ines birth');
  await review(F.E_INES, 'birth_certificate', 'begin_review'); await review(F.E_INES, 'birth_certificate', 'approve');
  must(await upload(F.RAUL, F.E_INES, 'immunization_record', 'ines-immunizations.pdf', syntheticPdf('SYNTHETIC SAMPLE - immunizations'), 'application/pdf'), 'ines imm');
  must(await upload(F.RAUL, F.E_INES, 'previous_school_records', 'transcript 2025.pdf', syntheticPdf('SYNTHETIC SAMPLE - transcript'), 'application/pdf'), 'ines records');
  await review(F.E_INES, 'previous_school_records', 'begin_review');
  await review(F.E_INES, 'previous_school_records', 'request_corrections', 'Please include the final-semester grade report (page 3 is missing).', 'Transcript stops at December.');
  // Wren (K, new): the upload is QUARANTINED by the (test-double) scanner: kept as evidence, never released, requirement NOT submitted
  const bad = await upload(F.JUNE, F.E_WREN, 'immunization_record', 'wren-immunizations.pdf', syntheticPdf('SYNTHETIC SAMPLE', ` ${EICAR}`), 'application/pdf', new TestDoubleScanner('clean'));
  if (bad.ok || bad.error !== 'file_quarantined') throw new Error('seed: expected quarantine');
  // Tomas (2, returning): nothing started (all outstanding)
  void staffAct; void (null as unknown as ActionDeps);
  return { repo, deps: d };
}
