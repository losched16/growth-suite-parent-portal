// Native-form compatibility: element-by-element behaviour, file validation, and the REAL 12 sandbox form schemas.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { adaptVotelForm, validateAnswer, type AdaptedBlock } from '../form-adapter.ts';
import { validateUploads, sanitizeFilename, type FileBlockSpec } from '../files.ts';
import { submitVotelForm, VotelSubmitError } from '../submit.ts';
import { ID, NODES, importedForm, world } from './fixtures.ts';
import type { VotelForm, VotelNode } from '../types.ts';

const form = (nodes: VotelNode[]): VotelForm => ({ id: ID.formId, name: 'F', slug: 's', status: 'published', version: 1, nodes });
const btn: VotelNode = { id: 'b', type: 'button', buttonOptions: { action: 'submit', text: 'Go' } };
const adapt = (nodes: VotelNode[]) => adaptVotelForm(form([...nodes, btn]));
const blockOf = (r: ReturnType<typeof adapt>, id: string) => r.blocks.find((b) => 'key' in b && b.key === id) as AdaptedBlock | undefined;
const codes = (r: ReturnType<typeof adapt>) => r.report.issues.map((i) => i.code);

// ---------------------------------------------------------------- element matrix
test('M1 text / textarea / email / phone / first / last map and validate', () => {
  const r = adapt([
    { id: 't', type: 'text', label: 'T', required: true }, { id: 'ta', type: 'textarea', label: 'TA' },
    { id: 'e', type: 'email', label: 'E' }, { id: 'p', type: 'phone', label: 'P' },
    { id: 'f', type: 'first_name', label: 'F' }, { id: 'l', type: 'last_name', label: 'L' },
  ]);
  assert.ok(r.report.ok);
  assert.deepEqual(['t', 'ta', 'e', 'p', 'f', 'l'].map((k) => blockOf(r, k)!.type), ['text', 'textarea', 'email', 'tel', 'text', 'text']);
  assert.equal(validateAnswer(blockOf(r, 't')!, '').ok, false, 'required');
  assert.equal(validateAnswer(blockOf(r, 'e')!, 'not-an-email').ok, false);
  assert.equal(validateAnswer(blockOf(r, 'e')!, 'a@b.co').ok, true);
  assert.equal(validateAnswer(blockOf(r, 'p')!, 'abc').ok, false);
  assert.equal(validateAnswer(blockOf(r, 'p')!, '+1 (555) 010-0100').ok, true);
});
test('M2 dob (date) validates real calendar dates', () => {
  const r = adapt([{ id: 'd', type: 'dob', label: 'DOB' }]);
  assert.equal(blockOf(r, 'd')!.type, 'date');
  assert.equal(validateAnswer(blockOf(r, 'd')!, '2019-02-30').ok, false, 'impossible calendar date');
  assert.equal(validateAnswer(blockOf(r, 'd')!, '2019-05-17').ok, true);
  assert.equal(validateAnswer(blockOf(r, 'd')!, '2024-02-29').ok, true, 'leap day');
  assert.equal(validateAnswer(blockOf(r, 'd')!, '2023-02-29').ok, false);
  assert.equal(validateAnswer(blockOf(r, 'd')!, '2023-13-01').ok, false);
  assert.equal(validateAnswer(blockOf(r, 'd')!, '05/17/2019').ok, false);
});
test('M3 select (dropdown) only accepts listed options; checkbox with options is a multi-select', () => {
  const opts = { options: [{ label: 'A', value: 'a' }, { label: 'B', value: 'b' }, { label: 'C', value: 'c' }] };
  const r = adapt([{ id: 's', type: 'select', label: 'S', selectOptions: opts }, { id: 'm', type: 'checkbox', label: 'M', selectOptions: opts }, { id: 'c1', type: 'checkbox', label: 'Single' }]);
  assert.equal(blockOf(r, 's')!.type, 'select'); assert.equal(blockOf(r, 'm')!.type, 'multi_checkbox'); assert.equal(blockOf(r, 'c1')!.type, 'checkbox');
  assert.equal(validateAnswer(blockOf(r, 's')!, 'z').ok, false); assert.equal(validateAnswer(blockOf(r, 's')!, 'a').ok, true);
  assert.deepEqual(validateAnswer(blockOf(r, 'm')!, 'a, c'), { ok: true, value: 'a,c' });
  assert.equal(validateAnswer(blockOf(r, 'm')!, 'a,z').ok, false);
});
test('M4 required consent must be ticked; unticked optional consent is recorded as false', () => {
  const r = adapt([{ id: 'c', type: 'consent', label: 'C', consentText: 'I agree', required: true }, { id: 'o', type: 'consent', label: 'O', consentText: 'Optional' }]);
  assert.equal(validateAnswer(blockOf(r, 'c')!, 'false').ok, false); assert.equal(validateAnswer(blockOf(r, 'c')!, 'true').ok, true);
  assert.deepEqual(validateAnswer(blockOf(r, 'o')!, 'false'), { ok: true, value: 'false' });
});
test('M5 signature maps to the drawn-signature block, is never a contact write, and has a size cap', () => {
  const r = adapt([{ id: 'sg', type: 'signature', label: 'Sign', required: true }]);
  assert.equal(blockOf(r, 'sg')!.type, 'signature_drawn');
  assert.equal(validateAnswer(blockOf(r, 'sg')!, '').ok, false);
  assert.equal(validateAnswer(blockOf(r, 'sg')!, 'data:image/png;base64,' + 'A'.repeat(1000)).ok, true);
  assert.equal(validateAnswer(blockOf(r, 'sg')!, 'x'.repeat(400_001)).ok, false);
  assert.ok(adapt([{ id: 'sg', type: 'signature', label: 'Sign', contactField: 'custom_sig' }]).report.issues.some((i) => i.code === 'mapping_on_signature'));
});
test('M6 full_name: supported when unmapped or mapped to custom_*; REJECTED when mapped to the contact identity', () => {
  assert.ok(adapt([{ id: 'n', type: 'full_name', label: 'Child name' }]).report.ok);
  const c = adapt([{ id: 'n', type: 'full_name', label: 'Child name', contactField: 'custom_student_1_full_name' }]);
  assert.ok(c.report.ok); assert.equal(c.mappings.n, 'custom_student_1_full_name'); assert.equal(blockOf(c, 'n')!.type, 'text');
  const bad = adapt([{ id: 'n', type: 'full_name', label: "Child's full name", contactField: 'full_name' }]);
  assert.equal(bad.report.ok, false); assert.ok(codes(bad).includes('full_name_mapping_ambiguous'));
});
test('M7 file_upload: supported, limits carried, stored portal-side, mapping deliberately NOT recorded', () => {
  const r = adapt([{ id: 'u', type: 'file_upload', label: 'Docs', contactField: 'custom_upload_documents', fileOptions: { accept: ['application/pdf', 'image/png'], maxSize: 10, maxFiles: 5, multiple: false } }]);
  assert.ok(r.report.ok);
  const b = blockOf(r, 'u') as unknown as { accept: string; multiple: boolean; max_size_mb: number; max_files: number };
  assert.deepEqual([b.accept, b.multiple, b.max_size_mb, b.max_files], ['application/pdf,image/png', true, 10, 5]);
  assert.equal(r.mappings.u, undefined, 'file must never be written to the contact field');
  assert.ok(codes(r).includes('file_stored_in_portal_only')); assert.ok(codes(r).includes('file_options_inconsistent'));
  assert.ok(codes(adapt([{ id: 'u', type: 'file_upload', label: 'x', fileOptions: { maxSize: 50 } }])).includes('file_size_capped'));
});
test('M8 validation rules, conditional visibility and unknown properties are REJECTED (never silently dropped)', () => {
  for (const [prop, val, code] of [['validation', { min: 3 }, 'node_behaviour_unsupported'], ['conditions', [{ a: 1 }], 'node_behaviour_unsupported'], ['visibleIf', {}, 'node_behaviour_unsupported'], ['maxLength', 10, 'node_behaviour_unsupported'], ['pattern', '^a', 'node_behaviour_unsupported'], ['defaultValue', 'x', 'node_behaviour_unsupported'], ['brandNew', 1, 'node_property_unknown']] as const) {
    const r = adapt([{ id: 'x', type: 'text', label: 'X', [prop]: val }]);
    assert.equal(r.report.ok, false, prop); assert.ok(codes(r).includes(code), prop);
  }
});
test('M9 payment and unknown element types (e.g. radio/date/rating not observed in the sandbox) are rejected, not guessed', () => {
  for (const type of ['payment', 'radio', 'date', 'rating', 'matrix', 'hologram']) {
    const r = adapt([{ id: 'x', type, label: 'X' }]);
    assert.equal(r.report.ok, false, type); assert.ok(codes(r).includes('type_unsupported'), type);
  }
});

