// Native Growth Suite (Votel) form support for enrollment requirements.
// REUSES the existing native-form pipeline: lib/votel/form-adapter.ts (adaptVotelForm = reject-never-drop schema compatibility,
// validateAnswer = server-side answer validation, schemaHash/normaliseVersion = version pinning) and lib/forms/prefill.ts
// (isBlockVisible). It adds only what the enrollment context needs and native nodes cannot express: PREFILL BINDINGS that resolve from
// the authorized Student/Enrollment (via SchoolDataPort) instead of Student 1-4 contact slots. No form builder, no Votel calls.
import { createHash } from 'node:crypto';
import { adaptVotelForm, normaliseVersion, validateAnswer, type AdaptedBlock, type CompatReport } from '../votel/form-adapter.ts';
import { isBlockVisible } from '../forms/prefill.ts';
import type { VotelForm, VotelNode } from '../votel/types.ts';
import type { EnrollmentRecord, GuardianProfile, StudentRecord } from '../school-data/port.ts';
import type { ProposedChange } from './repo.ts';

export type PrefillKey =
  | 'student.first_name' | 'student.last_name' | 'student.date_of_birth'
  | 'enrollment.academic_year' | 'enrollment.grade' | 'enrollment.program' | 'enrollment.type'
  | 'guardian.full_name' | 'guardian.email' | 'guardian.phone';
/** locked = authoritative identity: rendered read-only, re-resolved on the server at submit, forged values rejected.
 *  unlocked = convenience prefill: editable; differences are recorded as PROPOSED changes, never applied. */
export interface Binding { source: PrefillKey; locked: boolean }
export interface NativeFormEntry { form: VotelForm; bindings: Record<string, Binding> }
export type NativeFormCatalog = (ref: string, version: string) => NativeFormEntry | null;

export interface PrefillFacts { student: StudentRecord; enrollment: EnrollmentRecord; guardian: GuardianProfile | null }
export interface ResolvedPrefill { value: string; locked: boolean; source: PrefillKey }

export function resolvePrefillValue(source: PrefillKey, f: PrefillFacts): string {
  switch (source) {
    case 'student.first_name': return f.student.firstName;
    case 'student.last_name': return f.student.lastName;
    case 'student.date_of_birth': return f.student.dateOfBirth ?? '';
    case 'enrollment.academic_year': return f.enrollment.academicYear;
    case 'enrollment.grade': return f.enrollment.gradeAtEntry ?? f.student.grade ?? '';
    case 'enrollment.program': return f.enrollment.program ?? '';
    case 'enrollment.type': return f.enrollment.enrollmentType ?? '';
    case 'guardian.full_name': return f.guardian?.fullName ?? '';
    case 'guardian.email': return f.guardian?.email ?? '';
    case 'guardian.phone': return f.guardian?.phone ?? '';
  }
}
export function resolveBindings(entry: NativeFormEntry, f: PrefillFacts): Record<string, ResolvedPrefill> {
  const out: Record<string, ResolvedPrefill> = {};
  for (const [id, b] of Object.entries(entry.bindings)) out[id] = { value: resolvePrefillValue(b.source, f), locked: b.locked, source: b.source };
  return out;
}

export interface PreparedForm { blocks: AdaptedBlock[]; report: CompatReport; version: string; schemaHash: string; contentHash: string; title: string }
export type Prepared = { ok: true; form: PreparedForm } | { ok: false; code: 'unsupported_form'; issues: CompatReport['issues'] };

const interactive = (b: AdaptedBlock) => 'key' in b;
/** Hash of the STATIC text the guardian is shown (headers, paragraphs, consent wording): the acknowledgment's template evidence. */
export function contentHashOf(blocks: readonly AdaptedBlock[]): string {
  const shown = blocks.map((b) => (b.type === 'paragraph' ? b.text : b.type === 'header' ? b.text : b.type === 'section' ? b.label : 'key' in b ? `${b.key}:${(b as { label: string }).label}` : ''));
  return createHash('sha256').update(JSON.stringify(shown)).digest('hex');
}

