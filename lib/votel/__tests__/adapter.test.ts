import test from 'node:test';
import assert from 'node:assert/strict';
import { adaptVotelForm, checkDrift, classifyContactField, normaliseVersion, schemaHash, validateAnswer, type AdaptedBlock } from '../form-adapter.ts';
import { NODES, sandboxForm } from './fixtures.ts';

test('sandbox-shaped form adapts cleanly; every node is accounted for', () => {
  const r = adaptVotelForm(sandboxForm());
  assert.equal(r.report.ok, true);
  assert.equal(r.report.version, '1.1');
  assert.equal(r.report.consumed, 1, 'only the submit button is consumed');
  assert.equal(r.blocks.length + r.report.consumed + r.report.rejected, r.report.nodeCount, 'nothing silently dropped');
  assert.equal(r.mappings.n_s1a, 'custom_student_1_allergies');
  assert.equal(Object.keys(r.mappings).length, 10);
});

test('standard contact fields are prefill-only and locked; custom fields are editable', () => {
  const r = adaptVotelForm(sandboxForm());
  const by = (id: string) => r.blocks.find((b) => 'key' in b && b.key === id) as AdaptedBlock & { readOnly?: boolean };
  for (const id of ['n_first', 'n_last', 'n_email', 'n_phone']) assert.equal(by(id).readOnly, true, id);
  assert.notEqual(by('n_s1a').readOnly, true);
  assert.equal(by('n_s1a').prefill, 'meta:custom_student_1_allergies');
});

test('unsupported elements are REJECTED with a reason, never dropped', () => {
  const badForm = sandboxForm({ nodes: [
    ...NODES,
    { id: 'x_beh', type: 'text', label: 'Has rule', validation: { pattern: '^[A-Z]+$' } },
    { id: 'x_cond', type: 'text', label: 'Conditional', visibleIf: { field: 'x', equals: 'y' } },
    { id: 'x_unk', type: 'text', label: 'Odd', fancyNewProp: 1 },
    { id: 'x_pay', type: 'payment', label: 'Pay' },
    { id: 'x_full', type: 'full_name', label: 'Full', contactField: 'full_name' },
    { id: 'x_weird', type: 'hologram', label: '?' },
    { id: 'x_company', type: 'text', label: 'Co', contactField: 'company' },
    { id: 'x_dup', type: 'text', label: 'dup', contactField: 'custom_student_1_allergies' },
    { id: 'x_sel', type: 'select', label: 'empty select' },
    { id: 'x_btn', type: 'button', label: 'Go', buttonOptions: { action: 'url' } },
  ] });
  const bad = adaptVotelForm(badForm);
  assert.equal(bad.report.ok, false);
  const codes = new Map(bad.report.issues.filter((i) => i.nodeId).map((i) => [i.nodeId, i.code]));
  assert.equal(codes.get('x_beh'), 'node_behaviour_unsupported');
  assert.equal(codes.get('x_cond'), 'node_behaviour_unsupported');
  assert.equal(codes.get('x_unk'), 'node_property_unknown');
  assert.equal(codes.get('x_pay'), 'type_unsupported');
  assert.equal(codes.get('x_full'), 'full_name_mapping_ambiguous');
  assert.equal(codes.get('x_weird'), 'type_unsupported');
  assert.equal(codes.get('x_company'), 'contact_field_unsupported');
  assert.equal(codes.get('x_dup'), 'contact_field_duplicate');
  assert.equal(codes.get('x_sel'), 'select_no_options');
  assert.equal(codes.get('x_btn'), 'button_action_unsupported');
  assert.equal(bad.blocks.length + bad.report.consumed + bad.report.rejected, bad.report.nodeCount);
});

