// Persistence ports for the Votel integration. The domain code depends only on
// these interfaces, so it is fully testable with in-memory fakes; the Postgres
// implementation (pg-repo.ts) is a separate, DB-bound adapter.

import type { ValidFile } from './files.ts';
import type {
  FormAssignment, ImportedForm, ParentContactMap, SchoolVotelAccount, StudentRef, SyncStatus,
} from './types.ts';

export interface MappingRepo {
  getSchoolAccount(schoolId: string): Promise<SchoolVotelAccount | null>;
  getParent(parentId: string): Promise<ParentContactMap | null>;
  /** The family's primary parent; its contact holds the family/student custom fields. */
  getFamilyPrimary(familyId: string): Promise<ParentContactMap | null>;
  getStudent(studentId: string): Promise<StudentRef | null>;
  listFamilyStudents(familyId: string): Promise<StudentRef[]>;
  /** Wraps the existing lib/family-scope.parentMayAccessStudent (parent_student_assignments). */
  parentMayAccessStudent(parentId: string, studentId: string): Promise<boolean>;
  getAssignment(assignmentId: string): Promise<FormAssignment | null>;
  getApprovedImport(schoolId: string, votelFormId: string, version: string): Promise<ImportedForm | null>;
}

export interface SyncPatch {
  contactId: string;
  /** contact field key -> new value. custom_* keys only. */
  fields: Record<string, string>;
  /** Full custom_fields snapshot read immediately before the first write attempt. */
  before: Record<string, string | null>;
}

export interface SubmissionRow {
  id: string;
  schoolId: string;
  familyId: string;
  parentId: string;
  studentId: string | null;
  assignmentId: string;
  votelFormId: string;
  formVersion: string;
  idempotencyKey: string;
  /** Validated answers keyed by Votel node id (includes submission-only nodes, e.g. consent). */
  answers: Record<string, string>;
  patch: SyncPatch | null;
  syncStatus: SyncStatus;
  attempts: number;
  nextAttemptAt: Date | null;
  lastError: string | null;
  verifiedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export type NewSubmission = Omit<SubmissionRow, 'id' | 'attempts' | 'nextAttemptAt' | 'lastError' | 'verifiedAt' | 'createdAt' | 'updatedAt'>;

export interface SubmissionRepo {
  /**
   * Atomically insert-or-return keyed by UNIQUE (parent_id, assignment_id, coalesce(student_id), idempotency_key).
   * created=false means a prior identical request already persisted: callers must NOT re-run side effects.
   */
  insertIdempotent(row: NewSubmission, files?: Array<ValidFile & { fieldKey: string }>): Promise<{ submission: SubmissionRow; created: boolean }>;
  get(id: string): Promise<SubmissionRow | null>;
  /** Compare-and-set on sync status. Returns false if the current status is not in `from`. */
  transition(id: string, from: SyncStatus[], to: SyncStatus, update?: Partial<Pick<SubmissionRow, 'patch' | 'attempts' | 'nextAttemptAt' | 'lastError' | 'verifiedAt'>>): Promise<boolean>;
  /** For the reconciler: pending/failed rows whose next attempt is due, unverified rows, and in_flight rows stale since `staleBefore`. */
  listDue(now: Date, staleBefore: Date, limit: number): Promise<SubmissionRow[]>;
}

export interface StoredFileMeta { id: string; fieldKey: string; originalFilename: string; mimeType: string; sizeBytes: number; sha256: string; uploadedAt: Date }
export interface FileRepo {
  listForSubmission(submissionId: string, schoolId: string): Promise<StoredFileMeta[]>;
  /** null = not found OR not authorised (indistinguishable on purpose). */
  getForParent(fileId: string, claims: { parent_id: string; school_id: string; family_id: string }): Promise<{ originalFilename: string; mimeType: string; bytes: Uint8Array } | null>;
}
