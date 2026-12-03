// Synthetic fixtures + in-memory fakes. NO real contact data. The form mirrors the
// shape of the real sandbox form (9 mapped nodes + submit button) as observed on 2026-12-03.
import type { MappingRepo, SubmissionRepo, SubmissionRow, NewSubmission } from '../repo.ts';
import type { FormAssignment, ImportedForm, ParentContactMap, StudentRef, SyncStatus, VotelForm, VotelLead, VotelNode } from '../types.ts';
import { VotelApiError, VotelWriteBlockedError } from '../client.ts';
import type { SyncDeps } from '../sync.ts';

export const ID = {
  school: '11111111-1111-4111-8111-111111111111',
  otherSchool: '22222222-2222-4222-8222-222222222222',
  famA: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  famB: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  parentA: 'a0000000-0000-4000-8000-00000000000a',
  parentA2: 'a0000000-0000-4000-8000-0000000000a2',   // co-parent in family A (not primary)
  parentB: 'b0000000-0000-4000-8000-00000000000b',
  contactA: 'ca000000-0000-4000-8000-0000000000ca',
  contactA2: 'ca000000-0000-4000-8000-0000000000a2',
  contactB: 'cb000000-0000-4000-8000-0000000000cb',
  stuA1: 'd1000000-0000-4000-8000-0000000000a1',
  stuA2: 'd2000000-0000-4000-8000-0000000000a2',
  stuB1: 'd3000000-0000-4000-8000-0000000000b1',
  formId: '3b45cea2-5cf7-4335-975e-266440f8995f',
  assignFamily: 'e0000000-0000-4000-8000-0000000000f1',
  assignStu1: 'e0000000-0000-4000-8000-0000000000f2',
  assignFamB: 'e0000000-0000-4000-8000-0000000000f3',
  account: '30e29ef3-ec18-4f86-a520-1658744681bb',
};

export const NODES: VotelNode[] = [
  { id: 'n_first', type: 'first_name', label: 'First Name', contactField: 'first_name', style: { width: 'full' } },
  { id: 'n_last', type: 'last_name', label: 'Last Name', contactField: 'last_name' },
  { id: 'n_email', type: 'email', label: 'Email Address', contactField: 'email' },
  { id: 'n_phone', type: 'phone', label: 'Phone Number', contactField: 'phone' },
  { id: 'n_s1f', type: 'first_name', label: 'Student 1 First Name', contactField: 'custom_student_1_first_name' },
  { id: 'n_s1l', type: 'last_name', label: 'Student 1 Last Name', contactField: 'custom_student_1_last_name' },
  { id: 'n_s1a', type: 'textarea', label: 'Student 1 Allergies', contactField: 'custom_student_1_allergies' },
  { id: 'n_s2a', type: 'textarea', label: 'Student 2 Allergies', contactField: 'custom_student_2_allergies' },
  { id: 'n_ecn', type: 'text', label: 'Emergency Contact Name', contactField: 'custom_emergency_contact_name' },
  { id: 'n_ecp', type: 'phone', label: 'Emergency Contact Phone', contactField: 'custom_emergency_contact_phone' },
  { id: 'n_notes', type: 'textarea', label: 'Anything else (submission only)' },            // unmapped
  { id: 'n_consent', type: 'consent', label: 'Consent', consentText: 'I agree' },
  { id: 'n_btn', type: 'button', label: 'Submit', buttonOptions: { text: 'Submit', action: 'submit' } },
];

export const WRITABLE = [
  'custom_student_1_first_name', 'custom_student_1_last_name', 'custom_student_1_allergies',
  'custom_student_2_allergies', 'custom_emergency_contact_name', 'custom_emergency_contact_phone',
];

export function importedForm(over: Partial<ImportedForm> = {}): ImportedForm {
  return { votelFormId: ID.formId, version: '1.1', schemaHash: 'h', status: 'approved', nodes: NODES, writableContactFields: WRITABLE, ...over };
}
export function sandboxForm(over: Partial<VotelForm> = {}): VotelForm {
  return { id: ID.formId, name: 'Synthetic Test Form', slug: 'UcQS', status: 'published', version: 1.1, nodes: NODES, ...over };
}