/** Adapt through the EXISTING native adapter. Any unsupported node/behaviour (payment, tuition calculator, conditions, unknown props...) refuses the whole form. */
export function prepareForm(entry: NativeFormEntry): Prepared {
  const a = adaptVotelForm(entry.form);
  if (!a.report.ok) return { ok: false, code: 'unsupported_form', issues: a.report.issues.filter((i) => i.severity === 'error') };
  const bad = Object.keys(entry.bindings).filter((id) => !a.blocks.some((b) => 'key' in b && b.key === id));
  if (bad.length) return { ok: false, code: 'unsupported_form', issues: bad.map((id) => ({ nodeId: id, severity: 'error' as const, code: 'binding_without_node', message: 'prefill binding points at a node that is not an input' })) };
  return { ok: true, form: { blocks: a.blocks, report: a.report, version: a.report.version, schemaHash: a.report.schemaHash, contentHash: contentHashOf(a.blocks), title: entry.form.name } };
}

export type NativeValidation =
  | { ok: true; answers: Record<string, string>; lockedKeys: string[]; proposedChanges: ProposedChange[] }
  | { ok: false; code: 'unknown_field' | 'tampered_field' | 'validation'; fieldErrors: Record<string, string> };

/** SERVER-SIDE validation of a raw submission. Identity fields come from `prefill`, never from the browser. */
export function validateNativeSubmission(blocks: readonly AdaptedBlock[], prefill: Record<string, ResolvedPrefill>, raw: Record<string, unknown>): NativeValidation {
  const inputs = blocks.filter(interactive) as Array<AdaptedBlock & { key: string }>;
  const known = new Set(inputs.map((b) => b.key));
  const unknown = Object.keys(raw).filter((k) => !known.has(k));
  if (unknown.length) return { ok: false, code: 'unknown_field', fieldErrors: Object.fromEntries(unknown.map((k) => [k, 'not a field of this form'])) };
  const fieldErrors: Record<string, string> = {}; const answers: Record<string, string> = {}; const lockedKeys: string[] = []; const proposedChanges: ProposedChange[] = [];
  let tampered = false;
  const values: Record<string, unknown> = { ...raw };
  for (const b of inputs) {
    const visibleWhen = (b as { visible_when?: Parameters<typeof isBlockVisible>[0] }).visible_when;
    if (!isBlockVisible(visibleWhen, values)) continue;                                  // hidden => not required, not stored
    const p = prefill[b.key]; const sent = raw[b.key];
    if (p?.locked) {
      if (sent !== undefined && String(sent).trim() !== p.value) { fieldErrors[b.key] = 'This information is set by the school and can’t be changed here.'; tampered = true; continue; }
      answers[b.key] = p.value; lockedKeys.push(b.key); values[b.key] = p.value; continue;
    }
    const r = validateAnswer(b, sent);
    if (!r.ok) { fieldErrors[b.key] = r.error === 'required' ? 'This field is required.' : `Invalid: ${r.error}.`; continue; }
    if (r.value !== '') answers[b.key] = r.value;
    values[b.key] = r.value;
    if (p && r.value !== p.value) proposedChanges.push({ key: b.key, label: (b as { label: string }).label, source: p.source, from: p.value, to: r.value });
  }
  if (Object.keys(fieldErrors).length) return { ok: false, code: tampered ? 'tampered_field' : 'validation', fieldErrors };
  return { ok: true, answers, lockedKeys, proposedChanges };
}

/** Draft sanitising: only known, unlocked, visible-capable input keys; strings only; bounded. Never validated, never evidence. */
export function sanitizeDraft(blocks: readonly AdaptedBlock[], prefill: Record<string, ResolvedPrefill>, raw: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const b of blocks) { if (!('key' in b) || prefill[b.key]?.locked) continue; const v = raw[b.key]; if (typeof v === 'string' && v.length <= 4000) out[b.key] = v; }
  return out;
}

