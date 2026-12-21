// Shared rule engine: unit tests (pure). Includes PARITY with the legacy isBlockVisible so the two renderers cannot silently diverge.
import test from 'node:test';
import assert from 'node:assert/strict';
import { compileRules, evalRule, resolveVisibility, safePattern, checkValueRules, defaultsOf, type RuleBlock, type RuleNode } from '../rules.ts';
import { isBlockVisible } from '../../forms/prefill.ts';
import { NATIVE_RULE_MAPPING_STATUS, nativeRulesAvailable } from '../native-rules.ts';

const B = (key: string, type = 'text', extra: Partial<RuleBlock> = {}): RuleBlock => ({ key, type, ...extra });
const yn = [{ value: 'Yes', label: 'Yes' }, { value: 'No', label: 'No' }];
const blocks: RuleBlock[] = [B('a', 'select', { options: yn }), B('b', 'select', { options: yn }), B('c'), B('d', 'multi_checkbox', { options: [{ value: 'x', label: 'x' }, { value: 'y', label: 'y' }] }), B('e', 'checkbox'), B('f', 'date'), B('g', 'number')];
const compile = (overlay: Record<string, object>) => compileRules(blocks, overlay as never);

test('match-all / match-any / nested groups evaluate correctly', () => {
  const types = new Map(blocks.map((b) => [b.key, b.type]));
  const all: RuleNode = { match: 'all', conditions: [{ field: 'a', equals: ['Yes'] }, { field: 'b', equals: ['Yes'] }] };
  const any: RuleNode = { match: 'any', conditions: [{ field: 'a', equals: ['Yes'] }, { field: 'b', equals: ['Yes'] }] };
  assert.equal(evalRule(all, { a: 'Yes', b: 'Yes' }, types), true);
  assert.equal(evalRule(all, { a: 'Yes', b: 'No' }, types), false);
  assert.equal(evalRule(any, { a: 'No', b: 'Yes' }, types), true);
  assert.equal(evalRule(any, { a: 'No', b: 'No' }, types), false);
  const nested: RuleNode = { match: 'all', conditions: [{ field: 'a', equals: ['Yes'] }, { match: 'any', conditions: [{ field: 'b', equals: ['Yes'] }, { field: 'c', op: 'not_empty' }] }] };
  assert.equal(evalRule(nested, { a: 'Yes', b: 'No', c: 'hello' }, types), true);
  assert.equal(evalRule(nested, { a: 'Yes', b: 'No', c: '' }, types), false);
  assert.equal(evalRule(nested, { a: 'No', b: 'Yes', c: 'hello' }, types), false);
});
test('operators: not_equals, empty, not_empty; checkbox false counts as empty; multi-select matches ANY selected value', () => {
  const types = new Map(blocks.map((b) => [b.key, b.type]));
  assert.equal(evalRule({ field: 'a', op: 'not_equals', equals: ['Yes'] }, { a: 'No' }, types), true);
  assert.equal(evalRule({ field: 'a', op: 'not_equals', equals: ['Yes'] }, { a: 'Yes' }, types), false);
  assert.equal(evalRule({ field: 'c', op: 'empty' }, { c: '  ' }, types), true);
  assert.equal(evalRule({ field: 'e', op: 'empty' }, { e: 'false' }, types), true);
  assert.equal(evalRule({ field: 'e', op: 'not_empty' }, { e: 'true' }, types), true);
  assert.equal(evalRule({ field: 'd', equals: ['y'] }, { d: 'x,y' }, types), true);
  assert.equal(evalRule({ field: 'd', equals: ['z'] }, { d: 'x,y' }, types), false);
});
test('a HIDDEN controller reads as empty for its dependents (no stale-value leak)', () => {
  const r = compile({ b: { visibleWhen: { field: 'a', equals: ['Yes'] } }, c: { visibleWhen: { field: 'b', equals: ['Yes'] } } });
  assert.ok(r.ok); if (!r.ok) return;
  const out = resolveVisibility(blocks, r.plan, { a: 'No', b: 'Yes', c: 'text' });   // b is hidden (a=No) even though it holds "Yes"
  assert.equal(out.visible.has('b'), false);
  assert.equal(out.visible.has('c'), false, 'c depends on b, which is hidden => b is empty => c hidden');
  assert.equal(out.values.b, '');
});
test('dependency order does not depend on block order (controller declared AFTER its dependent)', () => {
  const rev = [...blocks].reverse();
  const r = compileRules(rev, { b: { visibleWhen: { field: 'a', equals: ['Yes'] } }, c: { visibleWhen: { field: 'b', equals: ['Yes'] } } });
  assert.ok(r.ok); if (!r.ok) return;
  assert.ok(r.plan.order.indexOf('a') < r.plan.order.indexOf('b') && r.plan.order.indexOf('b') < r.plan.order.indexOf('c'));
  const out = resolveVisibility(rev, r.plan, { a: 'Yes', b: 'Yes', c: 'z' });
  assert.deepEqual([...out.visible].filter((k) => ['a', 'b', 'c'].includes(k)).sort(), ['a', 'b', 'c']);
});
test('compile rejects: cycles, self reference, unknown field/target/property, inverted bounds, wrong-type rules, empty groups, too deep, bad operator', () => {
  const code = (o: Record<string, object>) => { const r = compile(o); assert.equal(r.ok, false); return r.ok ? '' : r.issues.map((i) => i.code).join(','); };
  assert.match(code({ b: { visibleWhen: { field: 'c', equals: ['x'] } }, c: { visibleWhen: { field: 'b', equals: ['Yes'] } } }), /rule_cycle/);
  assert.match(code({ b: { visibleWhen: { field: 'b', equals: ['Yes'] } } }), /rule_self_reference/);
  assert.match(code({ b: { visibleWhen: { field: 'nope', equals: ['Yes'] } } }), /rule_field_unknown/);
  assert.match(code({ nope: { minLength: 1 } }), /rule_target_unknown/);
  assert.match(code({ c: { showIf: 'x' } }), /rule_property_unknown/);
  assert.match(code({ f: { min: '2026-12-31', max: '2026-01-01' } }), /rule_bounds_inverted/);
  assert.match(code({ g: { min: 10, max: 1 } }), /rule_bounds_inverted/);
  assert.match(code({ f: { min: '2026-02-30' } }), /rule_bound_invalid/);
  assert.match(code({ a: { minLength: 1 } }), /rule_not_applicable/);
  assert.match(code({ c: { min: 1 } }), /rule_not_applicable/);
  assert.match(code({ c: { visibleWhen: { match: 'all', conditions: [] } } }), /rule_group_empty/);
  assert.match(code({ c: { visibleWhen: { match: 'xor', conditions: [{ field: 'a', equals: ['Yes'] }] } } }), /rule_match_invalid/);
  assert.match(code({ c: { visibleWhen: { field: 'a', op: 'matches', equals: ['Yes'] } } }), /rule_op_unknown/);
  assert.match(code({ c: { visibleWhen: { field: 'a', equals: ['Maybe'] } } }), /rule_value_not_an_option/);
  let deep: RuleNode = { field: 'a', equals: ['Yes'] }; for (let i = 0; i < 6; i++) deep = { match: 'all', conditions: [deep] };
  assert.match(code({ c: { visibleWhen: deep } }), /rule_too_deep/);
});
test('unsafe / catastrophic patterns are rejected at compile time and never evaluated', () => {
  for (const bad of ['(a+)+$', '(a|aa)+', '(.*)*x', '(a*)*', '\\1', '(?=a)a', '(?<n>a)\\k<n>', 'a{99999}', '', 'x'.repeat(201), '[', '(?<!a)b']) assert.equal(safePattern(bad).ok, false, bad);
  for (const ok of ['[A-Z]{2}\\d{6}', '\\d{3}-\\d{4}', '[a-z ]{1,40}', '(abc)?\\d+']) assert.equal(safePattern(ok).ok, true, ok);
  assert.equal(compile({ c: { pattern: '(a+)+$' } }).ok, false);
  assert.match(checkValueRules(B('c'), 'aaaa', { pattern: '(a+)+$' }) ?? '', /invalid rule/, 'defence in depth at evaluation');
  assert.equal(checkValueRules(B('c'), 'x'.repeat(1001), { pattern: '[x]+' }) !== null, true, 'inputs over the cap never reach the regex');
});
test('value rules: date bounds, number bounds, length (code points), anchored pattern', () => {
  assert.equal(checkValueRules(B('f', 'date'), '2026-05-01', { min: '2026-06-01' })?.includes('on or after'), true);
  assert.equal(checkValueRules(B('f', 'date'), '2026-06-01', { min: '2026-06-01', max: '2026-06-01' }), null);
  assert.equal(checkValueRules(B('f', 'date'), '2026-07-01', { max: '2026-06-30' })?.includes('on or before'), true);
  assert.equal(checkValueRules(B('g', 'number'), '4', { min: 5 })?.includes('at least'), true);
  assert.equal(checkValueRules(B('g', 'number'), '11', { max: 10 })?.includes('at most'), true);
  assert.equal(checkValueRules(B('g', 'number'), '10', { min: 5, max: 10 }), null);
  assert.equal(checkValueRules(B('c'), 'ab', { minLength: 3 })?.includes('at least'), true);
  assert.equal(checkValueRules(B('c'), 'abcd', { maxLength: 3 })?.includes('at most'), true);
  assert.equal(checkValueRules(B('c'), '😀😀😀', { maxLength: 3 }), null, 'length counts characters, not UTF-16 units');
  assert.equal(checkValueRules(B('c'), 'AB1234567', { pattern: '[A-Z]{2}\\d{6}' }) !== null, true, 'pattern is a FULL match, not a substring match');
  assert.equal(checkValueRules(B('c'), 'AB123456', { pattern: '[A-Z]{2}\\d{6}' }), null);
});
test('defaults are exposed for rendering only', () => {
  assert.deepEqual(defaultsOf({ rules: { c: { defaultValue: 'hi' }, a: {} } }), { c: 'hi' });
});