export function lead(id: string, over: Partial<VotelLead> = {}): VotelLead {
  return {
    id, email: 'parent@example.invalid', first_name: 'Pat', last_name: 'Tester', phone: '555-0100',
    custom_fields: {
      custom_student_1_first_name: 'Ann', custom_student_1_last_name: 'Tester', custom_student_1_allergies: 'Peanuts',
      custom_student_2_first_name: 'Ben', custom_student_2_last_name: 'Tester', custom_student_2_allergies: 'None',
      custom_emergency_contact_name: 'Sam Tester', custom_emergency_contact_phone: '555-0199',
      custom_grade: '3',
    },
    ...over,
  };
}

// ---- fake Votel ------------------------------------------------------------
export type WriteMode =
  | 'ok' | 'ok_but_ignored' | 'http400' | 'http500_applied' | 'http500_not_applied' | 'timeout_applied'
  | 'clobber_siblings' | 'blocked' | 'ok_then_readback_fails';

export class FakeVotel {
  leads = new Map<string, VotelLead>();
  mode: WriteMode = 'ok';
  writes: Array<{ contactId: string; fields: Record<string, string> }> = [];
  reads: string[] = [];
  failReads = false;
  private readbackBroken = false;
  async getLead(id: string): Promise<VotelLead> {
    this.reads.push(id);
    if (this.failReads || this.readbackBroken) throw new VotelApiError('GET', `/leads/${id}`, 503);
    const l = this.leads.get(id);
    if (!l) throw new VotelApiError('GET', `/leads/${id}`, 404);
    return structuredClone(l);
  }
  async writeLeadCustomFields(contactId: string, fields: Record<string, string>): Promise<number> {
    if (this.mode === 'blocked') throw new VotelWriteBlockedError('writes are disabled');
    this.writes.push({ contactId, fields: { ...fields } });
    const l = this.leads.get(contactId);
    if (!l) throw new VotelApiError('PATCH', `/leads/${contactId}/view`, 404);
    const apply = () => { l.custom_fields = { ...l.custom_fields, ...fields }; };
    switch (this.mode) {
      case 'ok': apply(); return 200;
      case 'ok_then_readback_fails': apply(); this.readbackBroken = true; return 200;
      case 'ok_but_ignored': return 200;
      case 'http400': throw new VotelApiError('PATCH', `/leads/${contactId}/view`, 400);
      case 'http500_applied': apply(); throw new VotelApiError('PATCH', `/leads/${contactId}/view`, 500);
      case 'http500_not_applied': throw new VotelApiError('PATCH', `/leads/${contactId}/view`, 500);
      case 'timeout_applied': apply(); throw new VotelApiError('PATCH', `/leads/${contactId}/view`, 0, 'network error or timeout');
      case 'clobber_siblings': l.custom_fields = { ...fields }; return 200;   // simulates a destructive PUT-like replace
      default: return 200;
    }
  }
}

// ---- in-memory repos -------------------------------------------------------
export class FakeMapping implements MappingRepo {
  parents = new Map<string, ParentContactMap>();
  students = new Map<string, StudentRef>();
  assignments = new Map<string, FormAssignment>();
  imports: ImportedForm[] = [];
  accounts = new Map<string, string>();
  restricted = new Map<string, Set<string>>();      // parentId -> allowed student ids
  async getSchoolAccount(schoolId: string) { const a = this.accounts.get(schoolId); return a ? { schoolId, votelAccountId: a } : null; }
  async getParent(id: string) { return this.parents.get(id) ?? null; }
  async getFamilyPrimary(familyId: string) { return [...this.parents.values()].find((p) => p.familyId === familyId && p.isPrimary) ?? null; }
  async getStudent(id: string) { return this.students.get(id) ?? null; }
  async listFamilyStudents(familyId: string) { return [...this.students.values()].filter((s) => s.familyId === familyId); }
  async parentMayAccessStudent(parentId: string, studentId: string) { const r = this.restricted.get(parentId); return !r || r.has(studentId); }
  async getAssignment(id: string) { return this.assignments.get(id) ?? null; }
  async getApprovedImport(schoolId: string, formId: string, version: string) {
    return this.imports.find((i) => i.votelFormId === formId && i.version === version && i.status === 'approved') ?? null;
  }
}