// ------------------------------------------------------------------------------------------------------------------
// SYNTHETIC native form definitions: native node shape (what the importer receives from Votel), no real content, no contact mapping.
// ------------------------------------------------------------------------------------------------------------------
const n = (id: string, type: string, label: string, extra: Partial<VotelNode> = {}): VotelNode => ({ id, type, label, ...extra });
const submit: VotelNode = { id: 'n_submit', type: 'button', label: 'Submit', buttonOptions: { text: 'Submit', action: 'submit' } };
const opts = (...v: string[]) => ({ options: v.map((x) => ({ label: x, value: x })) });
const identity = (extra: Record<string, Binding> = {}): Record<string, Binding> => ({
  n_stu_first: { source: 'student.first_name', locked: true }, n_stu_last: { source: 'student.last_name', locked: true },
  n_stu_dob: { source: 'student.date_of_birth', locked: true }, ...extra,
});
const identityNodes = (): VotelNode[] => [
  n('sec_stu', 'section', 'Student', { sectionOptions: { title: 'Student (from school records)' } }),
  n('n_stu_first', 'text', 'Student first name', { style: { width: 'half' } }), n('n_stu_last', 'text', 'Student last name', { style: { width: 'half' } }),
  n('n_stu_dob', 'dob', 'Date of birth', { style: { width: 'half' } }),
];

