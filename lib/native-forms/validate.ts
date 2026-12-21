// SERVER-side half of the shared native-form engine: answer validation + overlay compilation + whole-submission evaluation.
// Reuses the EXISTING validateAnswer (lib/votel/form-adapter.ts) for every base type, so legacy and new renderers cannot diverge on
// what a valid email/phone/date/select/checkbox is. This module only ADDS rule evaluation on top.
import { createHash } from 'node:crypto';
import { validateAnswer, type AdaptedBlock } from '../votel/form-adapter.ts';
import { checkValueRules, compileRules, resolveVisibility, type FieldRules, type RuleIssue, type RuleOverlay, type RulePlan } from './rules.ts';

const canon = (v: unknown): unknown => Array.isArray(v) ? v.map(canon) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, canon((v as Record<string, unknown>)[k])])) : v;
export const sha256 = (v: unknown) => createHash('sha256').update(JSON.stringify(canon(v))).digest('hex');

type Base = { ok: true; value: string } | { ok: false; error: string };
const NUMBER_RE = /^-?\d{1,15}(\.\d{1,10})?$/;

/** One field: base type validation (shared with the legacy native path) + overlay rules. Never trusts the browser. */
export function validateFieldValue(block: AdaptedBlock, raw: unknown, rules?: FieldRules): Base {
  if (!('key' in block)) return { ok: false, error: 'display block takes no answer' };
  let base: Base;
  if ((block.type as string) === 'number') {            // engine-only type: no native node produces it today (see compatibility doc)
    const s = raw === undefined || raw === null ? '' : String(raw).trim();
    base = s === '' ? (block.required ? { ok: false, error: 'required' } : { ok: true, value: '' }) : NUMBER_RE.test(s) ? { ok: true, value: s } : { ok: false, error: 'invalid number' };
  } else base = validateAnswer(block, raw);
  if (!base.ok || base.value === '') return base;
  const msg = checkValueRules(block as never, base.value, rules);
  return msg ? { ok: false, error: msg } : base;
}

export type CompiledRules = { ok: true; plan: RulePlan | null } | { ok: false; issues: RuleIssue[] };
/** Compile + statically verify an overlay. Returns plan=null when there is no overlay, so rule-free forms are byte-for-byte unchanged. */
export function compileFormRules(blocks: ReadonlyArray<AdaptedBlock>, overlay: RuleOverlay | undefined, boundKeys: ReadonlySet<string> = new Set()): CompiledRules {
  if (!overlay || Object.keys(overlay).length === 0) return { ok: true, plan: null };
  const inputs = blocks.filter((b): b is AdaptedBlock & { key: string } => 'key' in b);
  const r = compileRules(inputs as never, overlay, (block, value, rules) => {
    if (boundKeys.has(block.key)) return 'fields filled from school records cannot have a default';
    const v = validateFieldValue({ ...(block as unknown as AdaptedBlock), required: false } as AdaptedBlock, value, { ...rules, visibleWhen: undefined });
    return v.ok ? null : v.error;
  });
  if (!r.ok) return r;
  return { ok: true, plan: { ...r.plan, hash: sha256(r.plan.rules) } };
}

export interface Prefilled { value: string; locked: boolean; source?: string }
export type EvalResult =
  | { ok: true; answers: Record<string, string>; lockedKeys: string[]; visibleKeys: string[]; strippedKeys: string[]; values: Record<string, string> }
  | { ok: false; code: 'unknown_field' | 'tampered_field' | 'validation'; fieldErrors: Record<string, string> };

/**
 * Whole-submission evaluation, identical on every call path. Order matters:
 *   1. unknown keys rejected (this is also what makes a forged "I hid this field" claim impossible: there is no such field);
 *   2. server-trusted locked values SEED the value map, so a forged controller cannot steer visibility;
 *   3. posted values are normalised, then visibility is resolved on the server;
 *   4. hidden fields are stripped (never required, never stored); visible ones are validated with their rules.
 */
export function evaluateSubmission(blocks: ReadonlyArray<AdaptedBlock>, prefill: Record<string, Prefilled>, raw: Record<string, unknown>, plan: RulePlan | null): EvalResult {
  const inputs = blocks.filter((b): b is AdaptedBlock & { key: string } => 'key' in b);
  const known = new Set(inputs.map((b) => b.key));
  const unknown = Object.keys(raw).filter((k) => !known.has(k));
  if (unknown.length) return { ok: false, code: 'unknown_field', fieldErrors: Object.fromEntries(unknown.map((k) => [k, 'not a field of this form'])) };

  const seed: Record<string, string> = {};
  for (const b of inputs) {
    const p = prefill[b.key];
    if (p?.locked) { seed[b.key] = p.value; continue; }
    const sent = raw[b.key];
    const n = validateAnswer({ ...b, required: false } as AdaptedBlock, sent);      // normalise only (e.g. checkbox "on" -> "true")
    seed[b.key] = n.ok ? n.value : String(sent ?? '').trim();
  }
  const { visible, values } = resolveVisibility(inputs as never, plan ?? undefined, seed);

  const fieldErrors: Record<string, string> = {}, answers: Record<string, string> = {}, lockedKeys: string[] = [], strippedKeys: string[] = [];
  let tampered = false;
  for (const b of inputs) {
    const p = prefill[b.key]; const sent = raw[b.key];
    if (!visible.has(b.key)) { if (sent !== undefined && String(sent).trim() !== '') strippedKeys.push(b.key); continue; }
    if (p?.locked) {
      if (sent !== undefined && String(sent).trim() !== p.value) { fieldErrors[b.key] = 'This information is set by the school and can’t be changed here.'; tampered = true; continue; }
      answers[b.key] = p.value; lockedKeys.push(b.key); continue;
    }
    const r = validateFieldValue(b, sent, plan?.rules[b.key]);
    if (!r.ok) { fieldErrors[b.key] = r.error === 'required' ? 'This field is required.' : r.error.endsWith('.') ? r.error : `Invalid: ${r.error}.`; continue; }
    if (r.value !== '') answers[b.key] = r.value;
  }
  if (Object.keys(fieldErrors).length) return { ok: false, code: tampered ? 'tampered_field' : 'validation', fieldErrors };
  return { ok: true, answers, lockedKeys, visibleKeys: [...visible], strippedKeys, values };
}
