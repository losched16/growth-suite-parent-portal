import test from 'node:test';
import assert from 'node:assert/strict';
import { FormattedTextMcpTransport } from '../formatted-text-transport.ts';
import { NativeSchoolDataSource } from '../source.ts';
import { validateNative } from '../validate.ts';
import { NativeParseError, type NativeRecordTransport } from '../types.ts';
import { OBJECTS, SCHEMA, VALIDATION, StructuredFakeTransport, dataset, fakeServer, renderDetail, U, type Rec } from './support.ts';

const sandbox = (caller: ReturnType<typeof fakeServer>['caller']) => new FormattedTextMcpTransport(caller, { environment: 'sandbox', objects: OBJECTS, env: {} });
const code = async (p: Promise<unknown>) => { try { await p; } catch (e) { assert.ok(e instanceof NativeParseError, String(e)); return e.code; } return 'NO_ERROR'; };
const src = (t: NativeRecordTransport) => new NativeSchoolDataSource(t, { validation: VALIDATION });

// ------------------------------------------------------------------ transport guards
test('transport: sandbox-only, never production-approved, refuses production-like processes', () => {
  const { caller } = fakeServer(dataset());
  assert.equal(sandbox(caller).productionApproved, false);
  assert.throws(() => new FormattedTextMcpTransport(caller, { environment: 'production' as never, objects: OBJECTS, env: {} }), /sandbox_only/);
  for (const env of [{ NODE_ENV: 'production' }, { VERCEL_ENV: 'production' }, { GS_ENVIRONMENT: 'production' }, { GS_ENVIRONMENT: 'live' }])
    assert.throws(() => new FormattedTextMcpTransport(caller, { environment: 'sandbox', objects: OBJECTS, env }), /sandbox_only/, JSON.stringify(env));
  assert.doesNotThrow(() => new FormattedTextMcpTransport(caller, { environment: 'sandbox', objects: OBJECTS, env: { GS_ENVIRONMENT: 'staging' } }));
});
test('transport: only the two read tools can ever be invoked; names are never used to fetch', async () => {
  const { caller, calls } = fakeServer(dataset());
  const t = sandbox(caller);
  await t.list({ objectKey: 'student' }); await t.get('student', U(1));
  assert.deepEqual([...new Set(calls.map((c) => c.tool))].sort(), ['get_custom_object', 'list_custom_objects']);
  assert.equal(await code(t.get('student', 'TEST - Emma Smith')), 'bad_uuid');
  // runtime allowlist is independent of the types
  const evil = new FormattedTextMcpTransport(async (tool) => { throw new Error('should not be reached: ' + tool); }, { environment: 'sandbox', objects: OBJECTS, env: {} });
  await assert.rejects((evil as any).call('delete_custom_objects', {}), /blocked_tool/);
  await assert.rejects((evil as any).call('create_custom_objects', {}), /blocked_tool/);
});
test('transport: request validation (filters must be schema fields with simple values; cursor shape; unknown object)', async () => {
  const t = sandbox(fakeServer(dataset()).caller);
  assert.equal(await code(t.list({ objectKey: 'application', filters: [{ field: 'is_admin', equals: U(2) }] })), 'bad_request');
  assert.equal(await code(t.list({ objectKey: 'application', filters: [{ field: 'custom_test_student_reference', equals: '"}, {"x":1' }] })), 'bad_request');
  assert.equal(await code(t.list({ objectKey: 'application', cursor: 'bad cursor!' })), 'bad_cursor');
  assert.equal(await code(t.list({ objectKey: 'nope' })), 'bad_request');
  assert.equal(await code(t.get('student', 'not-a-uuid')), 'bad_uuid');
});
test('transport: structuredContent, multiple blocks, non-text and remote errors all fail closed', async () => {
  const mk = (res: any) => sandbox(async () => res);
  assert.equal(await code(mk({ content: [{ type: 'text', text: 'x' }], structuredContent: { a: 1 } }).list({ objectKey: 'student' })), 'structured_content_unsupported');
  assert.equal(await code(mk({ content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }] }).list({ objectKey: 'student' })), 'unexpected_format');
  assert.equal(await code(mk({ content: [{ type: 'image' }] }).list({ objectKey: 'student' })), 'unexpected_format');
  assert.equal(await code(mk({ isError: true, content: [{ type: 'text', text: 'Error: nope. Fix: do something else' }] }).list({ objectKey: 'student' })), 'remote_error');
});
test('transport: get rejects a server that answers with a different record', async () => {
  const recs = dataset();
  const { caller } = fakeServer(recs, { detail: () => renderDetail(recs[1], OBJECTS.student) });
  assert.equal(await code(sandbox(caller).get('student', U(1))), 'id_mismatch');
});

