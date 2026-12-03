// Tenant + family authorization for every Votel-backed form action.
//
// Everything authoritative is DERIVED SERVER-SIDE from:
//   (1) the verified parent session claims (parent_id / school_id / family_id),
//   (2) DB rows (parent, student, assignment, approved import, account mapping).
// The request may name only an assignment id and (optionally) a student id; both
// are treated as untrusted selectors and re-verified against the claims. A
// contact id, account id or contact-field mapping supplied by the browser is
// never read.

import { adaptVotelForm, classifyContactField, type AdaptedBlock } from './form-adapter.ts';
import type { MappingRepo } from './repo.ts';
import type { FormAssignment, ImportedForm, StudentRef } from './types.ts';

export type AuthzCode =
  | 'parent_not_found' | 'school_mismatch' | 'family_mismatch'
  | 'assignment_not_found' | 'assignment_not_open' | 'assignment_scope_mismatch'
  | 'student_required' | 'student_not_found' | 'student_not_in_family' | 'student_forbidden' | 'student_mismatch' | 'student_slot_missing'
  | 'no_account' | 'form_not_approved' | 'contact_unmapped';

export class VotelAuthzError extends Error {
  readonly code: AuthzCode;
  constructor(code: AuthzCode) { super(`authz:${code}`); this.name = 'VotelAuthzError'; this.code = code; }
}

/** The ONLY identity input: claims from verifySession(). */
export interface SessionClaims { parent_id: string; school_id: string; family_id: string }
export interface VotelRequest { assignmentId: string; studentId?: string | null }

export interface AuthorizedContext {
  schoolId: string;
  familyId: string;
  parentId: string;
  accountId: string;
  assignment: FormAssignment;
  form: ImportedForm;
  blocks: AdaptedBlock[];
  /** node id -> contact field (server-derived from the approved import). */
  mappings: Record<string, string>;
  student: StudentRef | null;
  /** Contact holding standard fields for THIS parent (prefill only). */
  ownContactId: string;
  /** Contact holding family/student custom fields (the family primary's). Only target of writes. */
  familyContactId: string;
  /** Student slots this parent may read/write in this request. */
  allowedSlots: ReadonlySet<number>;
}

export async function authorizeVotelRequest(claims: SessionClaims, req: VotelRequest, repo: MappingRepo): Promise<AuthorizedContext> {
  const parent = await repo.getParent(claims.parent_id);
  if (!parent) throw new VotelAuthzError('parent_not_found');
  if (parent.schoolId !== claims.school_id) throw new VotelAuthzError('school_mismatch');
  if (parent.familyId !== claims.family_id) throw new VotelAuthzError('family_mismatch');

  const assignment = await repo.getAssignment(req.assignmentId);
  if (!assignment) throw new VotelAuthzError('assignment_not_found');
  if (assignment.schoolId !== parent.schoolId) throw new VotelAuthzError('assignment_not_found'); // never confirm cross-tenant existence
  if (assignment.status !== 'published') throw new VotelAuthzError('assignment_not_open');
  if (assignment.familyId !== null && assignment.familyId !== parent.familyId) throw new VotelAuthzError('assignment_scope_mismatch');

  const account = await repo.getSchoolAccount(parent.schoolId);
  if (!account) throw new VotelAuthzError('no_account');

  const form = await repo.getApprovedImport(parent.schoolId, assignment.votelFormId, assignment.version);
  if (!form || form.status !== 'approved') throw new VotelAuthzError('form_not_approved');
  const adapted = adaptVotelForm({ id: form.votelFormId, name: '', slug: '', status: 'published', version: form.version, nodes: form.nodes });
  if (!adapted.report.ok) throw new VotelAuthzError('form_not_approved');

  // ---- student scoping ----
  let student: StudentRef | null = null;
  const requested = req.studentId ?? null;
  if (assignment.studentId !== null) {
    if (requested !== null && requested !== assignment.studentId) throw new VotelAuthzError('student_mismatch');
    student = await loadStudentFor(parent.familyId, parent.parentId, assignment.studentId, repo);
  } else if (requested !== null) {
    student = await loadStudentFor(parent.familyId, parent.parentId, requested, repo);
  }

  let allowedSlots: Set<number>;
  if (student) {
    if (student.slot === null) throw new VotelAuthzError('student_slot_missing');
    allowedSlots = new Set([student.slot]);
  } else {
    // Family-level request: only the students this parent may access.
    allowedSlots = new Set();
    for (const s of await repo.listFamilyStudents(parent.familyId)) {
      if (s.familyId !== parent.familyId || s.slot === null) continue;
      if (await repo.parentMayAccessStudent(parent.parentId, s.id)) allowedSlots.add(s.slot);
    }
  }

  // ---- contact derivation (DB only) ----
  const primary = parent.isPrimary ? parent : await repo.getFamilyPrimary(parent.familyId);
  if (!parent.votelContactId || !primary?.votelContactId) throw new VotelAuthzError('contact_unmapped');
  if (primary.familyId !== parent.familyId || primary.schoolId !== parent.schoolId) throw new VotelAuthzError('family_mismatch');

  return {
    schoolId: parent.schoolId, familyId: parent.familyId, parentId: parent.parentId,
    accountId: account.votelAccountId, assignment, form,
    blocks: adapted.blocks, mappings: adapted.mappings, student,
    ownContactId: parent.votelContactId, familyContactId: primary.votelContactId, allowedSlots,
  };
}

async function loadStudentFor(familyId: string, parentId: string, studentId: string, repo: MappingRepo): Promise<StudentRef> {
  const s = await repo.getStudent(studentId);
  if (!s) throw new VotelAuthzError('student_not_found');
  if (s.familyId !== familyId) throw new VotelAuthzError('student_not_in_family');
  if (!(await repo.parentMayAccessStudent(parentId, s.id))) throw new VotelAuthzError('student_forbidden');
  return s;
}

/** Is this contact field readable/writable in this request's scope? Student-slot fields are gated by slot. */
export function fieldInScope(ctx: Pick<AuthorizedContext, 'allowedSlots'>, contactField: string): boolean {
  const c = classifyContactField(contactField);
  if (c.kind === 'invalid') return false;
  if (c.kind === 'student_slot') return ctx.allowedSlots.has(c.slot);
  return true;
}
