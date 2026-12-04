// Field-level allowlist, per-type validation, omitted-vs-cleared, stale-overwrite protection.
// MOCKED tests (fake Votel). Only `textarea` has been verified against the live API; every other type here is
// validated against the documented field_specs shape and stays disabled by default (see LIVE_VERIFIED_WRITE_TYPES).
import test from 'node:test';
import assert from 'node:assert/strict';
import { validateForSpec, validatePatch, writePolicyFromEnv, parseLeadView, LIVE_VERIFIED_WRITE_TYPES, type FieldSpecs } from '../contact-fields.ts';
import { VotelClient, VotelWriteBlockedError } from '../client.ts';
import { computeWritableFields, submitVotelForm } from '../submit.ts';
import { authorizeVotelRequest } from '../authz.ts';
import { syncSubmission, reconcileDue, BACKOFF_MS } from '../sync.ts';
import { ID, world, FakeVotel } from './fixtures.ts';

const ALL = { writableTypes: new Set(['text', 'textarea', 'dropdown', 'checkbox', 'multiselect', 'date', 'phone', 'number']) };
const SPECS: FieldSpecs = {
  custom_a_text: { type: 'text' }, custom_a_area: { type: 'textarea' }, custom_a_num: { type: 'number' },
  custom_a_drop: { type: 'dropdown', options: ['Monthly', { value: 'Annual', label: 'Annual' }] },
  custom_a_check: { type: 'checkbox' }, custom_a_multi: { type: 'multiselect', options: ['x', 'y', 'z'] },
  custom_a_date: { type: 'date', allow_future_dates: false }, custom_a_future: { type: 'date', allow_future_dates: true },
  custom_a_phone: { type: 'phone' }, custom_a_req: { type: 'text', required: true }, custom_a_ro: { type: 'text', readonly: true },
  custom_a_url: { type: 'url' },
};
const v = (k: string, val: string, p = ALL) => validateForSpec(k, SPECS[k], val, p, new Date('2026-12-03T00:00:00Z'));

test('only live-verified types (textarea, text, phone, date, dropdown, number) are enabled by default', () => {
  assert.deepEqual([...LIVE_VERIFIED_WRITE_TYPES], ['textarea', 'text', 'phone', 'date', 'dropdown', 'number']);
  const p = writePolicyFromEnv({});
  assert.equal(validateForSpec('custom_a_area', SPECS.custom_a_area, 'hi', p).ok, true);
  assert.equal(validateForSpec('custom_a_text', SPECS.custom_a_text, 'hi', p).ok, true);
  const dateKey = 'custom_a_multi';
  assert.deepEqual(validateForSpec(dateKey, SPECS[dateKey], 'x', p), { ok: false, code: 'type_not_enabled:multiselect' });
  const p2 = writePolicyFromEnv({ VOTEL_WRITE_TYPES: 'multiselect, bogus' });
  assert.equal(validateForSpec(dateKey, SPECS[dateKey], 'x', p2).ok, true);
  assert.equal(p2.writableTypes.has('bogus'), false);
});

test('type validation: text/long text/number/phone/date/dropdown/checkbox/multiselect', () => {
  assert.equal(v('custom_a_text', 'x'.repeat(501)).ok, false);
  assert.equal(v('custom_a_area', 'x'.repeat(4001)).ok, false);
  assert.equal(v('custom_a_num', '12.5').ok, true); assert.equal(v('custom_a_num', '12a').ok, false);
  assert.equal(v('custom_a_phone', '(555) 010-0199').ok, true); assert.equal(v('custom_a_phone', 'call me').ok, false);
  assert.equal(v('custom_a_date', '2019-02-30').ok, false, 'calendar-invalid date');
  assert.equal(v('custom_a_date', '2019-02-28').ok, true);
  assert.deepEqual(v('custom_a_date', '2027-01-01'), { ok: false, code: 'future_date_not_allowed' });
  assert.equal(v('custom_a_future', '2027-01-01').ok, true);
  assert.equal(v('custom_a_drop', 'Annual').ok, true); assert.equal(v('custom_a_drop', 'Weekly').ok, false);
  assert.deepEqual(v('custom_a_check', 'on'), { ok: true, value: 'true' });
  assert.equal(v('custom_a_check', 'maybe').ok, false);
  assert.deepEqual(v('custom_a_multi', 'x, z,x'), { ok: true, value: 'x,z' });
  assert.equal(v('custom_a_multi', 'x,q').ok, false);
});

test('never writable: identity keys, unknown keys, readonly, unsupported types, required-cannot-clear', () => {
  for (const k of ['email', 'first_name', 'last_name', 'phone', 'id', 'tags']) assert.equal(validateForSpec(k, { type: 'text' }, 'x', ALL).ok, false, k);
  assert.deepEqual(v('custom_a_ro', 'x'), { ok: false, code: 'field_readonly' });
  assert.deepEqual(validateForSpec('custom_nope', undefined, 'x', ALL), { ok: false, code: 'field_not_in_votel_specs' });
  assert.deepEqual(v('custom_a_url', 'https://x.invalid'), { ok: false, code: 'type_unsupported:url' });
  assert.deepEqual(v('custom_a_req', ''), { ok: false, code: 'required_cannot_clear' });
  assert.deepEqual(v('custom_a_text', ''), { ok: true, value: '' }, 'optional blank = clear');
});

