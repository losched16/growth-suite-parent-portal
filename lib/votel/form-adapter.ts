// Native Votel form -> portal renderer schema adapter, plus the compatibility
// check used by the versioned import.
//
// POLICY: reject, never silently drop. Every node either (a) maps to a portal
// block, (b) is a recognised structural control that is explicitly recorded as
// "consumed" in the report (only the submit button), or (c) produces an
// error-severity issue and makes the whole import not-ok.
//
// Pure module (no I/O). Block keys are the Votel node ids, which are stable
// across label edits, so historical submissions stay attributable.

import { createHash } from 'node:crypto';
import type { FormFieldBlock, PrefillSource } from '../forms/types.ts';
import type { VotelForm, VotelNode } from './types.ts';

export type AdaptedBlock = FormFieldBlock & {
  /** Votel contact storage key this block prefills from / writes back to. Server-derived, never client-trusted. */
  votel_contact_field?: string;
  readOnly?: boolean;
  prefill?: PrefillSource;
};

export interface CompatIssue {
  nodeId: string | null;
  severity: 'error' | 'warning' | 'info';
  code: string;
  message: string;
}

export interface CompatReport {
  votelFormId: string;
  version: string;
  schemaHash: string;
  status: string;
  ok: boolean;
  nodeCount: number;
  mapped: number;
  consumed: number;
  rejected: number;
  issues: CompatIssue[];
}

export interface AdaptResult {
  blocks: AdaptedBlock[];
  /** node id -> contact field, for every node that carries a mapping. */
  mappings: Record<string, string>;
  report: CompatReport;
}

/** Standard contact fields the portal understands (v1). Everything else standard is rejected. */
export const STANDARD_FIELDS = ['first_name', 'last_name', 'email', 'phone'] as const;
// v1 WRITEBACK POLICY: only custom_* fields on the family contact are ever written.
// Standard fields (name/email/phone) are the contact's identity and the Votel write
// shape for them is unverified, so they are prefill-only and rendered locked.
export const CONTACT_FIELD_RE = /^(first_name|last_name|email|phone|custom_[a-z0-9_]{1,120})$/;

const STUDENT_SLOT_RE = /^custom_student_(\d{1,2})_([a-z0-9_]+)$/;
export type ContactFieldClass =
  | { kind: 'standard'; field: string }
  | { kind: 'student_slot'; slot: number; base: string }
  | { kind: 'custom'; field: string }
  | { kind: 'invalid' };

export function classifyContactField(key: string): ContactFieldClass {
  if (!CONTACT_FIELD_RE.test(key)) return { kind: 'invalid' };
  if ((STANDARD_FIELDS as readonly string[]).includes(key)) return { kind: 'standard', field: key };
  const m = STUDENT_SLOT_RE.exec(key);
  if (m) return { kind: 'student_slot', slot: Number(m[1]), base: m[2] };
  return { kind: 'custom', field: key };
}

/** Versions arrive as floats (5.0 -> 5). Normalise to a stable string. */
export function normaliseVersion(v: number | string | null | undefined): string {
  if (v === null || v === undefined || v === '') return '';
  if (typeof v === 'number') return Number.isInteger(v) ? v.toFixed(1) : String(v);
  return String(v).trim();
}

function canon(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canon);
  if (v && typeof v === 'object') {
    return Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, canon((v as Record<string, unknown>)[k])]));
  }
  return v;
}

/**
 * Hash of the form's nodes only. Used to detect a schema change that was NOT
 * accompanied by a version bump (whether Votel always bumps `version` on edit
 * is UNVERIFIED), so a version match alone is never trusted.
 */
export function schemaHash(nodes: ReadonlyArray<VotelNode>): string {
  return createHash('sha256').update(JSON.stringify(canon(nodes))).digest('hex');
}

/** Every node property the adapter understands. Anything else is REJECTED, never dropped. */
const KNOWN_NODE_KEYS = new Set([
  'id', 'type', 'label', 'style', 'placeholder', 'contactField', 'required', 'description',
  'selectOptions', 'buttonOptions', 'statementOptions', 'consentText', 'fileOptions', 'sectionOptions', 'paymentOptions',
  'callerId',          // Votel's internal automation key: carries no portal behaviour (recorded as info)
  'position',          // documented but absent in practice
]);
/** Property names that would change what a parent sees or what is accepted — named so the message is explicit. */
const BEHAVIOUR_KEYS = new Set(['validation', 'validations', 'rules', 'conditions', 'condition', 'logic', 'visibleIf', 'showIf', 'hideIf', 'hidden', 'visible', 'defaultValue', 'default', 'min', 'max', 'minLength', 'maxLength', 'pattern', 'regex', 'calculation', 'formula', 'dependsOn', 'branching', 'skipLogic']);
const KNOWN_SELECT_KEYS = new Set(['options']);
const KNOWN_FILE_KEYS = new Set(['accept', 'maxSize', 'maxFiles', 'multiple']);

