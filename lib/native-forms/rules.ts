// SHARED rule engine for native-form requirements. PURE and CLIENT-SAFE (no node imports): the SAME module computes conditional
// visibility in the browser (to show/hide fields) and on the server (to decide what is required, validated and stored).
//
// EVIDENCE STATUS (read this before wiring anything):
//   * No verified native Growth Suite schema for conditional visibility, validation rules or default values exists in this repo
//     (sandbox forms: 111 nodes, 17 types, none carry such properties; see docs/votel/M2-S4-FORM-COMPATIBILITY.md).
//   * So these rules are a PORTAL-SIDE OVERLAY keyed by native node id, exactly like prefill bindings. The native->rule mapper is
//     BLOCKED (lib/native-forms/native-rules.ts reports it as such). Nothing here claims native compatibility.
//
// SECURITY MODEL
//   * Visibility is ALWAYS recomputed on the server from the server-trusted values (locked prefill seeded first). The browser never
//     states which fields are hidden; a posted "hidden" claim has no representation and is rejected as an unknown field.
//   * A hidden field's value is treated as EMPTY for every dependent rule, is never required and never stored.
//   * Dependencies are evaluated in topological order; cycles, self references and unknown references make the form unsupported.

export type RuleOp = 'equals' | 'not_equals' | 'empty' | 'not_empty';
export interface RuleCondition { field: string; op?: RuleOp; equals?: string[] }
export interface RuleGroup { match: 'all' | 'any'; conditions: RuleNode[] }
export type RuleNode = RuleCondition | RuleGroup;

export interface FieldRules {
  visibleWhen?: RuleNode;
  min?: string | number; max?: string | number;          // date (ISO yyyy-mm-dd) or number blocks
  minLength?: number; maxLength?: number;               // text-like blocks, in characters
  pattern?: string; patternMessage?: string;            // full-match, safe subset (see safePattern)
  defaultValue?: string;                                // initial value only; never silently injected on submit
}
export type RuleOverlay = Record<string, FieldRules>;
/** Minimal block shape the engine needs (AdaptedBlock satisfies it). */
export interface RuleBlock { key: string; type: string; required?: boolean; options?: ReadonlyArray<{ value: string; label: string }> }
/** Compiled, JSON-serialisable plan: safe to hand to the browser. `hash` is computed on the server. */
export interface RulePlan { rules: RuleOverlay; order: string[]; hash: string }
export interface RuleIssue { nodeId: string | null; code: string; message: string }