export const SYNTHETIC_NATIVE_FORMS: Record<string, NativeFormEntry> = {
  // A. Emergency contact — auto-completes after a valid submission.
  'emergency-contact@1.0': {
    form: { id: 'synthetic-form-emergency', name: 'Emergency Contact Form', slug: 'emergency-contact', status: 'published', version: 1.0, nodes: [
      ...identityNodes(),
      n('n_ay', 'text', 'Academic year', { style: { width: 'half' } }),
      n('sec_g', 'section', 'Guardian', { sectionOptions: { title: 'You (confirm or update)' } }),
      n('n_g_name', 'text', 'Your full name', { required: true }), n('n_g_phone', 'phone', 'Your phone', { required: true }), n('n_g_email', 'email', 'Your email', { required: true }),
      n('sec_ec', 'section', 'Emergency contact', { sectionOptions: { title: 'Emergency contact (not a parent/guardian)' } }),
      n('n_ec_name', 'text', 'Emergency contact full name', { required: true }),
      n('n_ec_rel', 'select', 'Relationship to student', { required: true, selectOptions: opts('Grandparent', 'Aunt/Uncle', 'Family friend', 'Neighbor', 'Other') }),
      n('n_ec_phone', 'phone', 'Emergency contact phone', { required: true }), n('n_ec_alt', 'phone', 'Alternate phone'),
      n('n_ec_pickup', 'checkbox', 'This person may pick up my child in an emergency'),
      submit ] },
    bindings: identity({ n_ay: { source: 'enrollment.academic_year', locked: true }, n_g_name: { source: 'guardian.full_name', locked: false }, n_g_phone: { source: 'guardian.phone', locked: false }, n_g_email: { source: 'guardian.email', locked: false } }),
  },
  // B. Student health — staff review required. Synthetic information only.
  'student-health@1.2': {
    form: { id: 'synthetic-form-health', name: 'Student Health Information', slug: 'student-health', status: 'published', version: 1.2, nodes: [
      ...identityNodes(),
      n('n_grade', 'text', 'Grade', { style: { width: 'half' } }), n('n_prog', 'text', 'Program', { style: { width: 'half' } }),
      n('sec_h', 'section', 'Health', { sectionOptions: { title: 'Health information' } }),
      n('n_allergies', 'textarea', 'Known allergies (write “None” if none)', { required: true }),
      n('n_meds', 'textarea', 'Medications taken at school (write “None” if none)', { required: true }),
      n('n_conditions', 'checkbox', 'Conditions the school should know about', { selectOptions: opts('Asthma', 'Diabetes', 'Seizure disorder', 'Heart condition', 'Vision/hearing support') }),
      n('n_physician', 'text', 'Physician name', { required: true }), n('n_physician_phone', 'phone', 'Physician phone', { required: true }),
      n('n_immun', 'select', 'Immunizations up to date?', { required: true, selectOptions: opts('Yes', 'No', 'Exemption on file') }),
      n('n_last_physical', 'dob', 'Date of last physical exam'),
      n('n_consent', 'consent', 'Emergency care consent', { required: true, consentText: 'I authorize the school to seek emergency medical care for my child.' }),
      submit ] },
    bindings: identity({ n_grade: { source: 'enrollment.grade', locked: true }, n_prog: { source: 'enrollment.program', locked: true } }),
  },
  // C. Parent handbook acknowledgment — auto-completes after a valid acknowledgment; records template version + content hash.
  'parent-handbook-ack@2.1': {
    form: { id: 'synthetic-form-handbook', name: 'Parent Handbook Acknowledgment', slug: 'parent-handbook-ack', status: 'published', version: 2.1, nodes: [
      n('n_stmt', 'statement', 'Parent Handbook 2026–27', { description: 'SYNTHETIC SAMPLE: Families agree to the school calendar, arrival and dismissal procedures, the communication policy and the behavior expectations described in the Parent Handbook (2026–27 edition, version 2.1).' }),
      n('n_g_name', 'text', 'Guardian full name', { style: { width: 'half' } }), n('n_stu_first', 'text', 'Student first name', { style: { width: 'half' } }),
      n('n_signed_name', 'text', 'Type your full name to sign', { required: true }),
      n('n_ack', 'consent', 'Acknowledgment', { required: true, consentText: 'I have read, understand and agree to the Parent Handbook.' }),
      submit ] },
    bindings: { n_g_name: { source: 'guardian.full_name', locked: true }, n_stu_first: { source: 'student.first_name', locked: true } },
  },
  'enrollment-agreement@1.0': {
    form: { id: 'synthetic-form-agreement', name: 'Enrollment Agreement', slug: 'enrollment-agreement', status: 'published', version: 1.0, nodes: [
      ...identityNodes(), n('n_ay', 'text', 'Academic year', { style: { width: 'half' } }),
      n('n_plan', 'select', 'Tuition plan', { required: true, selectOptions: opts('Annual', 'Semester', 'Monthly') }),
      n('n_start', 'dob', 'Intended start date', { required: true }),
      n('n_agree', 'consent', 'Agreement', { required: true, consentText: 'I have read and agree to the enrollment agreement.' }), submit ] },
    bindings: identity({ n_ay: { source: 'enrollment.academic_year', locked: true } }),
  },
  'media-release@1.0': {
    form: { id: 'synthetic-form-media', name: 'Photo & Media Release', slug: 'media-release', status: 'published', version: 1.0, nodes: [
      n('n_consent', 'consent', 'Consent', { required: true, consentText: 'I consent to my child’s photo being used in school materials.' }), submit ] }, bindings: {},
  },
  'harbor-enrollment@1.0': {
    form: { id: 'synthetic-form-harbor', name: 'Enrollment Form', slug: 'harbor-enrollment', status: 'published', version: 1.0, nodes: [
      ...identityNodes(), n('n_g_name', 'text', 'Guardian full name', { required: true }), submit ] },
    bindings: identity({ n_g_name: { source: 'guardian.full_name', locked: false } }),
  },
};
/** The portal-side pointer stored in a requirement template: pins ONE native form VERSION and its schema hash. */
export const formRefFor = (key: string): { formRef: string; formVersion: string; schemaHash: string } => {
  const e = SYNTHETIC_NATIVE_FORMS[key]; const r = adaptVotelForm(e.form).report;
  return { formRef: key.split('@')[0], formVersion: normaliseVersion(e.form.version), schemaHash: r.schemaHash };
};
export const syntheticNativeCatalog: NativeFormCatalog = (ref, version) => {
  const hit = Object.entries(SYNTHETIC_NATIVE_FORMS).find(([k, e]) => k.split('@')[0] === ref && normaliseVersion(e.form.version) === version);
  return hit ? hit[1] : null;
};