// ------------------------------------------------------------------ source over BOTH transports (swappability)
for (const [name, mkT] of [['formatted-text', () => sandbox(fakeServer(dataset()).caller)], ['structured', () => new StructuredFakeTransport(dataset())]] as const) {
  test(`source[${name}]: loadAll validates the whole sandbox shape`, async () => {
    const s = await src(mkT()).loadAll();
    assert.deepEqual(s.issues, []);
    assert.deepEqual(s.students.map((x) => x.permanentId).sort(), ['STU-SYN-001', 'STU-SYN-002', 'STU-SYN-003']);
    assert.equal(s.applications.length, 3); assert.equal(s.enrollments.length, 2);
    const e2 = s.enrollments.find((e) => e.permanentId === 'ENR-SYN-002')!;
    assert.equal(e2.studentNativeId, U(2)); assert.equal(e2.applicationNativeId, U(12)); assert.equal(e2.priorEnrollmentNativeId, U(21));
  });
  test(`source[${name}]: relationship filter by Student UUID returns only that Student's records`, async () => {
    const s = await src(mkT()).loadForStudent(U(2));
    assert.deepEqual(s.issues, []); assert.equal(s.applications.length, 2); assert.equal(s.enrollments.length, 2);
    assert.ok([...s.applications, ...s.enrollments].every((r) => r.studentNativeId === U(2)));
    const olivia = await src(mkT()).loadForStudent(U(3)); assert.equal(olivia.applications.length, 1); assert.equal(olivia.enrollments.length, 0);
    assert.equal(await code(src(mkT()).loadForStudent('Jack Smith')), 'bad_uuid');
  });
}
test('source: paging with limit 1 and 2 over text yields identical, duplicate-free sets (cursor + continuation header quirk)', async () => {
  const recs = dataset(); const { caller } = fakeServer(recs); const t = sandbox(caller);
  for (const limit of [1, 2]) {
    const ids: string[] = []; let cursor: string | null = null; let pages = 0;
    do { const p = await t.list({ objectKey: 'application', limit, cursor }); ids.push(...p.records.map((r) => r.id)); cursor = p.nextCursor; pages++; } while (cursor);
    assert.deepEqual(ids, [U(11), U(12), U(13)], `limit ${limit}`); assert.equal(pages, Math.ceil(3 / limit));
  }
});
test('source: repeat reads are stable', async () => {
  const t = sandbox(fakeServer(dataset()).caller); const a = await src(t).loadAll(); const b = await src(t).loadAll();
  assert.deepEqual(a, b);
});

// ------------------------------------------------------------------ source: fail-closed behaviours
test('source: list/detail disagreement (forged list field) excludes the record and reports it', async () => {
  const { caller } = fakeServer(dataset(), { list: (t, a) => a.object === 'TEST - Students' ? t.replace('custom_first_name: Emma', 'custom_first_name: Emma · custom_last_name: Evil'.replace(' · custom_last_name: Evil', '')).replace('custom_last_name: Smith', 'custom_last_name: Evil') : t });
  const s = await src(sandbox(caller)).loadAll();
  assert.ok(s.issues.some((i) => i.code === 'list_detail_mismatch'));
  assert.equal(s.students.length < 3, true);
  assert.ok(s.applications.every((a) => s.students.some((st) => st.id === a.studentNativeId)), 'no application is attached to an excluded Student');
});
test('source: incomplete runs throw instead of returning a partial snapshot', async () => {
  const recs = dataset();
  const lies = fakeServer(recs, { list: (t, a) => a.object === 'TEST - Applications' && !a.cursor ? t.replace('showing 3 of 3', 'showing 3 of 4') : t });
  assert.equal(await code(src(sandbox(lies.caller)).loadAll()), 'bad_cursor');
  const loop = fakeServer(recs, { list: (t, a) => a.object === 'TEST - Applications' && a.limit === 100 ? t.replace('showing 3 of 3', 'showing 3 of 9').replace(/$/, '\n') .replace('\n\nNext steps', '\n\nMore rows: resend the SAME call adding "cursor": "AAAAAAAAAA".\n\nNext steps') : t });
  assert.equal(await code(src(sandbox(loop.caller)).loadAll()), 'count_mismatch');
});
test('source: a server that ignores the Student filter cannot attach other Students\' records', async () => {
  const recs = dataset();
  // the "server" returns ALL applications regardless of the filter
  const bad = fakeServer(recs, { list: (t, a) => { if (a.object !== 'TEST - Applications') return t; const all = recs.filter((r) => r.kind === 'application'); return `TEST - Applications: showing ${all.length} of ${all.length} that match.\n` + all.map((r) => `  - ${r.name} · TEST - Applications > ${r.stage} · custom_application_id: ${r.fields.custom_application_id} · id: ${r.id}`).join('\n'); } });
  const s = await src(sandbox(bad.caller)).loadForStudent(U(2));
  assert.deepEqual(s.applications.map((a) => a.id).sort(), [U(11), U(12)]);
  assert.ok(s.issues.some((i) => i.code === 'filter_result_mismatch' && i.id === U(13)));
});