const KNOWN_RULE_KEYS = new Set(['visibleWhen', 'min', 'max', 'minLength', 'maxLength', 'pattern', 'patternMessage', 'defaultValue']);
const TEXTLIKE = new Set(['text', 'textarea', 'email', 'tel']);
const MAX_DEPTH = 4, MAX_NODES = 20, MAX_EQUALS = 50;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export function isRealIsoDate(s: string): boolean {
  if (!DATE_RE.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

export const isGroup = (n: RuleNode): n is RuleGroup => !!n && typeof n === 'object' && 'conditions' in n;

/** Fields a rule node reads (flattened). */
export function referencedFields(n: RuleNode | undefined): string[] {
  if (!n) return [];
  return isGroup(n) ? n.conditions.flatMap(referencedFields) : [n.field];
}

// ---------------------------------------------------------------------------------------------------------------------
// Regex safety: a deliberately small, linear-ish subset. Rejects backreferences, lookaround, named groups, nested/alternated
// quantified groups (catastrophic backtracking) and huge counted repeats. Inputs are length-capped before matching.
// ---------------------------------------------------------------------------------------------------------------------
export function safePattern(src: string): { ok: true; re: RegExp } | { ok: false; reason: string } {
  if (typeof src !== 'string' || src.length === 0 || src.length > 200) return { ok: false, reason: 'pattern must be 1-200 characters' };
  if (/\\[1-9k]|\(\?[<=!]|\(\?<[A-Za-z]/.test(src)) return { ok: false, reason: 'backreferences, lookaround and named groups are not supported' };
  if (/\((?:[^()\\]|\\.)*[+*](?:[^()\\]|\\.)*\)\s*(?:[+*]|\{)/.test(src)) return { ok: false, reason: 'nested quantifiers are not supported' };
  if (/\((?:[^()\\]|\\.)*\|(?:[^()\\]|\\.)*\)\s*(?:[+*]|\{\d*,)/.test(src)) return { ok: false, reason: 'quantified alternation is not supported' };
  if (/\{\d{4,}|,\d{4,}\}/.test(src)) return { ok: false, reason: 'repeat counts above 999 are not supported' };
  try { return { ok: true, re: new RegExp(`^(?:${src})$`, 'u') }; } catch { return { ok: false, reason: 'pattern does not compile' }; }
}
export const PATTERN_INPUT_CAP = 1000;

// ---------------------------------------------------------------------------------------------------------------------
// Static check ("compile"): everything that can be wrong with an overlay is caught BEFORE a form can be assigned or rendered.
// `validateDefault` is injected by the server so this file stays free of node-only imports.
// ---------------------------------------------------------------------------------------------------------------------
export type DefaultValidator = (block: RuleBlock, value: string, rules: FieldRules) => string | null;
export type CompileResult = { ok: true; plan: Omit<RulePlan, 'hash'> } | { ok: false; issues: RuleIssue[] };

export function compileRules(blocks: ReadonlyArray<RuleBlock>, overlay: RuleOverlay | undefined, validateDefault?: DefaultValidator): CompileResult {
  const issues: RuleIssue[] = [];
  const err = (nodeId: string | null, code: string, message: string) => issues.push({ nodeId, code, message });
  const byKey = new Map(blocks.map((b) => [b.key, b]));
  const rules: RuleOverlay = {};
  const deps = new Map<string, string[]>();

  for (const [key, r] of Object.entries(overlay ?? {})) {
    const b = byKey.get(key);
    if (!b) { err(key, 'rule_target_unknown', `rules target "${key}" which is not an input of this form`); continue; }
    if (!r || typeof r !== 'object') { err(key, 'rule_malformed', 'rules must be an object'); continue; }
    const extra = Object.keys(r).filter((k) => !KNOWN_RULE_KEYS.has(k));
    if (extra.length) { err(key, 'rule_property_unknown', `unsupported rule propert${extra.length > 1 ? 'ies' : 'y'}: ${extra.join(', ')}`); continue; }

    if (r.visibleWhen !== undefined) {
      let nodes = 0;
      const walk = (n: RuleNode, depth: number): boolean => {
        if (!n || typeof n !== 'object') { err(key, 'rule_malformed', 'condition must be an object'); return false; }
        if (++nodes > MAX_NODES) { err(key, 'rule_too_large', `more than ${MAX_NODES} conditions`); return false; }
        if (depth > MAX_DEPTH) { err(key, 'rule_too_deep', `nesting deeper than ${MAX_DEPTH}`); return false; }
        if (isGroup(n)) {
          if (n.match !== 'all' && n.match !== 'any') { err(key, 'rule_match_invalid', 'match must be "all" or "any"'); return false; }
          if (!Array.isArray(n.conditions) || n.conditions.length === 0) { err(key, 'rule_group_empty', 'a group needs at least one condition'); return false; }
          return n.conditions.map((c) => walk(c, depth + 1)).every(Boolean);
        }
        const c = n as RuleCondition;
        if (typeof c.field !== 'string' || !c.field) { err(key, 'rule_field_missing', 'condition without a field'); return false; }
        if (c.field === key) { err(key, 'rule_self_reference', 'a field cannot depend on itself'); return false; }
        const t = byKey.get(c.field);
        if (!t) { err(key, 'rule_field_unknown', `condition references unknown field "${c.field}"`); return false; }
        const op = c.op ?? 'equals';
        if (!['equals', 'not_equals', 'empty', 'not_empty'].includes(op)) { err(key, 'rule_op_unknown', `unsupported operator "${String(op)}"`); return false; }
        if (op === 'equals' || op === 'not_equals') {
          if (!Array.isArray(c.equals) || c.equals.length === 0 || c.equals.length > MAX_EQUALS || c.equals.some((v) => typeof v !== 'string' || v.length > 200)) { err(key, 'rule_equals_invalid', 'equals must be 1-50 strings'); return false; }
          if (t.options && c.equals.some((v) => v !== '' && !t.options!.some((o) => o.value === v))) { err(key, 'rule_value_not_an_option', `"${c.field}" has no option matching one of ${JSON.stringify(c.equals)}`); return false; }
        } else if (c.equals !== undefined) { err(key, 'rule_equals_invalid', `${op} takes no values`); return false; }
        return true;
      };
      if (walk(r.visibleWhen, 1)) deps.set(key, referencedFields(r.visibleWhen));
    }
    const num = (v: unknown) => typeof v === 'number' && Number.isFinite(v);
    if (r.min !== undefined || r.max !== undefined) {
      if (b.type === 'date') {
        for (const [n, v] of [['min', r.min], ['max', r.max]] as const) if (v !== undefined && !(typeof v === 'string' && isRealIsoDate(v))) err(key, 'rule_bound_invalid', `${n} must be a real YYYY-MM-DD date`);
        if (typeof r.min === 'string' && typeof r.max === 'string' && r.min > r.max) err(key, 'rule_bounds_inverted', 'min is after max');
      } else if (b.type === 'number') {
        for (const [n, v] of [['min', r.min], ['max', r.max]] as const) if (v !== undefined && !num(v)) err(key, 'rule_bound_invalid', `${n} must be a finite number`);
        if (num(r.min) && num(r.max) && (r.min as number) > (r.max as number)) err(key, 'rule_bounds_inverted', 'min is above max');
      } else err(key, 'rule_not_applicable', `min/max apply to date and number inputs, not ${b.type}`);
    }
    if (r.minLength !== undefined || r.maxLength !== undefined || r.pattern !== undefined) {
      if (!TEXTLIKE.has(b.type)) err(key, 'rule_not_applicable', `length/pattern rules apply to text inputs, not ${b.type}`);
    }
    for (const [n, v] of [['minLength', r.minLength], ['maxLength', r.maxLength]] as const) if (v !== undefined && !(Number.isInteger(v) && v >= 0 && v <= 4000)) err(key, 'rule_bound_invalid', `${n} must be an integer 0-4000`);
    if (Number.isInteger(r.minLength) && Number.isInteger(r.maxLength) && (r.minLength as number) > (r.maxLength as number)) err(key, 'rule_bounds_inverted', 'minLength is above maxLength');
    if (r.pattern !== undefined) { const p = safePattern(r.pattern); if (!p.ok) err(key, 'rule_pattern_unsafe', p.reason); }
    if (r.patternMessage !== undefined && (typeof r.patternMessage !== 'string' || r.patternMessage.length > 120)) err(key, 'rule_message_invalid', 'patternMessage must be <= 120 characters');
    if (r.defaultValue !== undefined && typeof r.defaultValue !== 'string') err(key, 'default_invalid', 'defaultValue must be a string');
    rules[key] = r;
  }

  // dependency order (Kahn) over ALL inputs; any leftover node is in a cycle
  const order: string[] = [];
  const indeg = new Map<string, number>(blocks.map((b) => [b.key, 0]));
  const out = new Map<string, string[]>();
  for (const [k, from] of deps) for (const f of new Set(from)) { if (!indeg.has(f)) continue; indeg.set(k, (indeg.get(k) ?? 0) + 1); out.set(f, [...(out.get(f) ?? []), k]); }
  const queue = blocks.map((b) => b.key).filter((k) => indeg.get(k) === 0);
  while (queue.length) { const k = queue.shift()!; order.push(k); for (const n of out.get(k) ?? []) { indeg.set(n, indeg.get(n)! - 1); if (indeg.get(n) === 0) queue.push(n); } }
  if (order.length !== blocks.length) err(null, 'rule_cycle', `circular visibility dependency among: ${blocks.map((b) => b.key).filter((k) => !order.includes(k)).join(', ')}`);

  // defaults must themselves be valid for their field (type, options, bounds, pattern) — checked last, with the server's validator
  if (!issues.length && validateDefault) {
    for (const [key, r] of Object.entries(rules)) {
      if (r.defaultValue === undefined) continue;
      const msg = validateDefault(byKey.get(key)!, r.defaultValue, r);
      if (msg) err(key, 'default_invalid', `default value is not valid for this field: ${msg}`);
    }
  }
  return issues.length ? { ok: false, issues } : { ok: true, plan: { rules, order } };
}

// ---------------------------------------------------------------------------------------------------------------------
// Evaluation
// ---------------------------------------------------------------------------------------------------------------------
function condMatches(c: RuleCondition, vals: Record<string, string>, types: Map<string, string>): boolean {
  const type = types.get(c.field);
  const cur = vals[c.field] ?? '';
  const op = c.op ?? 'equals';
  const isEmpty = type === 'checkbox' ? cur !== 'true' : cur.trim() === '';
  if (op === 'empty') return isEmpty;
  if (op === 'not_empty') return !isEmpty;
  const eq = (c.equals ?? []).map(String);
  // a multi-select matches when ANY selected value is listed; every other type compares the whole value
  const hit = type === 'multi_checkbox' ? cur.split(',').map((x) => x.trim()).filter(Boolean).some((p) => eq.includes(p)) : eq.includes(cur);
  return op === 'equals' ? hit : !hit;
}
export function evalRule(n: RuleNode, vals: Record<string, string>, types: Map<string, string>): boolean {
  if (isGroup(n)) { const r = n.conditions.map((c) => evalRule(c, vals, types)); return n.match === 'any' ? r.some(Boolean) : r.every(Boolean); }
  return condMatches(n, vals, types);
}

export interface Resolved { visible: Set<string>; values: Record<string, string> }
/**
 * Resolve which inputs are visible. `values` must already contain the server-trusted values (locked prefill seeded BEFORE posted
 * values). Controllers are evaluated first; a hidden field's value is cleared before any dependent reads it.
 */
export function resolveVisibility(blocks: ReadonlyArray<RuleBlock>, plan: Pick<RulePlan, 'rules' | 'order'> | undefined, values: Record<string, string>): Resolved {
  const types = new Map(blocks.map((b) => [b.key, b.type]));
  const vals: Record<string, string> = { ...values };
  const visible = new Set<string>();
  const order = plan?.order?.length ? plan.order : blocks.map((b) => b.key);
  for (const key of order) {
    const rule = plan?.rules[key]?.visibleWhen;
    if (!rule || evalRule(rule, vals, types)) visible.add(key); else vals[key] = '';
  }
  return { visible, values: vals };
}

/** Initial values only (rendering). The server never injects defaults into a submission that omits a field. */
export function defaultsOf(plan: Pick<RulePlan, 'rules'> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, r] of Object.entries(plan?.rules ?? {})) if (r.defaultValue !== undefined) out[k] = r.defaultValue;
  return out;
}

/** Rule-level checks on an already base-validated, non-empty value. Returns an error message or null. */
export function checkValueRules(block: RuleBlock, value: string, r: FieldRules | undefined): string | null {
  if (!r || value === '') return null;
  if (block.type === 'date') {
    if (typeof r.min === 'string' && value < r.min) return `Must be on or after ${r.min}.`;
    if (typeof r.max === 'string' && value > r.max) return `Must be on or before ${r.max}.`;
  } else if (block.type === 'number') {
    const n = Number(value);
    if (typeof r.min === 'number' && n < r.min) return `Must be at least ${r.min}.`;
    if (typeof r.max === 'number' && n > r.max) return `Must be at most ${r.max}.`;
  } else if (TEXTLIKE.has(block.type)) {
    const len = Array.from(value).length;
    if (r.minLength !== undefined && len < r.minLength) return `Must be at least ${r.minLength} characters.`;
    if (r.maxLength !== undefined && len > r.maxLength) return `Must be at most ${r.maxLength} characters.`;
    if (r.pattern !== undefined) {
      const p = safePattern(r.pattern);
      if (!p.ok) return 'This field has an invalid rule.';               // defence in depth: never evaluate an unsafe pattern
      if (value.length > PATTERN_INPUT_CAP || !p.re.test(value)) return r.patternMessage ?? 'Doesn’t match the expected format.';
    }
  }
  return null;
}