// ---------------------------------------------------------------- file validation
const pdf = (n = 100) => { const b = new Uint8Array(n); b.set([0x25, 0x50, 0x44, 0x46]); return b; };
const png = () => { const b = new Uint8Array(64); b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]); return b; };
const spec = (o: Partial<FileBlockSpec> = {}): FileBlockSpec => ({ label: 'Docs', required: false, max_size_mb: 10, max_files: 1, ...o });
test('F1 valid PDF/PNG accepted; sha256 and measured size recorded', () => {
  const r = validateUploads(spec({ accept: 'application/pdf,image/png', max_files: 2 }), [{ name: 'a.pdf', type: 'application/pdf', bytes: pdf() }, { name: 'b.png', type: 'image/png', bytes: png() }]);
  assert.ok(r.ok); if (r.ok) { assert.equal(r.files[0].sizeBytes, 100); assert.match(r.files[0].sha256, /^[0-9a-f]{64}$/); }
});
test('F2 required, count, empty, oversize, bad type, not-accepted type, and spoofed content are all refused', () => {
  assert.deepEqual(validateUploads(spec({ required: true }), []), { ok: false, error: 'required' });
  assert.equal(validateUploads(spec(), []).ok, true);
  assert.equal(validateUploads(spec(), [{ name: 'a', type: 'application/pdf', bytes: pdf() }, { name: 'b', type: 'application/pdf', bytes: pdf() }]).ok, false, 'max_files');
  assert.equal(validateUploads(spec(), [{ name: 'e.pdf', type: 'application/pdf', bytes: new Uint8Array(0) }]).ok, false, 'empty');
  assert.equal(validateUploads(spec({ max_size_mb: 1 }), [{ name: 'big.pdf', type: 'application/pdf', bytes: pdf(1048577) }]).ok, false, 'oversize vs block cap');
  assert.equal(validateUploads(spec({ max_size_mb: 50 }), [{ name: 'big.pdf', type: 'application/pdf', bytes: pdf(10 * 1048576 + 1) }]).ok, false, 'oversize vs portal cap');
  assert.equal(validateUploads(spec(), [{ name: 'x.exe', type: 'application/x-msdownload', bytes: pdf() }]).ok, false, 'type not allow-listed');
  assert.equal(validateUploads(spec({ accept: 'image/*' }), [{ name: 'a.pdf', type: 'application/pdf', bytes: pdf() }]).ok, false, 'type not accepted by form');
  assert.equal(validateUploads(spec({ accept: 'image/*' }), [{ name: 'a.png', type: 'image/png', bytes: png() }]).ok, true, 'glob accept');
  assert.equal(validateUploads(spec(), [{ name: 'evil.pdf', type: 'application/pdf', bytes: new TextEncoder().encode('<html><script>alert(1)</script>') }]).ok, false, 'HTML renamed to pdf');
  assert.equal(validateUploads(spec(), [{ name: 'evil.png', type: 'image/png', bytes: pdf() }]).ok, false, 'pdf bytes labelled png');
});
test('F3 filenames are sanitised (path traversal, control chars, hidden files, length)', () => {
  assert.equal(sanitizeFilename('../../etc/passwd'), 'passwd'); assert.equal(sanitizeFilename('C:\\x\\y\\doc.pdf'), 'doc.pdf');
  assert.equal(sanitizeFilename('.htaccess'), 'htaccess'); assert.equal(sanitizeFilename('a\u0000b"<>.pdf'), 'ab.pdf');
  assert.equal(sanitizeFilename('').length > 0, true); assert.ok(sanitizeFilename('x'.repeat(500)).length <= 200);
});

