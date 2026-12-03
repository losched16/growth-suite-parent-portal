// Votel integration — shared types. Pure types, no runtime imports.
//
// Provenance: node/lead shapes below come from REAL read-only responses
// captured 2026-12-03 (see scripts/votel/fixtures/redacted). Fields the API
// returned but we do not use are intentionally omitted. Where the observed
// shape differed from the brief (e.g. no `position`, `required` absent when
// false, `version` a float) the type reflects what the API actually returns.

export interface VotelNode {
  id: string;
  type: string;
  label?: string;
  placeholder?: string;
  description?: string;
  /** Contact storage key: a standard field ("first_name") or "custom_*". */
  contactField?: string | null;
  required?: boolean;
  callerId?: string;
  style?: { width?: string };
  selectOptions?: { options?: Array<{ label: string; value: string }> };
  consentText?: string;
  buttonOptions?: { text?: string; action?: string };
  fileOptions?: { accept?: string[]; maxSize?: number; maxFiles?: number; multiple?: boolean };
  paymentOptions?: Record<string, unknown>;
  statementOptions?: { buttonText?: string; showButton?: boolean };
  sectionOptions?: { title?: string; collapsible?: boolean };
  [extra: string]: unknown;
}

export interface VotelForm {
  id: string;
  name: string;
  slug: string;
  url_slug?: string;
  form_type?: string;
  status: 'published' | 'draft' | string;
  /** Observed as a float (1.1, 4.1, 5.0). Always normalise via normaliseVersion(). */
  version: number | string;
  nodes: VotelNode[];
  settings?: Record<string, unknown>;
  updated_at?: string;
}

export interface VotelLead {
  id: string;
  email: string | null;
  first_name: string | null;
  last_name: string | null;
  phone: string | null;
  tags?: string[];
  custom_fields: Record<string, string | null>;
  updated_at?: string;
}

// ---- mapping (server-side, DB-derived; NEVER from the browser) -------------

export interface SchoolVotelAccount {
  schoolId: string;
  votelAccountId: string;
}

export interface ParentContactMap {
  parentId: string;
  familyId: string;
  schoolId: string;
  isPrimary: boolean;
  votelContactId: string | null;
}

export interface StudentRef {
  id: string;
  familyId: string;
  schoolId: string;
  /** The custom_student_<slot>_* slot this student occupies on the family contact. */
  slot: number | null;
}

export type AssignmentStatus = 'draft' | 'published' | 'unpublished' | 'closed';

export interface FormAssignment {
  id: string;
  schoolId: string;
  votelFormId: string;
  /** Imported + approved version this assignment is pinned to. */
  version: string;
  status: AssignmentStatus;
  /** null = every eligible family; otherwise exactly this family. */
  familyId: string | null;
  /** null = family-level; otherwise exactly this student. */
  studentId: string | null;
  academicYear: string;
  dueDate: string | null;
  required: boolean;
}

export interface ImportedForm {
  votelFormId: string;
  /** Display name captured at import time (optional). */
  name?: string;
  version: string;
  schemaHash: string;
  status: 'approved' | 'rejected' | 'pending_review';
  nodes: VotelNode[];
  /** Contact fields the school approved for portal WRITEBACK (everything else is prefill-only). */
  writableContactFields: string[];
}

export type SyncStatus = 'pending' | 'in_flight' | 'synced' | 'failed' | 'unverified' | 'failed_permanent' | 'no_changes' | 'conflict';