export class FakeSubs implements SubmissionRepo {
  rows = new Map<string, SubmissionRow>();
  private n = 0;
  clock: () => Date = () => new Date();
  files: Array<{ fieldKey: string; originalFilename: string; sizeBytes: number }> = [];
  async insertIdempotent(r: NewSubmission, files: Array<{ fieldKey: string; originalFilename: string; sizeBytes: number }> = []) {
    const key = `${r.parentId}|${r.assignmentId}|${r.studentId ?? '-'}|${r.idempotencyKey}`;
    for (const row of this.rows.values()) {
      if (`${row.parentId}|${row.assignmentId}|${row.studentId ?? '-'}|${row.idempotencyKey}` === key) return { submission: structuredClone(row), created: false };
    }
    const t = this.clock();
    const row: SubmissionRow = { ...structuredClone(r), id: `sub-${++this.n}`, attempts: 0, nextAttemptAt: null, lastError: null, verifiedAt: null, createdAt: t, updatedAt: t };
    this.rows.set(row.id, row);
    for (const f of files) this.files.push({ fieldKey: f.fieldKey, originalFilename: f.originalFilename, sizeBytes: f.sizeBytes });
    return { submission: structuredClone(row), created: true };
  }
  async get(id: string) { const r = this.rows.get(id); return r ? structuredClone(r) : null; }
  async transition(id: string, from: SyncStatus[], to: SyncStatus, update: Parameters<SubmissionRepo['transition']>[3] = {}) {
    const r = this.rows.get(id);
    if (!r || !from.includes(r.syncStatus)) return false;
    r.syncStatus = to; r.updatedAt = this.clock();
    if (update.patch !== undefined) r.patch = update.patch;
    if (update.attempts !== undefined) r.attempts = update.attempts;
    if (update.nextAttemptAt !== undefined) r.nextAttemptAt = update.nextAttemptAt;
    if (update.lastError !== undefined) r.lastError = update.lastError;
    if (update.verifiedAt !== undefined) r.verifiedAt = update.verifiedAt;
    return true;
  }
  async listDue(now: Date, staleBefore: Date, limit: number) {
    return [...this.rows.values()].filter((r) =>
      ((r.syncStatus === 'pending' || r.syncStatus === 'failed') && (!r.nextAttemptAt || r.nextAttemptAt <= now)) ||
      r.syncStatus === 'unverified' || (r.syncStatus === 'in_flight' && r.updatedAt < staleBefore),
    ).slice(0, limit).map((r) => structuredClone(r));
  }
}

/** Standard world: family A (primary parentA + co-parent), family B (an unrelated family), one school. */
export function world() {
  const mapping = new FakeMapping();
  const subs = new FakeSubs();
  const votel = new FakeVotel();
  mapping.accounts.set(ID.school, ID.account);
  mapping.parents.set(ID.parentA, { parentId: ID.parentA, familyId: ID.famA, schoolId: ID.school, isPrimary: true, votelContactId: ID.contactA });
  mapping.parents.set(ID.parentA2, { parentId: ID.parentA2, familyId: ID.famA, schoolId: ID.school, isPrimary: false, votelContactId: ID.contactA2 });
  mapping.parents.set(ID.parentB, { parentId: ID.parentB, familyId: ID.famB, schoolId: ID.school, isPrimary: true, votelContactId: ID.contactB });
  mapping.students.set(ID.stuA1, { id: ID.stuA1, familyId: ID.famA, schoolId: ID.school, slot: 1 });
  mapping.students.set(ID.stuA2, { id: ID.stuA2, familyId: ID.famA, schoolId: ID.school, slot: 2 });
  mapping.students.set(ID.stuB1, { id: ID.stuB1, familyId: ID.famB, schoolId: ID.school, slot: 1 });
  const base = { schoolId: ID.school, votelFormId: ID.formId, version: '1.1', status: 'published' as const, academicYear: '2026-27', dueDate: null, required: false };
  mapping.assignments.set(ID.assignFamily, { id: ID.assignFamily, ...base, familyId: null, studentId: null });
  mapping.assignments.set(ID.assignStu1, { id: ID.assignStu1, ...base, familyId: ID.famA, studentId: ID.stuA1 });
  mapping.assignments.set(ID.assignFamB, { id: ID.assignFamB, ...base, familyId: ID.famB, studentId: null });
  mapping.imports.push(importedForm());
  votel.leads.set(ID.contactA, lead(ID.contactA));
  votel.leads.set(ID.contactA2, lead(ID.contactA2, { custom_fields: {} }));
  votel.leads.set(ID.contactB, lead(ID.contactB, { custom_fields: { custom_student_1_allergies: 'FAMILY-B-SECRET', custom_student_1_first_name: 'Bea' } }));
  const claimsA = { parent_id: ID.parentA, school_id: ID.school, family_id: ID.famA };
  const claimsB = { parent_id: ID.parentB, school_id: ID.school, family_id: ID.famB };
  const deps: SyncDeps = { mapping, subs, votel };
  return { mapping, subs, votel, deps, claimsA, claimsB };
}