// ---------------------------------------------------------------- submit with files (family + student scope, multiple children)
const FILE_NODES: VotelNode[] = [...NODES.filter((n) => n.type !== 'button'), { id: 'n_up', type: 'file_upload', label: 'Physician form', required: false, fileOptions: { accept: ['application/pdf'], maxSize: 2, maxFiles: 1, multiple: false } }, NODES.find((n) => n.type === 'button')!];
function fileWorld() { const w = world(); w.mapping.imports = [importedForm({ nodes: FILE_NODES })]; return w; }
test('F4 submit with a valid file: stored once, answer records the filename only, contact write unaffected', async () => {
  const w = fileWorld(); const stored: unknown[] = [];
  const subs = w.subs; const orig = subs.insertIdempotent.bind(subs); subs.insertIdempotent = (r, f) => { stored.push(f); return orig(r, f); };
  const r = await submitVotelForm({ claims: w.claimsA, assignmentId: ID.assignStu1, studentId: ID.stuA1, idempotencyKey: 'k'.repeat(20), answers: { n_s1a: 'Fish' }, files: { n_up: [{ name: 'phys.pdf', type: 'application/pdf', bytes: pdf(500) }] } }, w.deps);
  assert.equal(r.syncStatus, 'synced');
  const [files] = stored as Array<Array<{ fieldKey: string; originalFilename: string }>>;
  assert.deepEqual(files.map((f) => [f.fieldKey, f.originalFilename]), [['n_up', 'phys.pdf']]);
  assert.match([...subs.rows.values()][0].answers.n_up, /1 file\(s\): phys\.pdf/);
  assert.deepEqual(Object.keys(w.votel.writes[0].fields), ['custom_student_1_allergies'], 'nothing file-related is sent to Votel');
});
test('F5 invalid file / file under a non-file key / file bytes in answers → rejected, nothing persisted or written', async () => {
  const w = fileWorld(); const base = { claims: w.claimsA, assignmentId: ID.assignStu1, studentId: ID.stuA1, answers: { n_s1a: 'x' } };
  const bad = [
    { files: { n_up: [{ name: 'a.exe', type: 'application/x-msdownload', bytes: pdf() }] } },
    { files: { n_up: [{ name: 'big.pdf', type: 'application/pdf', bytes: pdf(3 * 1048576) }] } },   // block cap is 2 MB
    { files: { n_s1a: [{ name: 'a.pdf', type: 'application/pdf', bytes: pdf() }] } },               // not a file field
    { files: { n_nope: [{ name: 'a.pdf', type: 'application/pdf', bytes: pdf() }] } },
    { answers: { n_up: 'data:application/pdf;base64,AAAA' } },                                        // bytes smuggled as an answer
  ];
  for (const [i, extra] of bad.entries()) {
    await assert.rejects(submitVotelForm({ ...base, idempotencyKey: `bad${i}`.padEnd(20, 'x'), ...extra } as never, w.deps), (e: unknown) => e instanceof VotelSubmitError);
  }
  assert.equal(w.subs.rows.size, 0); assert.equal(w.votel.writes.length, 0);
});
test('F6 multiple children on one contact: slot scoping still applies when files are present', async () => {
  const w = fileWorld();
  const r = await submitVotelForm({ claims: w.claimsA, assignmentId: ID.assignFamily, studentId: ID.stuA2, idempotencyKey: 'm'.repeat(20), answers: { n_s1a: 'SLOT1-ATTEMPT', n_s2a: 'Dairy' }, files: { n_up: [{ name: 'a.pdf', type: 'application/pdf', bytes: pdf() }] } }, w.deps);
  assert.equal(r.syncStatus, 'synced'); assert.deepEqual(Object.keys(w.votel.writes[0].fields), ['custom_student_2_allergies']);
  assert.equal([...w.subs.rows.values()][0].studentId, ID.stuA2);
});

