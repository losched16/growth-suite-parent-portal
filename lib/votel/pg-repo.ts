// Postgres adapters for the Votel ports.
//
// STATUS: PROPOSED / UNTESTED AGAINST A DATABASE. It type-checks and lint-passes, but
// no test here talks to Postgres, and the tables it queries exist only in
// docs/votel/proposed-migrations/votel_001_foundation.sql (not applied anywhere).
// The domain logic it plugs into is fully covered by in-memory tests.
//
// Kept out of the pure modules because it imports the app's db + family-scope layers.

import { query, withTransaction } from '@/lib/db';
import { parentMayAccessStudent as legacyParentMayAccessStudent } from '@/lib/family-scope';
import type { FileRepo, MappingRepo, NewSubmission, SubmissionRepo, SubmissionRow } from './repo.ts';
import type { FormAssignment, ImportedForm, ParentContactMap, StudentRef, SyncStatus } from './types.ts';

const NIL = '00000000-0000-0000-0000-000000000000';

export const pgMappingRepo: MappingRepo = {
  async getSchoolAccount(schoolId) {
    const { rows } = await query<{ school_id: string; votel_account_id: string }>(
      `SELECT school_id, votel_account_id FROM votel_school_accounts WHERE school_id = $1`, [schoolId]);
    return rows[0] ? { schoolId: rows[0].school_id, votelAccountId: rows[0].votel_account_id } : null;
  },

  async getParent(parentId) { return parentRow(`p.id = $1`, [parentId]); },
  async getFamilyPrimary(familyId) { return parentRow(`p.family_id = $1 AND p.is_primary = true`, [familyId]); },

  async getStudent(studentId) {
    const { rows } = await query<{ id: string; family_id: string; school_id: string; slot: number | null }>(
      `SELECT s.id, s.family_id, f.school_id, vs.slot
         FROM students s
         JOIN families f ON f.id = s.family_id
         LEFT JOIN votel_student_slots vs ON vs.student_id = s.id
        WHERE s.id = $1`, [studentId]);
    return rows[0] ? toStudent(rows[0]) : null;
  },

  async listFamilyStudents(familyId) {
    const { rows } = await query<{ id: string; family_id: string; school_id: string; slot: number | null }>(
      `SELECT s.id, s.family_id, f.school_id, vs.slot
         FROM students s
         JOIN families f ON f.id = s.family_id
         LEFT JOIN votel_student_slots vs ON vs.student_id = s.id
        WHERE s.family_id = $1`, [familyId]);
    return rows.map(toStudent);
  },

  // Delegates to the EXISTING rule (parent_student_assignments) so blended-family restrictions carry over unchanged.
  parentMayAccessStudent: (parentId, studentId) => legacyParentMayAccessStudent(parentId, studentId),

  async getAssignment(id) {
    const { rows } = await query<{
      id: string; school_id: string; votel_form_id: string; version: string; status: FormAssignment['status'];
      family_id: string | null; student_id: string | null; academic_year: string; due_date: string | null; required: boolean;
    }>(`SELECT id, school_id, votel_form_id, version, status, family_id, student_id, academic_year, due_date::text, required
          FROM votel_form_assignments WHERE id = $1`, [id]);
    const r = rows[0];
    return r ? { id: r.id, schoolId: r.school_id, votelFormId: r.votel_form_id, version: r.version, status: r.status,
      familyId: r.family_id, studentId: r.student_id, academicYear: r.academic_year, dueDate: r.due_date, required: r.required === true } : null;
  },

  async getApprovedImport(schoolId, votelFormId, version) {
    const { rows } = await query<{
      votel_form_id: string; version: string; schema_hash: string; status: ImportedForm['status'];
      nodes: ImportedForm['nodes']; writable_contact_fields: string[];
    }>(`SELECT votel_form_id, version, schema_hash, status, nodes, writable_contact_fields
          FROM votel_form_imports
         WHERE school_id = $1 AND votel_form_id = $2 AND version = $3 AND status = 'approved'
         ORDER BY approved_at DESC NULLS LAST LIMIT 1`, [schoolId, votelFormId, version]);
    const r = rows[0];
    return r ? { votelFormId: r.votel_form_id, version: r.version, schemaHash: r.schema_hash, status: r.status,
      nodes: r.nodes, writableContactFields: r.writable_contact_fields } : null;
  },
};

async function parentRow(where: string, params: unknown[]): Promise<ParentContactMap | null> {
  const { rows } = await query<{ id: string; family_id: string; school_id: string; is_primary: boolean; votel_contact_id: string | null }>(
    `SELECT p.id, p.family_id, p.school_id, p.is_primary, vpc.votel_contact_id
       FROM parents p LEFT JOIN votel_parent_contacts vpc ON vpc.parent_id = p.id
      WHERE ${where} AND p.status = 'active'
       ORDER BY p.created_at ASC LIMIT 1`, params);
  const r = rows[0];
  return r ? { parentId: r.id, familyId: r.family_id, schoolId: r.school_id, isPrimary: r.is_primary, votelContactId: r.votel_contact_id } : null;
}
function toStudent(r: { id: string; family_id: string; school_id: string; slot: number | null }): StudentRef {
  return { id: r.id, familyId: r.family_id, schoolId: r.school_id, slot: r.slot };
}

