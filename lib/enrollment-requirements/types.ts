// Enrollment requirement MODEL (portal-owned, Supabase-backed). Native Students / Applications / Enrollments remain the
// authoritative records; this module owns requirement DEFINITIONS (packets), ASSIGNMENTS, workflow STATE, evidence and
// review HISTORY, and refers to native records only by native UUID + permanent business id. Pure types: no I/O.

export const REQUIREMENT_KINDS = [
  'native_form', 'native_contract', 'document_upload', 'payment',
  'financial_aid_application', 'tuition_billing_setup', 'staff_verification', 'manual_acknowledgment',
] as const;
export type RequirementKind = (typeof REQUIREMENT_KINDS)[number];

/** How a requirement becomes complete (configurable per requirement). */
export const COMPLETION_POLICIES = ['auto_on_valid_submission', 'staff_review', 'verified_external_evidence', 'staff_manual'] as const;
export type CompletionPolicy = (typeof COMPLETION_POLICIES)[number];

export const REQUIREMENT_STATES = ['not_started', 'in_progress', 'submitted', 'under_review', 'corrections_required', 'completed', 'waived', 'expired'] as const;
export type RequirementState = (typeof REQUIREMENT_STATES)[number];
/** States that satisfy a requirement (for progress and dependencies). */
export const SATISFIED_STATES: readonly RequirementState[] = ['completed', 'waived'];

export type EnrollmentType = 'new' | 'returning';

/** Targeting. Undefined/empty dimension = no restriction. Dimensions AND together; values within one dimension OR. */
export interface AppliesRules { programs?: string[]; grades?: string[]; enrollmentTypes?: EnrollmentType[] }

export interface RequirementTemplate {
  key: string;                         // stable within a packet, ^[a-z][a-z0-9_]{0,63}$
  kind: RequirementKind;
  title: string;
  description?: string;
  required: boolean;
  completionPolicy: CompletionPolicy;
  applies: AppliesRules;
  dueDate?: string;                    // ISO date (YYYY-MM-DD)
  dependsOn: string[];                 // template keys that must be satisfied first
  /** Kind-specific reference, e.g. { formRef: '<native form id>' }. Never a secret. */
  ref?: Record<string, string>;
}

export type PacketStatus = 'draft' | 'published' | 'retired';
/** A versioned enrollment packet configuration for (school, academic year). Published versions are immutable. */
export interface PacketConfig {
  id: string; schoolId: string; academicYear: string; version: number; status: PacketStatus;
  items: RequirementTemplate[]; publishedAt: string | null;
}

/** Individual student exception. `enrollmentObjectId` null = every enrollment of that student. */
export interface StudentException {
  schoolId: string; studentObjectId: string; enrollmentObjectId: string | null; requirementKey: string;
  effect: 'exclude' | 'include'; reason: string; createdBy: string; createdAt: string;
}

export type ActorKind = 'guardian' | 'staff' | 'system';
export interface Actor { kind: ActorKind; id: string | null }

export interface EvidenceProof {
  type: 'payment_provider' | 'contract_provider' | 'financial_aid_record' | 'billing_record' | 'staff_verification' | 'other_verified';
  ref: string; verifiedAt: string; source: 'system' | 'staff';
}

/** An assigned requirement on ONE native Enrollment. `template` is a frozen snapshot: later packet edits never alter it. */
export interface RequirementAssignment {
  id: string; schoolId: string;
  studentObjectId: string; studentPermanentId: string;
  enrollmentObjectId: string; enrollmentPermanentId: string;
  packetId: string; packetVersion: number;
  requirementKey: string;
  template: RequirementTemplate;
  state: RequirementState;
  dueDate: string | null;
  origin: 'packet' | 'exception_include';
  assignedAt: string; completedAt: string | null; completedByKind: ActorKind | null;
  waiverReason: string | null;
  evidence: EvidenceProof[];
  /** The ONE submission whose approval/auto-validation satisfies this requirement (null unless completed via a submission). Earlier attempts stay as history. */
  satisfiedBySubmissionId: string | null;
  /** document_upload requirements: the ONE document version whose staff approval satisfies the requirement (null otherwise). Earlier versions stay as history. */
  satisfiedByDocumentVersionId?: string | null;
}

export interface HistoryEntry {
  assignmentId: string; at: string; event: string; from: RequirementState; to: RequirementState;
  actorKind: ActorKind; actorId: string | null; reason: string | null;
}

export type Issue = { code: string; detail?: string; requirementKey?: string };