// ---------------------------------------------------------------- the real sandbox forms
const real = JSON.parse(readFileSync(join(import.meta.dirname, '../../../scripts/votel/fixtures/redacted/12_all_forms_schema.json'), 'utf8')).forms as VotelForm[];
const EXPECT: Record<string, { ok: boolean; errors?: string[] }> = {
  'Parent Portal - Family Information Update Test': { ok: true }, 'Open House Registration': { ok: true },
  'Parent Portal - Emergency Contacts': { ok: true }, 'Parent Portal - Tuition Agreement': { ok: false, errors: ['full_name_mapping_ambiguous'] },
  'Parent Portal - Consent Package': { ok: true }, 'Parent Portal - Health Form': { ok: false, errors: ['full_name_mapping_ambiguous'] },
  'Parent Portal - Enrollment Checklist': { ok: true }, 'Parent Portal Welcome': { ok: true }, 'Tuition Setup': { ok: false, errors: ['type_unsupported'] },
  'Enrollment Documents Checklist': { ok: true }, 'Admissions Application': { ok: true }, 'Admissions Inquiry': { ok: true },
};
test('R-real: all 12 sandbox form schemas adapt with the documented outcome (no silent drops)', () => {
  assert.equal(real.length, 12);
  for (const f of real) {
    const r = adaptVotelForm(f); const exp = EXPECT[f.name];
    assert.ok(exp, `unexpected form ${f.name}`);
    assert.equal(r.report.ok, exp.ok, `${f.name}: ${JSON.stringify(r.report.issues.filter((i) => i.severity === 'error'))}`);
    if (exp.errors) assert.deepEqual([...new Set(r.report.issues.filter((i) => i.severity === 'error').map((i) => i.code))].sort(), exp.errors.sort(), f.name);
    // accounting invariant: every node is mapped, consumed or rejected
    assert.equal(r.blocks.length + r.report.consumed + r.report.rejected, r.report.nodeCount, `${f.name} node accounting`);
  }
});