// ---- PARITY with the legacy isBlockVisible (the legacy path itself is untouched) -----------------------------------------------
test('PARITY: single, match-all and match-any shapes give the SAME answer as the legacy isBlockVisible across a value matrix', () => {
  const types = new Map<string, string>([['p', 'select'], ['q', 'select'], ['r', 'text']]);
  const vals = ['', 'x', 'y', 'z'];
  const shapes = [
    { field: 'p', equals: ['x'] },
    { field: 'p', equals: ['x', 'y'] },
    { match: 'all', conditions: [{ field: 'p', equals: ['x'] }, { field: 'q', equals: ['y'] }] },
    { match: 'any', conditions: [{ field: 'p', equals: ['x'] }, { field: 'q', equals: ['y'] }, { field: 'r', equals: ['z'] }] },
  ] as const;
  let n = 0;
  for (const shape of shapes) for (const p of vals) for (const q of vals) for (const r of vals) {
    const values = { p, q, r };
    assert.equal(evalRule(shape as unknown as RuleNode, values, types), isBlockVisible(shape as never, values), JSON.stringify({ shape, values }));
    n++;
  }
  assert.equal(n, 4 * 64);
});
test('native rule mapping is reported BLOCKED for every capability (no native schema evidence): the overlay is never presented as native compatibility', () => {
  for (const [cap, status] of Object.entries(NATIVE_RULE_MAPPING_STATUS)) { assert.equal(status, 'blocked_no_native_schema_evidence', cap); assert.equal(nativeRulesAvailable(cap as never), false); }
});
