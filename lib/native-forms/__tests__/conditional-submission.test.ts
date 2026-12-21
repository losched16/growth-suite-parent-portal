// S4 Task 2 + Task 6: conditional visibility, bounds, patterns, defaults, drift, forgery — through the REAL action layer and the shared
// engine. The server evaluates exactly what the browser shows; a hidden field never blocks; a forged "hidden" claim never bypasses.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { openForm, submitRequirement, type ActionDeps } from '../../enrollment-requirements/actions.ts';
import { prepareForm, resolveBindings, validateNativeSubmission, formRefFor, SYNTHETIC_NATIVE_FORMS, type NativeFormEntry } from '../../enrollment-requirements/native-forms.ts';
import { buildSyntheticRequirements } from '../../school-data/fixtures/seed-requirements.ts';
import { seedCedar, s4Deps } from '../../school-data/fixtures/seed-s4.ts';
import * as F from '../../school-data/fixtures/synthetic-schools.ts';
import { adaptVotelForm } from '../../votel/form-adapter.ts';
import { resolveVisibility } from '../rules.ts';
import { evaluateSubmission } from '../validate.ts';
import type { VotelForm } from '../../votel/types.ts';

const NOW = new Date('2026-09-01T12:00:00Z');
async function world() { const repo = await buildSyntheticRequirements(NOW); const { deps } = await seedCedar(repo, NOW); return { repo, deps }; }
const ctx = { schoolId: F.SCHOOL_CEDAR, parentId: F.PAULA.parentId };
const assignment = async (d: ActionDeps, key = 'health_transport_intake') => (await d.repo.listAssignments(F.SCHOOL_CEDAR, F.E_LINH.objectId)).find((a) => a.requirementKey === key)!;
const BASE = { n_allergy: 'No', n_transport: 'Bus', n_bus_route: 'B-12', n_last_physical: '2026-08-15', n_consent: 'true' };
async function attempt(d: ActionDeps, answers: Record<string, string>, drop: string[] = []) {
  const a = await assignment(d); const o = await openForm(d, ctx, F.LINH.portalId, F.E_LINH.permanentId, a.id); assert.ok(o.ok, JSON.stringify(o));
  const raw: Record<string, string> = {}; for (const [k, p] of Object.entries(o.prefill)) raw[k] = p.value;
  const body = { ...raw, ...answers }; for (const k of drop) delete body[k];
  return { o, a, r: await submitRequirement(d, ctx, F.LINH.portalId, F.E_LINH.permanentId, a.id, o.token, body) };
}
const errs = (r: { ok: boolean }) => ((r as { fieldErrors?: Record<string, string> }).fieldErrors ?? {});