test('validatePatch reports every bad key', () => {
  const e = validatePatch(SPECS, { custom_a_drop: 'Weekly', custom_a_text: 'ok', custom_a_ro: 'x' }, ALL);
  assert.deepEqual(Object.keys(e).sort(), ['custom_a_drop', 'custom_a_ro']);
});

test('parseLeadView reads flat + nested custom fields and field_specs', () => {
  const r = parseLeadView({ data: { custom_x: 'flat', custom_fields: { custom_y: ['a', 'b'], custom_z: null, custom_b: true }, updated_at: 't' }, field_specs: { custom_x: { type: 'text' } } });
  assert.deepEqual(r.customFields, { custom_x: 'flat', custom_y: 'a,b', custom_z: null, custom_b: 'true' });
  assert.equal(r.specs.custom_x.type, 'text'); assert.equal(r.updatedAt, 't');
});

// ---- wire boundary -------------------------------------------------------------------------------
test('client refuses invalid typed values even if the domain layer were bypassed', async () => {
  const calls: unknown[] = [];
  const c = new VotelClient({ apiKey: 'k', writesEnabled: true, fetchImpl: (async (_u: unknown, init: unknown) => { calls.push(init); return new Response('{"success":true,"updated_fields":[],"validation_errors":[]}'); }) as typeof fetch });
  const cid = ID.contactA;
  await assert.rejects(c.writeLeadCustomFields(cid, { custom_a_drop: 'Weekly' }, { specs: SPECS, policy: ALL }), VotelWriteBlockedError);
  await assert.rejects(c.writeLeadCustomFields(cid, { custom_a_ro: 'x' }, { specs: SPECS, policy: ALL }), /field_readonly/);
  await assert.rejects(c.writeLeadCustomFields(cid, { custom_a_text: 'x' }, { specs: SPECS, policy: { writableTypes: new Set(['textarea']) } }), /type_not_enabled/);
  assert.equal(calls.length, 0, 'nothing reached the network');
  await c.writeLeadCustomFields(cid, { custom_a_drop: 'Annual', custom_a_text: '' }, { specs: SPECS, policy: ALL });
  assert.equal(calls.length, 1);
  assert.deepEqual(JSON.parse((calls[0] as { body: string }).body), { updates: { custom_a_drop: 'Annual', custom_a_text: '' } });
});

// ---- omitted vs cleared -------------------------------------------------------------------------
async function ctxFor(w: ReturnType<typeof world>) { return authorizeVotelRequest(w.claimsA, { assignmentId: ID.assignFamily }, w.mapping); }

test('omitted vs cleared vs unchanged (computeWritableFields)', async () => {
  const w = world(); const ctx = await ctxFor(w);
  const base = { n_s1a: 'Peanuts', n_s2a: 'None', n_ecn: '', n_ecp: '555-0199' };
  // untouched: not posted at all
  assert.deepEqual(computeWritableFields(ctx, {}, base), {});
  // unchanged re-posts are never re-asserted
  assert.deepEqual(computeWritableFields(ctx, { n_s1a: 'Peanuts', n_s2a: 'None' }, base), {});
  // changed
  assert.deepEqual(computeWritableFields(ctx, { n_s1a: 'Shellfish' }, base), { custom_student_1_allergies: 'Shellfish' });
  // intentional clear: a value was shown, parent blanked it
  assert.deepEqual(computeWritableFields(ctx, { n_s1a: '' }, base), { custom_student_1_allergies: '' });
  // blank where nothing was shown is NOT a clear
  assert.deepEqual(computeWritableFields(ctx, { n_ecn: '' }, base), {});
  // legacy (no base): blank never clears, non-blank always writes
  assert.deepEqual(computeWritableFields(ctx, { n_s1a: '', n_s2a: 'x' }), { custom_student_2_allergies: 'x' });
  // locked identity + unapproved + sibling-slot never write
  assert.deepEqual(computeWritableFields(ctx, { n_first: 'Mallory', n_email: 'm@x.invalid' }, { n_first: 'Pat' }), {});
});

test('a required node can never be cleared', async () => {
  const w = world(); const ctx = await ctxFor(w);
  const nodes = ctx.blocks.map((b) => ('key' in b && b.key === 'n_s1a' ? { ...b, required: true } : b));
  assert.deepEqual(computeWritableFields({ ...ctx, blocks: nodes }, { n_s1a: '' }, { n_s1a: 'Peanuts' }), {});
});

test('end to end: clear is written as "" and verified by read-back; omitted sibling is untouched', async () => {
  const w = world();
  const r = await submitVotelForm({ claims: w.claimsA, assignmentId: ID.assignFamily, idempotencyKey: 'idem-clear-00000000', answers: { n_s1a: '' }, base: { n_s1a: 'Peanuts' } }, w.deps);
  assert.equal(r.syncStatus, 'synced');
  const f = w.votel.leads.get(ID.contactA)!.custom_fields;
  assert.equal(f.custom_student_1_allergies, '');
  assert.equal(f.custom_student_2_allergies, 'None');
  assert.deepEqual(w.votel.writes[0].fields, { custom_student_1_allergies: '' });
});