// ------------------------------------------------------------------ validation (pure)
const raw = (recs: Rec[]) => ({ students: recs.filter((r) => r.kind === 'student'), applications: recs.filter((r) => r.kind === 'application'), enrollments: recs.filter((r) => r.kind === 'enrollment') });
const asRaw = (r: Rec) => ({ objectKey: r.kind, id: r.id, name: r.name, pipeline: 'p', stage: r.stage, fields: { ...r.fields }, contactIds: [], completeness: 'detail' as const });
const run = (recs: Rec[]) => { const g = raw(recs); return validateNative({ students: g.students.map(asRaw), applications: g.applications.map(asRaw), enrollments: g.enrollments.map(asRaw) }, VALIDATION); };
const codes = (r: ReturnType<typeof run>) => r.issues.map((i) => i.code).sort();
test('validate: clean data has no issues', () => assert.deepEqual(run(dataset()).issues, []));
test('validate: application whose native ref and permanent Student id disagree is NOT linked to either Student', () => {
  const d = dataset(); d[3].fields.custom_student_id = 'STU-SYN-003';       // ref -> Jack, text says Olivia
  const r = run(d); assert.ok(codes(r).includes('permanent_id_mismatch'));
  assert.ok(!r.applications.some((a) => a.id === U(11)));
  assert.ok(r.enrollments.every((e) => e.applicationNativeId !== U(11)) , 'enrollments pointing at the excluded application are excluded too');
});
test('validate: enrollment pointing at another Student\'s Application is excluded', () => {
  const d = dataset(); d[6].fields.custom_test_application_reference = U(13);    // Olivia's application
  const r = run(d); assert.ok(codes(r).includes('application_student_mismatch')); assert.ok(!r.enrollments.some((e) => e.id === U(21)));
});
test('validate: ids, types, required fields, formats', () => {
  const d = dataset(); d[0].fields.custom_student_id = 'bad id with spaces'; delete d[1].fields.custom_last_name; delete d[2].fields.custom_student_id;
  const r = run(d); assert.deepEqual(codes(r).filter((c) => !c.startsWith('ref_')), ['bad_permanent_id', 'missing_permanent_id', 'missing_required_field']);
  assert.equal(r.students.length, 0);
  const x = validateNative({ students: [{ ...asRaw(dataset()[0]), objectKey: 'enrollment' }], applications: [], enrollments: [] }, VALIDATION); assert.deepEqual(x.issues.map((i) => i.code), ['wrong_object_type']);
  const y = validateNative({ students: [{ ...asRaw(dataset()[0]), completeness: 'summary' }], applications: [], enrollments: [] }, VALIDATION); assert.deepEqual(y.issues.map((i) => i.code), ['not_detail']);
  const z = validateNative({ students: [{ ...asRaw(dataset()[0]), id: 'xyz' }], applications: [], enrollments: [] }, VALIDATION); assert.deepEqual(z.issues.map((i) => i.code), ['bad_native_uuid']);
});
test('validate: duplicate native ids and duplicate permanent ids drop BOTH copies', () => {
  const d = dataset(); d.push({ ...d[0] });
  assert.ok(codes(run(d)).includes('duplicate_native_id'));
  const e = dataset(); e.push({ ...e[0], id: U(50), name: 'TEST - Emma again' });
  const r = run(e); assert.ok(codes(r).includes('duplicate_permanent_id')); assert.ok(!r.students.some((s) => s.permanentId === 'STU-SYN-001'));
});
test('validate: dangling Student ref, non-UUID ref, missing required ref, prior cycle, prior of another Student', () => {
  let d = dataset(); d[3].fields.custom_test_student_reference = U(99); assert.ok(codes(run(d)).includes('ref_target_missing'));
  d = dataset(); d[3].fields.custom_test_student_reference = 'not-a-uuid'; assert.ok(codes(run(d)).includes('ref_not_uuid'));
  d = dataset(); delete d[3].fields.custom_test_student_reference; assert.ok(codes(run(d)).includes('ref_missing_required'));
  d = dataset(); d[6].fields.custom_test_prior_enrollment_reference = U(22); assert.ok(codes(run(d)).includes('prior_cycle'));
  d = dataset(); d[7].fields.custom_test_prior_enrollment_reference = U(21); d[6].fields.custom_test_student_reference = U(3); d[6].fields.custom_student_id = 'STU-SYN-003';
  assert.ok(codes(run(d)).includes('prior_student_mismatch'));
});
test('validate: shared guardian contacts never associate records with a Student', () => {
  const d = dataset(); d[3].contacts = [U(901)]; delete d[3].fields.custom_test_student_reference;   // same contact as Emma
  const r = run(d); assert.ok(!r.applications.some((a) => a.id === U(11)));
});
test('config: sandbox schema is still rejected as production keys by validateSchemaMap', async () => {
  const { validateSchemaMap } = await import('../../school-data/native-schema.ts'); assert.ok(validateSchemaMap(SCHEMA).length > 0);
});