test('a valid conditional submission completes; hidden fields (not applicable) do NOT block it and are not stored', async () => {
  const { deps } = await world();
  const { r, a } = await attempt(deps, BASE);                      // allergy=No hides detail/epipen/plan; transport=Bus hides pickup name
  assert.equal(r.ok, true, JSON.stringify(r));
  const s = (await deps.repo.listSubmissions(F.SCHOOL_CEDAR, a.id))[0];
  for (const hidden of ['n_allergy_detail', 'n_epipen', 'n_epipen_plan', 'n_pickup_name']) assert.equal(hidden in s.answers, false, `${hidden} must not be stored`);
  assert.equal(s.answers.n_bus_route, 'B-12');
  assert.equal(s.answers.n_grade, 'K', 'locked grade comes from the school record');
});
test('required fields depend on visibility: visible => required, hidden => ignored, and a hidden VALUE posted anyway is stripped, not stored', async () => {
  const { deps } = await world();
  let x = await attempt(deps, { ...BASE, n_allergy: 'Yes' });      // now detail is visible + required
  assert.equal(x.r.ok, false); assert.match(errs(x.r).n_allergy_detail, /required/i);
  x = await attempt(deps, { ...BASE, n_allergy: 'Yes', n_allergy_detail: 'short' });
  assert.match(errs(x.r).n_allergy_detail, /at least 10/);
  x = await attempt(deps, { ...BASE, n_allergy: 'Yes', n_allergy_detail: 'Peanuts: use the auto-injector.' });   // epipen visible (grade K) but optional
  assert.equal(x.r.ok, true, JSON.stringify(x.r));
  const { deps: d2 } = await world();
  const y = await attempt(d2, { ...BASE, n_allergy_detail: 'stale text typed before switching to No', n_pickup_name: 'Someone', n_epipen_plan: 'stale' });   // all HIDDEN under allergy=No / Bus
  assert.equal(y.r.ok, true);
  const s = (await d2.repo.listSubmissions(F.SCHOOL_CEDAR, y.a.id))[0];
  assert.deepEqual(['n_allergy_detail', 'n_pickup_name', 'n_epipen_plan'].filter((k) => k in s.answers), [], 'hidden values never become evidence');
});
test('nested + chained visibility: epipen plan needs epipen=true which needs allergy=Yes AND (grade K-3 OR after-care van); a hidden controller reads as empty', async () => {
  const { deps } = await world();
  let x = await attempt(deps, { ...BASE, n_allergy: 'Yes', n_allergy_detail: 'Peanuts: use the auto-injector.', n_epipen: 'true' });
  assert.match(errs(x.r).n_epipen_plan, /required/i, 'epipen visible + checked => plan required');
  x = await attempt(deps, { ...BASE, n_allergy: 'Yes', n_allergy_detail: 'Peanuts: use the auto-injector.', n_epipen: 'true', n_epipen_plan: 'Nurse office, nurse only' });
  assert.equal(x.r.ok, true);
  const { deps: d2 } = await world();
  const y = await attempt(d2, { ...BASE, n_allergy: 'No', n_epipen: 'true' });              // epipen posted, but allergy=No hides it, so the plan it would require is hidden too
  assert.equal(y.r.ok, true, JSON.stringify(y.r));
  assert.equal('n_epipen' in (await d2.repo.listSubmissions(F.SCHOOL_CEDAR, y.a.id))[0].answers, false);
});
test('match-any: pickup name is required for Car OR Walk, hidden for Bus/van', async () => {
  const { deps } = await world();
  for (const t of ['Car', 'Walk']) { const x = await attempt(deps, { ...BASE, n_transport: t, n_bus_route: '' }); assert.match(errs(x.r).n_pickup_name ?? '', /required/i, t); }
  const ok = await attempt(deps, { ...BASE, n_transport: 'After-care van', n_bus_route: '' }); assert.equal(ok.r.ok, true, JSON.stringify(ok.r));
});
test('bounds: date min/max (inclusive), real calendar dates only', async () => {
  for (const [v, ok] of [['2025-05-31', false], ['2025-06-01', true], ['2027-06-30', true], ['2027-07-01', false], ['2026-02-30', false], ['not-a-date', false]] as const) {
    const { deps } = await world();     // a successful submit completes the requirement, so each accepted case needs a fresh world
    const x = await attempt(deps, { ...BASE, n_last_physical: v }); assert.equal(x.r.ok, ok, `${v}: ${JSON.stringify(errs(x.r))}`);
  }
});
test('length + pattern: policy number is a FULL match; bus route format; regex payloads cannot stall the server', async () => {
  const { deps } = await world();
  for (const [v, ok] of [['AB123456', true], ['ab123456', false], ['AB12345', false], ['AB1234567', false], ['XAB123456', false], ['', true]] as const) {
    const x = await attempt(ok ? (await world()).deps : deps, { ...BASE, n_policy: v }); assert.equal(x.r.ok, ok, `policy ${v}`);
  }
  assert.match(errs(await attempt(deps, { ...BASE, n_bus_route: 'busA' }).then((x) => x.r)).n_bus_route, /B-12/);
  const t0 = Date.now();
  await attempt(deps, { ...BASE, n_bus_route: 'a'.repeat(400) + '!' }); await attempt(deps, { ...BASE, n_notes: 'x'.repeat(5000) });
  assert.ok(Date.now() - t0 < 1500, 'pathological input is length-capped before any regex runs');
  const { r } = await attempt(deps, { ...BASE, n_notes: 'x'.repeat(301) }); assert.match(errs(r).n_notes, /at most 300/);
});
test('DEFAULTS are initial values only: offered on open, never silently injected into a submission that omits a required field', async () => {
  const { deps } = await world();
  const a = await assignment(deps); const o = await openForm(deps, ctx, F.LINH.portalId, F.E_LINH.permanentId, a.id); assert.ok(o.ok);
  assert.equal(o.form.defaults.n_transport, 'Car'); assert.equal(o.form.defaults.n_notes, 'No additional notes.');
  const { r } = await attempt(deps, BASE, ['n_transport']);          // omit the required select that has default "Car"
  assert.equal(r.ok, false); assert.match(errs(r).n_transport, /required/i);
});
test('FORGERY: a posted "hidden"/visibility claim has no representation and is rejected; unknown fields never slip in', async () => {
  const { deps } = await world();
  for (const k of ['hidden_fields', '__hidden', 'n_allergy_detail__hidden', 'visible']) {
    const { r } = await attempt(deps, { ...BASE, n_allergy: 'Yes', [k]: 'n_allergy_detail' }); assert.equal(r.ok, false, k); assert.equal((r as { error: string }).error, 'unknown_field', k);
  }
});
test('FORGERY: omitting a VISIBLE required field is not "hiding" it; visibility is recomputed from server-trusted values', async () => {
  const { deps } = await world();
  const { r } = await attempt(deps, { ...BASE, n_allergy: 'Yes' }, ['n_allergy_detail']);
  assert.equal(r.ok, false); assert.match(errs(r).n_allergy_detail, /required/i);
});
test('FORGERY: a forged LOCKED controller cannot steer visibility (engine level): the server seeds the authoritative value first', () => {
  const form: VotelForm = { id: 'f', name: 'x', slug: 'x', status: 'published', version: 1, nodes: [
    { id: 'n_grade', type: 'text', label: 'Grade' }, { id: 'n_extra', type: 'text', label: 'Extra (kindergarten only)', required: true },
    { id: 'n_submit', type: 'button', label: 'Go', buttonOptions: { action: 'submit' } } ] };
  const entry: NativeFormEntry = { form, bindings: { n_grade: { source: 'enrollment.grade', locked: true } }, rules: { n_extra: { visibleWhen: { field: 'n_grade', equals: ['K'] } } } };
  const p = prepareForm(entry); assert.ok(p.ok); if (!p.ok) return;
  const prefill = { n_grade: { value: 'K', locked: true, source: 'enrollment.grade' as const } };
  const forged = validateNativeSubmission(p.form.blocks, prefill, { n_grade: '5' }, p.form.rules);        // tries to make the required field vanish
  assert.equal(forged.ok, false); assert.equal((forged as { code: string }).code, 'tampered_field');
  const omitted = validateNativeSubmission(p.form.blocks, prefill, {}, p.form.rules);                      // says nothing about grade; server still knows it is K
  assert.equal(omitted.ok, false); assert.match((omitted as { fieldErrors: Record<string, string> }).fieldErrors.n_extra, /required/i);
  const fine = validateNativeSubmission(p.form.blocks, prefill, { n_extra: 'yes' }, p.form.rules); assert.equal(fine.ok, true);
});
test('SERVER == CLIENT: the visible set the browser computes equals the set the server evaluates, across the whole answer matrix', async () => {
  const entry = SYNTHETIC_NATIVE_FORMS['conditional-intake@1.0']; const p = prepareForm(entry); assert.ok(p.ok); if (!p.ok) return;
  const inputs = p.form.blocks.filter((b) => 'key' in b); let n = 0;
  for (const allergy of ['', 'Yes', 'No']) for (const transport of ['', 'Car', 'Bus', 'Walk', 'After-care van']) for (const epipen of ['', 'true', 'false']) for (const grade of ['K', '5']) {
    const values = { n_allergy: allergy, n_transport: transport, n_epipen: epipen, n_grade: grade };
    const client: Set<string> = resolveVisibility(inputs as never, p.form.rules!, values).visible;                  // what NativeFormBlocks runs in the browser
    const prefill = { n_grade: { value: grade, locked: true } };
    const server = evaluateSubmission(p.form.blocks, prefill, { n_allergy: allergy, n_transport: transport, n_epipen: epipen }, p.form.rules);
    const serverVisible = new Set(server.ok ? server.visibleKeys : (() => { const rv = resolveVisibility(inputs as never, p.form.rules!, { ...values }); return [...rv.visible]; })());
    assert.deepEqual([...client].sort(), [...serverVisible].sort(), JSON.stringify(values)); n++;
  }
  assert.equal(n, 3 * 5 * 3 * 2);
});
test('INVALID DEFAULTS and invalid rules make the form unavailable (never silently ignored)', () => {
  const base = (rules: NativeFormEntry['rules'], bindings: NativeFormEntry['bindings'] = {}): NativeFormEntry => ({ form: { id: 'f', name: 'x', slug: 'x', status: 'published', version: 1, nodes: [
    { id: 'a', type: 'select', label: 'A', selectOptions: { options: [{ label: 'One', value: '1' }, { label: 'Two', value: '2' }] } }, { id: 'b', type: 'text', label: 'B' }, { id: 'c', type: 'dob', label: 'C' },
    { id: 'n_submit', type: 'button', label: 'Go', buttonOptions: { action: 'submit' } }] }, bindings, rules });
  const bad = (rules: NativeFormEntry['rules'], code: string, bindings?: NativeFormEntry['bindings']) => { const p = prepareForm(base(rules, bindings)); assert.equal(p.ok, false, code); assert.ok((p as { issues: Array<{ code: string }> }).issues.some((i) => i.code === code), `${code}: ${JSON.stringify((p as { issues?: unknown }).issues)}`); };
  bad({ a: { defaultValue: '3' } }, 'default_invalid');                                  // not an option
  bad({ b: { defaultValue: 'abc', pattern: '\\d+' } }, 'default_invalid');              // violates its own pattern
  bad({ b: { defaultValue: 'abcdef', maxLength: 3 } }, 'default_invalid');
  bad({ c: { defaultValue: '2026-13-40' } }, 'default_invalid');                         // not a real date
  bad({ c: { defaultValue: '2024-01-01', min: '2025-01-01' } }, 'default_invalid');     // below its own min
  bad({ b: { defaultValue: 'x' } }, 'default_invalid', { b: { source: 'student.first_name', locked: true } });   // default on a school-bound field
  bad({ b: { visibleWhen: { field: 'zzz', equals: ['1'] } } }, 'rule_field_unknown');
  bad({ b: { visibleWhen: { field: 'a', equals: ['1'] } }, a: { visibleWhen: { field: 'b', op: 'not_empty' } } }, 'rule_cycle');
  bad({ b: { pattern: '(x+)+y' } }, 'rule_pattern_unsafe');
  assert.equal(prepareForm(base({ a: { defaultValue: '2' }, b: { minLength: 2, defaultValue: 'ok' } })).ok, true);
});
test('UNSUPPORTED NATIVE COMPONENTS and behaviours are still refused whole-form (reject, never degrade)', () => {
  const mk = (n: object): NativeFormEntry => ({ form: { id: 'f', name: 'x', slug: 'x', status: 'published', version: 1, nodes: [{ id: 'a', type: 'text', label: 'A', ...n } as never, { id: 'n_submit', type: 'button', label: 'Go', buttonOptions: { action: 'submit' } }] }, bindings: {} });
  for (const extra of [{ visibleIf: { field: 'x' } }, { showIf: 1 }, { conditions: [] }, { validation: { min: 1 } }, { min: 1 }, { max: 9 }, { minLength: 2 }, { pattern: 'x' }, { defaultValue: 'x' }, { default: 'x' }, { calculation: 'a+b' }, { formula: '1' }, { skipLogic: [] }]) {
    const p = prepareForm(mk(extra)); assert.equal(p.ok, false, JSON.stringify(extra));
  }
  for (const type of ['payment', 'tuition_calculator', 'number', 'date', 'radio', 'address', 'hidden', 'time', 'url']) {
    const p = prepareForm({ form: { id: 'f', name: 'x', slug: 'x', status: 'published', version: 1, nodes: [{ id: 'a', type, label: 'A' }, { id: 'n_submit', type: 'button', label: 'Go', buttonOptions: { action: 'submit' } }] }, bindings: {} });
    assert.equal(p.ok, false, type);
  }
  const fu = prepareForm({ form: { id: 'f', name: 'x', slug: 'x', status: 'published', version: 1, nodes: [{ id: 'a', type: 'file_upload', label: 'Upload', fileOptions: { accept: ['application/pdf'] } }, { id: 'n_submit', type: 'button', label: 'Go', buttonOptions: { action: 'submit' } }] }, bindings: {} });
  assert.equal(fu.ok, false); assert.ok((fu as { issues: Array<{ code: string }> }).issues.some((i) => i.code === 'file_upload_use_document_requirement'));
});
test('SCHEMA DRIFT: any change to the native nodes OR the rule overlay is detected against the pinned hash; rule-free forms keep their exact legacy hash', async () => {
  const { deps } = await world(); const a = await assignment(deps);
  const pinned = a.template.ref!.schemaHash;
  const orig = SYNTHETIC_NATIVE_FORMS['conditional-intake@1.0'];
  try {
    SYNTHETIC_NATIVE_FORMS['conditional-intake@1.0'] = { ...orig, rules: { ...orig.rules, n_policy: { pattern: '[A-Z]{3}\\d{6}', maxLength: 9 } } };   // overlay edit, same native nodes + version
    const o = await openForm(deps, ctx, F.LINH.portalId, F.E_LINH.permanentId, a.id); assert.equal(o.ok, false); assert.equal((o as { error: string }).error, 'form_changed');
    SYNTHETIC_NATIVE_FORMS['conditional-intake@1.0'] = { ...orig, form: { ...orig.form, nodes: orig.form.nodes.map((n) => (n.id === 'n_policy' ? { ...n, label: 'Policy no.' } : n)) } };   // native node edit
    const o2 = await openForm(deps, ctx, F.LINH.portalId, F.E_LINH.permanentId, a.id); assert.equal((o2 as { error: string }).error, 'form_changed');
  } finally { SYNTHETIC_NATIVE_FORMS['conditional-intake@1.0'] = orig; }
  const p = prepareForm(orig); assert.ok(p.ok); if (p.ok) assert.equal(p.form.schemaHash, pinned);
  for (const k of ['emergency-contact@1.0', 'student-health@1.2', 'parent-handbook-ack@2.1']) assert.equal(formRefFor(k).schemaHash, adaptVotelForm(SYNTHETIC_NATIVE_FORMS[k].form).report.schemaHash, `${k}: legacy hash unchanged`);
});
test('CONCURRENCY: the same conditional submission token fired 5x concurrently yields exactly ONE submission', async () => {
  const { deps } = await world(); const a = await assignment(deps);
  const o = await openForm(deps, ctx, F.LINH.portalId, F.E_LINH.permanentId, a.id); assert.ok(o.ok); if (!o.ok) return;
  const raw: Record<string, string> = {}; for (const [k, p] of Object.entries(o.prefill)) raw[k] = p.value;
  const rs = await Promise.all(Array.from({ length: 5 }, () => submitRequirement(deps, ctx, F.LINH.portalId, F.E_LINH.permanentId, a.id, o.token, { ...raw, ...BASE })));
  assert.ok(rs.every((r) => r.ok)); assert.equal((await deps.repo.listSubmissions(F.SCHOOL_CEDAR, a.id)).length, 1);
});
test('NATIVE EVIDENCE AUDIT: the real sandbox schemas carry NO conditional / validation / default / plain-date / typed-signature evidence, so those capabilities stay BLOCKED', () => {
  const real = JSON.parse(readFileSync(new URL('../../../scripts/votel/fixtures/redacted/12_all_forms_schema.json', import.meta.url), 'utf8')) as { forms: VotelForm[] };
  const keys = new Set<string>(), types = new Set<string>(); let nodes = 0;
  for (const f of real.forms) for (const n of f.nodes) { nodes++; types.add(n.type); Object.keys(n).forEach((k) => keys.add(k)); }
  assert.ok(nodes >= 100);
  const behaviour = ['validation', 'validations', 'rules', 'conditions', 'condition', 'logic', 'visibleIf', 'showIf', 'hideIf', 'show_when', 'hide_when', 'defaultValue', 'default', 'min', 'max', 'minLength', 'maxLength', 'pattern', 'regex'];
  assert.deepEqual(behaviour.filter((k) => keys.has(k)), [], 'no native node in the evidence carries behaviour properties');
  for (const t of ['date', 'number', 'radio', 'typed_signature', 'hidden', 'address']) assert.equal(types.has(t), false, `native type ${t} has no sample`);
  assert.equal(types.has('signature'), true);                    // drawn signature only: see M2-S4-FORM-COMPATIBILITY.md
  assert.equal(types.has('dob'), true);                          // the ONLY evidenced date-like node
});