test('version floats normalise; hash is order-independent; drift is detected even without a version bump', () => {
  assert.equal(normaliseVersion(5), '5.0');
  assert.equal(normaliseVersion(1.1), '1.1');
  assert.equal(normaliseVersion('4.1'), '4.1');
  assert.equal(schemaHash([{ id: 'a', type: 'text', label: 'x' }]), schemaHash([{ label: 'x', type: 'text', id: 'a' }]));
  const approved = { version: '1.1', schemaHash: schemaHash(NODES) };
  assert.deepEqual(checkDrift(approved, sandboxForm()), { ok: true });
  const edited = sandboxForm({ nodes: NODES.map((n) => (n.id === 'n_s1a' ? { ...n, contactField: 'custom_student_2_allergies' } : n)) });
  const d = checkDrift(approved, edited);
  assert.equal(d.ok, false); assert.equal(!d.ok && d.reason, 'schema_changed');
  assert.equal((checkDrift(approved, sandboxForm({ version: 1.2 })) as { reason: string }).reason, 'version_changed');
  assert.equal((checkDrift(approved, sandboxForm({ status: 'draft' })) as { reason: string }).reason, 'not_published');
});

test('contact field classification', () => {
  assert.deepEqual(classifyContactField('custom_student_2_allergies'), { kind: 'student_slot', slot: 2, base: 'allergies' });
  assert.deepEqual(classifyContactField('email'), { kind: 'standard', field: 'email' });
  assert.equal(classifyContactField('custom_emergency_contact_name').kind, 'custom');
  for (const k of ['company', 'CUSTOM_x', 'custom_', '../x', 'custom_a-b']) assert.equal(classifyContactField(k).kind, 'invalid', k);
});

test('server-side answer validation', () => {
  const blk = (b: Partial<AdaptedBlock> & { type: string }) => ({ key: 'k', label: 'L', ...b }) as unknown as AdaptedBlock;
  assert.deepEqual(validateAnswer(blk({ type: 'text', required: true }), '  '), { ok: false, error: 'required' });
  assert.deepEqual(validateAnswer(blk({ type: 'text' }), ''), { ok: true, value: '' });
  assert.equal(validateAnswer(blk({ type: 'email' }), 'nope').ok, false);
  assert.equal(validateAnswer(blk({ type: 'tel' }), '215-555-0101').ok, true);
  assert.equal(validateAnswer(blk({ type: 'tel' }), 'abc').ok, false);
  assert.equal(validateAnswer(blk({ type: 'text' }), 'x'.repeat(501)).ok, false);
  assert.equal(validateAnswer(blk({ type: 'date' }), '2026-02-30x').ok, false);
  const sel = blk({ type: 'select', options: [{ value: 'a', label: 'A' }] } as never);
  assert.equal(validateAnswer(sel, 'a').ok, true); assert.equal(validateAnswer(sel, 'b').ok, false);
  assert.equal(validateAnswer(blk({ type: 'checkbox', required: true }), 'false').ok, false);
  assert.equal(validateAnswer(blk({ type: 'checkbox', required: true }), 'on').ok, true);
});

test('consent mapped to a custom_* field is accepted with a warning (real forms do this)', () => {
  const r = adaptVotelForm(sandboxForm({ nodes: [{ id: 'c1', type: 'consent', label: 'ok', consentText: 'I agree', contactField: 'custom_consent_1' }, { id: 'b', type: 'button', buttonOptions: { action: 'submit' } }] }));
  assert.equal(r.report.ok, true);
  assert.equal(r.mappings.c1, 'custom_consent_1');
  assert.ok(r.report.issues.some((i) => i.code === 'consent_mapped' && i.severity === 'warning'));
});

test('consent mapped to an identity field is rejected', () => {
  const r = adaptVotelForm(sandboxForm({ nodes: [{ id: 'c2', type: 'consent', label: 'x', contactField: 'email' }] }));
  assert.equal(r.report.ok, false);
  assert.equal(r.report.issues.find((i) => i.nodeId === 'c2')?.code, 'consent_maps_to_identity_field');
});