const TEXT_TYPES: Record<string, 'text' | 'email' | 'tel'> = {
  first_name: 'text', last_name: 'text', text: 'text', email: 'email', phone: 'tel',
};

export function adaptVotelForm(form: VotelForm): AdaptResult {
  const issues: CompatIssue[] = [];
  const blocks: AdaptedBlock[] = [];
  const mappings: Record<string, string> = {};
  let consumed = 0;
  const seenIds = new Set<string>();
  const seenFields = new Map<string, string>();
  const push = (nodeId: string | null, severity: CompatIssue['severity'], code: string, message: string) =>
    issues.push({ nodeId, severity, code, message });

  if (!Array.isArray(form.nodes)) {
    push(null, 'error', 'nodes_missing', 'form has no nodes array');
  }
  const nodes = Array.isArray(form.nodes) ? form.nodes : [];
  if (form.status !== 'published') push(null, 'warning', 'not_published', `form status is "${form.status}", not published`);
  if (!normaliseVersion(form.version)) push(null, 'error', 'version_missing', 'form has no version');
  let submitButtons = 0;

  for (const n of nodes) {
    if (!n || typeof n.id !== 'string' || typeof n.type !== 'string') {
      push(null, 'error', 'node_malformed', 'node without string id/type'); continue;
    }
    if (seenIds.has(n.id)) { push(n.id, 'error', 'duplicate_node_id', `duplicate node id ${n.id}`); continue; }
    seenIds.add(n.id);
    // ---- never silently drop a property that could carry behaviour ----
    const extraKeys = Object.keys(n).filter((k) => !KNOWN_NODE_KEYS.has(k));
    if (extraKeys.length) {
      for (const k of extraKeys) push(n.id, 'error', BEHAVIOUR_KEYS.has(k) ? 'node_behaviour_unsupported' : 'node_property_unknown',
        `${n.type}: property "${k}" is not supported and would be silently ignored (${BEHAVIOUR_KEYS.has(k) ? 'validation / conditional / default rule' : 'unknown property'})`);
      continue;
    }
    const so = n.selectOptions as Record<string, unknown> | undefined;
    const extraSel = so ? Object.keys(so).filter((k) => !KNOWN_SELECT_KEYS.has(k)) : [];
    if (extraSel.length) { push(n.id, 'error', 'node_property_unknown', `selectOptions: "${extraSel.join(',')}" is not supported`); continue; }
    const fo = n.fileOptions as Record<string, unknown> | undefined;
    const extraFile = fo ? Object.keys(fo).filter((k) => !KNOWN_FILE_KEYS.has(k)) : [];
    if (extraFile.length) { push(n.id, 'error', 'node_property_unknown', `fileOptions: "${extraFile.join(',')}" is not supported`); continue; }
    if (n.callerId !== undefined) push(n.id, 'info', 'caller_id_ignored', 'callerId is a Votel automation key; it has no portal behaviour');
    const label = (n.label ?? '').trim();
    const cf = typeof n.contactField === 'string' && n.contactField ? n.contactField : null;
    const width = n.style?.width === 'half' ? 'half' : n.style?.width === 'third' ? 'third' : 'full';
    const base = { key: n.id, label: label || n.id, required: n.required === true, width } as const;

    // ---- structural / display-only ----
    if (n.type === 'button') {
      if (n.buttonOptions?.action === 'submit') { consumed++; submitButtons++; }
      else push(n.id, 'error', 'button_action_unsupported', `button action "${n.buttonOptions?.action ?? 'none'}" is not supported`);
      if (cf) push(n.id, 'error', 'mapping_on_display_node', 'button carries a contact mapping');
      continue;
    }
    if (n.type === 'section' || n.type === 'statement') {
      if (cf) { push(n.id, 'error', 'mapping_on_display_node', `${n.type} carries a contact mapping`); continue; }
      if (n.type === 'section') blocks.push({ type: 'section', label: n.sectionOptions?.title?.trim() || label || 'Section', description: n.description });
      else blocks.push({ type: 'paragraph', text: (n.description ?? label) || '' });
      continue;
    }

    // ---- unsupported in v1 (explicit, reported) ----
    if (n.type === 'payment') { push(n.id, 'error', 'type_unsupported', 'payment: billing is out of scope'); continue; }
    // full_name: supported only when the mapping is unambiguous (unmapped, or a custom_* text field).
    // Mapped to the contact's own identity `full_name` it is ambiguous (the observed forms label it "Child's full name"
    // yet map it to the PARENT contact's derived name), so it is rejected with an actionable message.
    if (n.type === 'full_name' && cf && !classifyContactField(cf).kind.startsWith('custom') && classifyContactField(cf).kind !== 'student_slot') {
      push(n.id, 'error', 'full_name_mapping_ambiguous', `full_name is mapped to identity field "${cf}": prefilling/writing a person's name over the contact's own name is ambiguous. Unmap it or map it to a custom_* field in Votel.`);
      continue;
    }

    // ---- contact mapping validation ----
    if (cf) {
      const cls = classifyContactField(cf);
      if (cls.kind === 'invalid') { push(n.id, 'error', 'contact_field_unsupported', `contactField "${cf}" is not a supported standard or custom_* key`); continue; }
      const prev = seenFields.get(cf);
      if (prev) { push(n.id, 'error', 'contact_field_duplicate', `contactField "${cf}" is already mapped by ${prev}`); continue; }
      seenFields.set(cf, n.id);
    }

    let block: AdaptedBlock | null = null;
    if (n.type === 'file_upload') {
      // Portal-side storage only (existing parent upload model). The file is NEVER sent to Votel and NEVER written to the
      // mapped contact field, so the mapping is deliberately not recorded in `mappings`.
      const f = n.fileOptions ?? {};
      const maxMb = typeof f.maxSize === 'number' && f.maxSize > 0 ? Math.min(f.maxSize, 10) : 10;
      if (typeof f.maxSize === 'number' && f.maxSize > 10) push(n.id, 'warning', 'file_size_capped', `maxSize ${f.maxSize} MB exceeds the portal cap; capped at 10 MB`);
      const multiple = f.multiple === true || (typeof f.maxFiles === 'number' && f.maxFiles > 1);
      if (f.multiple === false && typeof f.maxFiles === 'number' && f.maxFiles > 1) push(n.id, 'warning', 'file_options_inconsistent', `multiple=false but maxFiles=${f.maxFiles}; treated as multiple (up to ${f.maxFiles})`);
      push(n.id, 'warning', 'file_stored_in_portal_only', `uploads are stored in the portal database${cf ? ` and are NOT written to contact field ${cf}` : ''}; Votel has no verified file API`);
      blocks.push({ ...base, type: 'file_upload', accept: Array.isArray(f.accept) ? f.accept.join(',') : undefined, multiple, max_size_mb: maxMb, max_files: typeof f.maxFiles === 'number' ? f.maxFiles : multiple ? 5 : 1 } as AdaptedBlock);
      continue;
    }
    if (n.type === 'full_name') {
      block = { ...base, type: 'text', placeholder: n.placeholder };
    } else if (n.type in TEXT_TYPES) {
      block = { ...base, type: TEXT_TYPES[n.type], placeholder: n.placeholder };
    } else if (n.type === 'textarea') {
      block = { ...base, type: 'textarea', placeholder: n.placeholder };
    } else if (n.type === 'dob') {
      block = { ...base, type: 'date', help: n.description };
    } else if (n.type === 'select') {
      const options = n.selectOptions?.options ?? [];
      if (options.length === 0) { push(n.id, 'error', 'select_no_options', 'select without options'); continue; }
      block = { ...base, type: 'select', options: options.map((o) => ({ value: String(o.value), label: String(o.label) })) };
    } else if (n.type === 'checkbox') {
      const options = n.selectOptions?.options ?? [];
      block = options.length
        ? { ...base, type: 'multi_checkbox', options: options.map((o) => ({ value: String(o.value), label: String(o.label) })) }
        : { ...base, type: 'checkbox' };
    } else if (n.type === 'consent') {
      // Real Votel forms map consents to contact custom fields. Allowed for custom_* only; the value is
      // 'true'/'false' and, like every field, is written back ONLY if the school approves it at import.
      if (cf && classifyContactField(cf).kind === 'standard') { push(n.id, 'error', 'consent_maps_to_identity_field', `consent cannot map to identity field ${cf}`); continue; }
      if (cf) push(n.id, 'warning', 'consent_mapped', `consent writes "${cf}" on the contact if approved — confirm the school wants portal consent recorded there`);
      block = { ...base, label: (n.consentText ?? label) || n.id, type: 'checkbox' };
    } else if (n.type === 'signature') {
      if (cf) { push(n.id, 'error', 'mapping_on_signature', 'signature nodes cannot write to a contact field'); continue; }
      block = { ...base, type: 'signature_drawn' };
    } else {
      push(n.id, 'error', 'type_unsupported', `node type "${n.type}" is not supported`);
      continue;
    }

    if (cf) {
      block.votel_contact_field = cf;
      block.prefill = `meta:${cf}`;                 // resolved from the live contact via the renderer's contactFields channel
      mappings[n.id] = cf;
      if (classifyContactField(cf).kind === 'standard') {
        block.readOnly = true;
        push(n.id, 'info', 'standard_field_prefill_only', `${cf} is prefill-only and locked (identity field; not written back in v1)`);
      }
    }
    blocks.push(block);
  }

  if (submitButtons === 0) push(null, 'warning', 'no_submit_button', 'no submit button found; portal supplies its own');
  if (submitButtons > 1) push(null, 'warning', 'multiple_submit_buttons', `${submitButtons} submit buttons`);
  if (nodes.some((n) => n && n.required === undefined)) push(null, 'info', 'required_absent', '`required` is absent on some nodes (treated as false) — differs from the documented shape');
  if (nodes.some((n) => n && (n as { position?: unknown }).position === undefined)) push(null, 'info', 'position_absent', '`position` is absent; array order is used');

  const rejected = issues.filter((i) => i.severity === 'error' && i.nodeId !== null).length;
  const report: CompatReport = {
    votelFormId: form.id,
    version: normaliseVersion(form.version),
    schemaHash: schemaHash(nodes),
    status: form.status,
    ok: !issues.some((i) => i.severity === 'error'),
    nodeCount: nodes.length,
    mapped: Object.keys(mappings).length,
    consumed,
    rejected,
    issues,
  };
  return { blocks, mappings, report };
}

