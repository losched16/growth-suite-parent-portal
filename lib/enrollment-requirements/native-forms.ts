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
import { defaultsOf, type RuleIssue, type RuleOverlay, type RulePlan } from '../native-forms/rules.ts';
import { compileFormRules, evaluateSubmission, sha256 } from '../native-forms/validate.ts';

export type PrefillKey =
  | 'student.first_name' | 'student.last_name' | 'student.date_of_birth'
  | 'enrollment.academic_year' | 'enrollment.grade' | 'enrollment.program' | 'enrollment.type'
  | 'guardian.full_name' | 'guardian.email' | 'guardian.phone';
/** locked = authoritative identity: rendered read-only, re-resolved on the server at submit, forged values rejected.
 *  unlocked = convenience prefill: editable; differences are recorded as PROPOSED changes, never applied. */
export interface Binding { source: PrefillKey; locked: boolean }
/** `rules` is a PORTAL-SIDE overlay (conditional visibility, bounds, patterns, defaults) keyed by native node id — like `bindings`, it is NOT
 *  claimed to be native schema (native rule mapping is BLOCKED: lib/native-forms/native-rules.ts). Absent = legacy-identical behaviour. */
export interface NativeFormEntry { form: VotelForm; bindings: Record<string, Binding>; rules?: RuleOverlay }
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

export interface PreparedForm { blocks: AdaptedBlock[]; report: CompatReport; version: string; schemaHash: string; contentHash: string; title: string; rules: RulePlan | null; defaults: Record<string, string> }
export type Prepared = { ok: true; form: PreparedForm } | { ok: false; code: 'unsupported_form'; issues: Array<CompatReport['issues'][number] | RuleIssue & { severity?: 'error' }> };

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
  // Documents never travel inside a form: they use the document_upload requirement (private storage, quarantine, staff review).
  const fu = a.blocks.filter((b) => b.type === 'file_upload');
  if (fu.length) return { ok: false, code: 'unsupported_form', issues: fu.map((b) => ({ nodeId: (b as { key: string }).key, severity: 'error' as const, code: 'file_upload_use_document_requirement', message: 'file uploads are not accepted inside enrollment forms; assign a document requirement instead' })) };
  const compiled = compileFormRules(a.blocks, entry.rules, new Set(Object.keys(entry.bindings)));
  if (!compiled.ok) return { ok: false, code: 'unsupported_form', issues: compiled.issues.map((i) => ({ ...i, severity: 'error' as const, message: i.message })) };
  const plan = compiled.plan;
  // The pin covers the native node schema AND the portal rule overlay: changing either is detected as drift, never applied silently.
  const schemaHash = plan ? sha256({ nodes: a.report.schemaHash, rules: plan.hash }) : a.report.schemaHash;
  return { ok: true, form: { blocks: a.blocks, report: a.report, version: a.report.version, schemaHash, contentHash: contentHashOf(a.blocks), title: entry.form.name, rules: plan, defaults: defaultsOf(plan ?? undefined) } };
}

export type NativeValidation =
  | { ok: true; answers: Record<string, string>; lockedKeys: string[]; proposedChanges: ProposedChange[]; strippedKeys?: string[] }
  | { ok: false; code: 'unknown_field' | 'tampered_field' | 'validation'; fieldErrors: Record<string, string> };