// ---------------------------------------------------------------------------
type DbSub = {
  id: string; school_id: string; family_id: string; parent_id: string; student_id: string | null; assignment_id: string;
  votel_form_id: string; form_version: string; idempotency_key: string; answers: Record<string, string>;
  patch: SubmissionRow['patch']; sync_status: SyncStatus; attempts: number; next_attempt_at: Date | null;
  last_error: string | null; verified_at: Date | null; created_at: Date; updated_at: Date;
};
const COLS = `id, school_id, family_id, parent_id, student_id, assignment_id, votel_form_id, form_version, idempotency_key,
  answers, patch, sync_status, attempts, next_attempt_at, last_error, verified_at, created_at, updated_at`;
const toSub = (r: DbSub): SubmissionRow => ({
  id: r.id, schoolId: r.school_id, familyId: r.family_id, parentId: r.parent_id, studentId: r.student_id, assignmentId: r.assignment_id,
  votelFormId: r.votel_form_id, formVersion: r.form_version, idempotencyKey: r.idempotency_key, answers: r.answers, patch: r.patch,
  syncStatus: r.sync_status, attempts: r.attempts, nextAttemptAt: r.next_attempt_at, lastError: r.last_error, verifiedAt: r.verified_at,
  createdAt: r.created_at, updatedAt: r.updated_at,
});

