// Packet configuration validation + immutable publishing. Pure.
import { COMPLETION_POLICIES, REQUIREMENT_KINDS, type CompletionPolicy, type Issue, type PacketConfig, type RequirementKind, type RequirementTemplate } from './types.ts';

const KEY_RE = /^[a-z][a-z0-9_]{0,63}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const YEAR_RE = /^\d{4}-\d{4}$/;

/** Which completion policies are allowed per kind. Payment/contract can NEVER complete from a browser claim or a bare staff click. */
export const ALLOWED_POLICIES: Record<RequirementKind, readonly CompletionPolicy[]> = {
  native_form: ['auto_on_valid_submission', 'staff_review'],
  native_contract: ['verified_external_evidence'],
  // S4: an uploaded file is UNVERIFIED evidence (content, authenticity, legibility): it can never complete a requirement on upload alone.
  document_upload: ['staff_review'],
  payment: ['verified_external_evidence'],
  financial_aid_application: ['staff_review', 'verified_external_evidence'],
  tuition_billing_setup: ['verified_external_evidence', 'staff_manual'],
  staff_verification: ['staff_manual'],
  manual_acknowledgment: ['auto_on_valid_submission', 'staff_manual'],
};

export function validateTemplate(t: RequirementTemplate): Issue[] {
  const out: Issue[] = []; const at = (code: string, detail?: string) => out.push({ code, detail, requirementKey: t.key });
  if (!KEY_RE.test(t.key)) at('bad_key');
  if (!(REQUIREMENT_KINDS as readonly string[]).includes(t.kind)) { at('bad_kind'); return out; }
  if (!(COMPLETION_POLICIES as readonly string[]).includes(t.completionPolicy)) at('bad_policy');
  else if (!ALLOWED_POLICIES[t.kind].includes(t.completionPolicy)) at('policy_not_allowed_for_kind', `${t.kind} cannot use ${t.completionPolicy}`);
  if (!t.title || t.title.trim() !== t.title || t.title.length > 200) at('bad_title');
  if (t.dueDate !== undefined && (!DATE_RE.test(t.dueDate) || Number.isNaN(Date.parse(t.dueDate)))) at('bad_due_date');
  for (const [dim, vals] of Object.entries(t.applies)) if (vals !== undefined && (!Array.isArray(vals) || vals.some((v) => typeof v !== 'string' || !v.trim()))) at('bad_applies', dim);
  if (t.applies.enrollmentTypes?.some((e) => e !== 'new' && e !== 'returning')) at('bad_applies', 'enrollmentTypes');
  if (t.kind === 'native_form' && (!t.ref?.formRef || !t.ref?.formVersion)) at('missing_ref', 'native_form needs ref.formRef and ref.formVersion (pins one native form version)');
  return out;
}

export function validatePacket(p: Pick<PacketConfig, 'items' | 'academicYear' | 'version'>): Issue[] {
  const out: Issue[] = [];
  if (!YEAR_RE.test(p.academicYear)) out.push({ code: 'bad_academic_year' });
  if (!Number.isInteger(p.version) || p.version < 1) out.push({ code: 'bad_version' });
  const keys = new Set<string>();
  for (const t of p.items) { out.push(...validateTemplate(t)); if (keys.has(t.key)) out.push({ code: 'duplicate_key', requirementKey: t.key }); keys.add(t.key); }
  for (const t of p.items) for (const d of t.dependsOn) if (!keys.has(d)) out.push({ code: 'unknown_dependency', requirementKey: t.key, detail: d });
  // cycles
  const dep = new Map(p.items.map((t) => [t.key, t.dependsOn]));
  for (const t of p.items) { const seen = new Set<string>(); const walk = (k: string): boolean => { if (k === t.key && seen.size) return true; if (seen.has(k)) return false; seen.add(k); return (dep.get(k) ?? []).some(walk); }; if ((dep.get(t.key) ?? []).some(walk)) { out.push({ code: 'dependency_cycle', requirementKey: t.key }); } }
  return out;
}

const deepFreeze = <T>(o: T): T => { if (o && typeof o === 'object') { Object.freeze(o); for (const v of Object.values(o as object)) deepFreeze(v); } return o; };

/** Publish a draft as the next version: validated, deep-frozen, immutable. Never mutates the draft or earlier versions. */
export function publishPacket(draft: PacketConfig, existing: readonly PacketConfig[], now: string): PacketConfig {
  if (draft.status !== 'draft') throw new Error('only a draft can be published');
  const mine = existing.filter((p) => p.schoolId === draft.schoolId && p.academicYear === draft.academicYear);
  const version = mine.reduce((m, p) => Math.max(m, p.version), 0) + 1;
  const issues = validatePacket({ items: draft.items, academicYear: draft.academicYear, version });
  if (issues.length) throw new Error(`packet invalid: ${issues.map((i) => i.code + (i.requirementKey ? `(${i.requirementKey})` : '')).join(', ')}`);
  return deepFreeze({ ...draft, items: draft.items.map((t) => structuredClone(t)), version, status: 'published' as const, publishedAt: now });
}