/** SERVER-SIDE validation of a raw submission. Identity fields come from `prefill`, never from the browser. */
export function validateNativeSubmission(blocks: readonly AdaptedBlock[], prefill: Record<string, ResolvedPrefill>, raw: Record<string, unknown>, plan?: RulePlan | null): NativeValidation {
  if (plan) {
    // SHARED ENGINE path (forms with a rule overlay): visibility, required-when-visible, bounds, patterns — identical to what the browser shows.
    const r = evaluateSubmission(blocks, prefill, raw, plan);
    if (!r.ok) return r;
    const proposedChanges: ProposedChange[] = [];
    for (const b of blocks) { if (!('key' in b)) continue; const p = prefill[b.key]; if (p && !p.locked && r.answers[b.key] !== undefined && r.answers[b.key] !== p.value) proposedChanges.push({ key: b.key, label: (b as { label: string }).label, source: p.source, from: p.value, to: r.answers[b.key] }); }
    return { ok: true, answers: r.answers, lockedKeys: r.lockedKeys, proposedChanges, strippedKeys: r.strippedKeys };
  }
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

// S4: a CONDITIONAL intake form. Native node shapes are real (text/select/checkbox/dob/consent); the conditional/bounds/pattern/default
// behaviour is the PORTAL-SIDE overlay in `rules` (native rule schema is unverified => BLOCKED; see M2-S4-FORM-COMPATIBILITY.md).
SYNTHETIC_NATIVE_FORMS['conditional-intake@1.0'] = {
  form: { id: 'synthetic-form-conditional', name: 'Health & Transportation Intake', slug: 'conditional-intake', status: 'published', version: 1.0, nodes: [
    ...identityNodes(), n('n_grade', 'text', 'Grade', { style: { width: 'half' } }),
    n('sec_a', 'section', 'Allergies', { sectionOptions: { title: 'Allergies' } }),
    n('n_allergy', 'select', 'Does your child have a known allergy?', { required: true, selectOptions: opts('Yes', 'No') }),
    n('n_allergy_detail', 'textarea', 'Describe the allergy and what to do in a reaction', { required: true }),
    n('n_epipen', 'checkbox', 'My child carries an epinephrine auto-injector'),
    n('n_epipen_plan', 'textarea', 'Where is the auto-injector kept, and who may give it?', { required: true }),
    n('sec_t', 'section', 'Getting to school', { sectionOptions: { title: 'Getting to school' } }),
    n('n_transport', 'select', 'How does your child usually get to school?', { required: true, selectOptions: opts('Car', 'Bus', 'Walk', 'After-care van') }),
    n('n_bus_route', 'text', 'Bus route (for example B-12)', { required: true, style: { width: 'half' } }),
    n('n_pickup_name', 'text', 'Who usually drops off or walks with your child?', { required: true }),
    n('sec_i', 'section', 'Records', { sectionOptions: { title: 'Records' } }),
    n('n_last_physical', 'dob', 'Date of last physical exam', { required: true }),
    n('n_policy', 'text', 'Insurance policy number (2 letters + 6 digits)', { style: { width: 'half' } }),
    n('n_notes', 'textarea', 'Anything else the school should know?'),
    n('n_consent', 'consent', 'Consent', { required: true, consentText: 'I confirm this information is accurate.' }),
    submit ] },
  bindings: identity({ n_grade: { source: 'enrollment.grade', locked: true } }),
  rules: {
    n_allergy_detail: { visibleWhen: { field: 'n_allergy', equals: ['Yes'] }, minLength: 10, maxLength: 600 },
    n_epipen: { visibleWhen: { match: 'all', conditions: [{ field: 'n_allergy', equals: ['Yes'] }, { match: 'any', conditions: [{ field: 'n_grade', equals: ['K', '1', '2', '3'] }, { field: 'n_transport', equals: ['After-care van'] }] }] } },
    n_epipen_plan: { visibleWhen: { field: 'n_epipen', equals: ['true'] } },
    n_transport: { defaultValue: 'Car' },
    n_bus_route: { visibleWhen: { field: 'n_transport', equals: ['Bus'] }, pattern: '[A-Z]{1,2}-?\\d{1,3}', patternMessage: 'Use the format B-12.' },
    n_pickup_name: { visibleWhen: { match: 'any', conditions: [{ field: 'n_transport', equals: ['Car'] }, { field: 'n_transport', equals: ['Walk'] }] }, minLength: 3 },
    n_last_physical: { min: '2025-06-01', max: '2027-06-30' },
    n_policy: { pattern: '[A-Z]{2}\\d{6}', patternMessage: 'Two capital letters followed by six digits, for example AB123456.', maxLength: 8 },
    n_notes: { defaultValue: 'No additional notes.', maxLength: 300 },
  },
};
/** The portal-side pointer stored in a requirement template: pins ONE native form VERSION and its schema hash. */
export const formRefFor = (key: string): { formRef: string; formVersion: string; schemaHash: string } => {
  const e = SYNTHETIC_NATIVE_FORMS[key]; const p = prepareForm(e);
  if (!p.ok) throw new Error(`synthetic form ${key} is not supported: ${JSON.stringify(p.issues)}`);
  return { formRef: key.split('@')[0], formVersion: normaliseVersion(e.form.version), schemaHash: p.form.schemaHash };
};
export const syntheticNativeCatalog: NativeFormCatalog = (ref, version) => {
  const hit = Object.entries(SYNTHETIC_NATIVE_FORMS).find(([k, e]) => k.split('@')[0] === ref && normaliseVersion(e.form.version) === version);
  return hit ? hit[1] : null;
};