export const pgSubmissionRepo: SubmissionRepo = {
  async insertIdempotent(n: NewSubmission, files = []) {
    // Submission row + its files commit together (or not at all) when files are present.
    const run = async (qf: typeof query) => {
      const ins = await qf<DbSub>(
        `INSERT INTO votel_submissions
           (school_id, family_id, parent_id, student_id, assignment_id, votel_form_id, form_version, idempotency_key, answers, patch, sync_status)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10::jsonb,$11)
         ON CONFLICT (parent_id, assignment_id, (COALESCE(student_id, '${NIL}'::uuid)), idempotency_key) DO NOTHING
         RETURNING ${COLS}`,
        [n.schoolId, n.familyId, n.parentId, n.studentId, n.assignmentId, n.votelFormId, n.formVersion, n.idempotencyKey,
          JSON.stringify(n.answers), n.patch ? JSON.stringify(n.patch) : null, n.syncStatus]);
      if (ins.rows[0]) {
        for (const f of files) {
          await qf(`INSERT INTO votel_submission_files (submission_id, school_id, field_key, original_filename, mime_type, size_bytes, sha256, contents, uploaded_by_parent_id)
                    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
            [ins.rows[0].id, n.schoolId, f.fieldKey, f.originalFilename, f.mimeType, f.sizeBytes, f.sha256, Buffer.from(f.bytes), n.parentId]);
        }
        return { submission: toSub(ins.rows[0]), created: true };
      }
      const ex = await qf<DbSub>(
        `SELECT ${COLS} FROM votel_submissions
          WHERE parent_id = $1 AND assignment_id = $2 AND COALESCE(student_id, '${NIL}'::uuid) = COALESCE($3::uuid, '${NIL}'::uuid) AND idempotency_key = $4`,
        [n.parentId, n.assignmentId, n.studentId, n.idempotencyKey]);
      return { submission: toSub(ex.rows[0]), created: false };
    };
    return files.length > 0 ? withTransaction(run) : run(query);
  },

  async get(id) {
    const { rows } = await query<DbSub>(`SELECT ${COLS} FROM votel_submissions WHERE id = $1`, [id]);
    return rows[0] ? toSub(rows[0]) : null;
  },

  async transition(id, from, to, update = {}) {
    const sets: string[] = ['sync_status = $3', 'updated_at = now()'];
    const params: unknown[] = [id, from, to];
    const add = (col: string, v: unknown, cast = '') => { params.push(v); sets.push(`${col} = $${params.length}${cast}`); };
    if (update.patch !== undefined) add('patch', update.patch ? JSON.stringify(update.patch) : null, '::jsonb');
    if (update.attempts !== undefined) add('attempts', update.attempts);
    if (update.nextAttemptAt !== undefined) add('next_attempt_at', update.nextAttemptAt);
    if (update.lastError !== undefined) add('last_error', update.lastError);
    if (update.verifiedAt !== undefined) add('verified_at', update.verifiedAt);
    // Compare-and-set: only moves if the row is still in one of the expected states.
    const r = await query(`UPDATE votel_submissions SET ${sets.join(', ')} WHERE id = $1 AND sync_status = ANY($2::text[])`, params);
    return (r.rowCount ?? 0) === 1;
  },

  async listDue(now, staleBefore, limit) {
    const { rows } = await query<DbSub>(
      `SELECT ${COLS} FROM votel_submissions
        WHERE (sync_status IN ('pending','failed') AND (next_attempt_at IS NULL OR next_attempt_at <= $1))
           OR sync_status = 'unverified'
           OR (sync_status = 'in_flight' AND updated_at < $2)
        ORDER BY created_at ASC LIMIT $3`, [now, staleBefore, limit]);
    return rows.map(toSub);
  },
};

// ---------------------------------------------------------------------------
// Uploaded-file access. Authorization is entirely server-side and joined through the submission:
// school + family must match the session, and a student-restricted parent only sees files for students they may access.
export const pgFileRepo: FileRepo = {
  async listForSubmission(submissionId, schoolId) {
    const { rows } = await query<{ id: string; field_key: string; original_filename: string; mime_type: string; size_bytes: number; sha256: string; uploaded_at: Date }>(
      `SELECT id, field_key, original_filename, mime_type, size_bytes, sha256, uploaded_at FROM votel_submission_files WHERE submission_id = $1 AND school_id = $2 ORDER BY uploaded_at, id`, [submissionId, schoolId]);
    return rows.map((r) => ({ id: r.id, fieldKey: r.field_key, originalFilename: r.original_filename, mimeType: r.mime_type, sizeBytes: r.size_bytes, sha256: r.sha256, uploadedAt: r.uploaded_at }));
  },
  async getForParent(fileId, claims) {
    const { rows } = await query<{ original_filename: string; mime_type: string; contents: Buffer; student_id: string | null }>(
      `SELECT f.original_filename, f.mime_type, f.contents, s.student_id
         FROM votel_submission_files f JOIN votel_submissions s ON s.id = f.submission_id
        WHERE f.id = $1 AND s.school_id = $2 AND s.family_id = $3`, [fileId, claims.school_id, claims.family_id]);
    const r = rows[0];
    if (!r) return null;
    if (r.student_id && !(await legacyParentMayAccessStudent(claims.parent_id, r.student_id))) return null;
    return { originalFilename: r.original_filename, mimeType: r.mime_type, bytes: new Uint8Array(r.contents) };
  },
};

// ---------------------------------------------------------------------------
// Parent-facing list of published Votel assignments for THIS family (plus the family's latest outcome per assignment).
export type ParentFormStatus = 'todo' | 'completed' | 'processing' | 'needs_attention';
export interface ParentAssignmentRow {
  assignmentId: string; formName: string; academicYear: string; dueDate: string | null; required: boolean; syncStatus: SyncStatus | null;
  studentId: string | null; studentName: string | null; status: ParentFormStatus; lastSubmittedAt: Date | null;
}
export function parentStatus(last: SyncStatus | null): ParentFormStatus {
  if (last === null) return 'todo';
  if (last === 'synced' || last === 'no_changes') return 'completed';
  if (last === 'failed_permanent') return 'needs_attention';
  return 'processing';   // pending / in_flight / failed (will retry) / unverified: received, the school's copy is catching up
}
export async function listParentAssignments(claims: { parent_id: string; school_id: string; family_id: string }): Promise<ParentAssignmentRow[]> {
  const { rows } = await query<{ id: string; name: string; academic_year: string; due_date: string | null; required: boolean; student_id: string | null; student_name: string | null; last_status: SyncStatus | null; last_at: Date | null }>(
    `SELECT a.id, COALESCE(f.name, 'Form') AS name, a.academic_year, a.due_date::text AS due_date, a.required, a.student_id, st.first_name AS student_name,
            (SELECT s.sync_status FROM votel_submissions s WHERE s.assignment_id = a.id AND s.family_id = $2
               AND COALESCE(s.student_id, '${NIL}'::uuid) = COALESCE(a.student_id, '${NIL}'::uuid) ORDER BY s.created_at DESC LIMIT 1) AS last_status,
            (SELECT s.created_at FROM votel_submissions s WHERE s.assignment_id = a.id AND s.family_id = $2
               AND COALESCE(s.student_id, '${NIL}'::uuid) = COALESCE(a.student_id, '${NIL}'::uuid) ORDER BY s.created_at DESC LIMIT 1) AS last_at
       FROM votel_form_assignments a
       LEFT JOIN votel_forms f ON f.school_id = a.school_id AND f.votel_form_id = a.votel_form_id
       LEFT JOIN students st ON st.id = a.student_id
      WHERE a.school_id = $1 AND a.status = 'published' AND (a.family_id IS NULL OR a.family_id = $2)
        AND EXISTS (SELECT 1 FROM votel_form_imports i WHERE i.school_id = a.school_id AND i.votel_form_id = a.votel_form_id AND i.version = a.version AND i.status = 'approved')
      ORDER BY a.due_date NULLS LAST, a.created_at`, [claims.school_id, claims.family_id]);
  const out: ParentAssignmentRow[] = [];
  for (const r of rows) {
    if (r.student_id && !(await legacyParentMayAccessStudent(claims.parent_id, r.student_id))) continue;
    out.push({ assignmentId: r.id, formName: r.name, academicYear: r.academic_year, dueDate: r.due_date, required: r.required === true, syncStatus: r.last_status, studentId: r.student_id, studentName: r.student_name, status: parentStatus(r.last_status), lastSubmittedAt: r.last_at });
  }
  return out;
}