// ---- stale overwrite protection ------------------------------------------------------------------
test('a newer admin change is NOT silently overwritten by an older parent submission (conflict, no write)', async () => {
  const w = world();
  // parent loads the form (sees Peanuts) ...
  // ... an admin edits the contact in Votel ...
  w.votel.leads.get(ID.contactA)!.custom_fields.custom_student_1_allergies = 'Latex (office update)';
  // ... parent submits a change based on the stale view
  const r = await submitVotelForm({ claims: w.claimsA, assignmentId: ID.assignFamily, idempotencyKey: 'idem-stale-0000000', answers: { n_s1a: 'Shellfish' }, base: { n_s1a: 'Peanuts' } }, w.deps);
  assert.equal(r.syncStatus, 'conflict');
  assert.match(r.syncError ?? '', /^conflict_changed_since_submit:custom_student_1_allergies$/);
  assert.equal(w.votel.leads.get(ID.contactA)!.custom_fields.custom_student_1_allergies, 'Latex (office update)');
  assert.equal(w.votel.writes.length, 0);
  // the reconciler never resolves a conflict automatically
  let t = Date.now() + BACKOFF_MS[4] * 2; w.deps.now = () => new Date(t);
  assert.equal((await reconcileDue(w.deps)).length, 0);
  assert.equal(w.votel.writes.length, 0);
});

test('a stale form that did not touch the changed field does not conflict', async () => {
  const w = world();
  w.votel.leads.get(ID.contactA)!.custom_fields.custom_student_2_allergies = 'Office edit';
  const r = await submitVotelForm({ claims: w.claimsA, assignmentId: ID.assignFamily, idempotencyKey: 'idem-stale-ok-0000', answers: { n_s1a: 'Shellfish', n_s2a: 'None' }, base: { n_s1a: 'Peanuts', n_s2a: 'None' } }, w.deps);
  assert.equal(r.syncStatus, 'synced');
  assert.equal(w.votel.leads.get(ID.contactA)!.custom_fields.custom_student_2_allergies, 'Office edit', 'unchanged answer never re-asserted over the office edit');
});

// ---- spec-validated sync -------------------------------------------------------------------------
class SpecVotel extends FakeVotel {
  specs: FieldSpecs = {};
  async getLeadView(id: string) { const l = await this.getLead(id); return { customFields: l.custom_fields, specs: this.specs }; }
}
function specWorld(specs: FieldSpecs) {
  const w = world(); const sv = new SpecVotel(); sv.specs = specs;
  for (const [k, l] of w.votel.leads) sv.leads.set(k, l);
  w.deps.votel = sv; return { ...w, votel: sv };
}

test('sync validates against Votel field_specs: wrong option / readonly / disabled type -> failed_permanent, no write', async () => {
  const w = specWorld({ custom_student_1_allergies: { type: 'dropdown', options: ['None', 'Peanuts'] } });
  w.deps.policy = ALL;
  const r = await submitVotelForm({ claims: w.claimsA, assignmentId: ID.assignFamily, idempotencyKey: 'idem-spec-bad-0000', answers: { n_s1a: 'Shellfish' } }, w.deps);
  assert.equal(r.syncStatus, 'failed_permanent');
  assert.equal(r.syncError, 'field_validation:custom_student_1_allergies=not_an_allowed_option');
  assert.equal(w.votel.writes.length, 0);

  const w2 = specWorld({ custom_student_1_allergies: { type: 'textarea', readonly: true } });
  const r2 = await submitVotelForm({ claims: w2.claimsA, assignmentId: ID.assignFamily, idempotencyKey: 'idem-spec-ro-00000', answers: { n_s1a: 'x' } }, w2.deps);
  assert.match(r2.syncError ?? '', /field_readonly/);

  const w3 = specWorld({ custom_emergency_contact_name: { type: 'multiselect', options: ['a'] } });   // default policy: multiselect not enabled (array wire format unsupported)
  const r3 = await submitVotelForm({ claims: w3.claimsA, assignmentId: ID.assignFamily, idempotencyKey: 'idem-spec-off-0000', answers: { n_ecn: 'Kim' } }, w3.deps);
  assert.match(r3.syncError ?? '', /type_not_enabled:multiselect/);
  assert.equal(w3.votel.writes.length, 0);
});

test('sync with valid spec writes and verifies (textarea = live-verified type)', async () => {
  const w = specWorld({ custom_student_1_allergies: { type: 'textarea', label: 'Student 1 Allergies', required: false, readonly: false } });
  const r = await submitVotelForm({ claims: w.claimsA, assignmentId: ID.assignFamily, idempotencyKey: 'idem-spec-ok-00000', answers: { n_s1a: 'Shellfish' } }, w.deps);
  assert.equal(r.syncStatus, 'synced');
  assert.equal(w.votel.leads.get(ID.contactA)!.custom_fields.custom_student_1_allergies, 'Shellfish');
});