// ---------------------------------------------------------------------------
// Re-check an already-approved import against what Votel returns NOW.
// ---------------------------------------------------------------------------
export type DriftResult =
  | { ok: true }
  | { ok: false; reason: 'version_changed' | 'schema_changed' | 'not_published'; detail: string };

export function checkDrift(approved: { version: string; schemaHash: string }, live: VotelForm): DriftResult {
  if (live.status !== 'published') return { ok: false, reason: 'not_published', detail: `live status is ${live.status}` };
  const v = normaliseVersion(live.version);
  if (v !== approved.version) return { ok: false, reason: 'version_changed', detail: `approved ${approved.version}, live ${v}` };
  if (schemaHash(live.nodes) !== approved.schemaHash) return { ok: false, reason: 'schema_changed', detail: 'nodes changed without a version bump' };
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Answer validation (server-side; never trust the browser's own checks).
// ---------------------------------------------------------------------------
export type AnswerResult = { ok: true; value: string } | { ok: false; error: string };

const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,255}\.[^\s@]{2,}$/;
const PHONE_RE = /^[+()\-.\s\d]{7,25}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
/** Real calendar date? Date.parse alone is not enough: V8 rolls 2019-02-30 over to March 2. */
export function isRealDate(s: string): boolean {
  if (!DATE_RE.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

export function validateAnswer(block: AdaptedBlock, raw: unknown): AnswerResult {
  if (!('key' in block)) return { ok: false, error: 'display block takes no answer' };
  const required = 'required' in block && block.required === true;
  const s = typeof raw === 'string' ? raw.trim() : raw === undefined || raw === null ? '' : String(raw).trim();
  if (s === '') return required ? { ok: false, error: 'required' } : { ok: true, value: '' };
  switch (block.type) {
    case 'text': return s.length <= 500 ? { ok: true, value: s } : { ok: false, error: 'too long' };
    case 'textarea': return s.length <= 4000 ? { ok: true, value: s } : { ok: false, error: 'too long' };
    case 'email': return EMAIL_RE.test(s) ? { ok: true, value: s } : { ok: false, error: 'invalid email' };
    case 'tel': return PHONE_RE.test(s) ? { ok: true, value: s } : { ok: false, error: 'invalid phone' };
    case 'date': return isRealDate(s) ? { ok: true, value: s } : { ok: false, error: 'invalid date' };
    case 'select': return block.options.some((o) => o.value === s) ? { ok: true, value: s } : { ok: false, error: 'not an allowed option' };
    case 'multi_checkbox': {
      const vals = s.split(',').map((x) => x.trim()).filter(Boolean);
      return vals.every((v) => block.options.some((o) => o.value === v)) ? { ok: true, value: vals.join(',') } : { ok: false, error: 'not an allowed option' };
    }
    case 'checkbox': {
      const yes = s === 'true' || s === 'on' || s === '1';
      const no = s === 'false' || s === '0';
      if (!yes && !no) return { ok: false, error: 'invalid checkbox' };
      if (required && no) return { ok: false, error: 'required' };
      return { ok: true, value: yes ? 'true' : 'false' };
    }
    case 'signature_drawn': return s.length <= 400_000 ? { ok: true, value: s } : { ok: false, error: 'too large' };
    default: return { ok: false, error: `unsupported block type ${block.type}` };
  }
}
