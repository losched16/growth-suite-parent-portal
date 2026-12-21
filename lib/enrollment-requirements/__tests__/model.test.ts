import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ALLOWED_POLICIES, publishPacket, validatePacket, validateTemplate } from '../packet.ts';
import { resolveRequirements, matchRules } from '../resolve.ts';
import { applyEvent } from '../state.ts';
import { summarize, viewAssignments } from '../progress.ts';
import { REQUIREMENT_KINDS, type PacketConfig, type RequirementTemplate, type Actor, type EvidenceProof } from '../types.ts';

const NOW = '2026-09-01T12:00:00Z';
const t = (o: Partial<RequirementTemplate> & { key: string }): RequirementTemplate => ({ kind: 'manual_acknowledgment', title: 'T', required: true, completionPolicy: 'auto_on_valid_submission', applies: {}, dependsOn: [], ...o });
const draft = (items: RequirementTemplate[]): PacketConfig => ({ id: 'd', schoolId: 's1', academicYear: '2026-2027', version: 0, status: 'draft', items, publishedAt: null });
const G: Actor = { kind: 'guardian', id: 'g1' }, S: Actor = { kind: 'staff', id: 'st1' }, SYS: Actor = { kind: 'system', id: null };
const ev = (type: EvidenceProof['type'], source: EvidenceProof['source'] = 'system'): EvidenceProof => ({ type, ref: 'r1', verifiedAt: NOW, source });
const o = { at: NOW, assignmentId: 'a1' };

test('every requirement kind has an allowed-policy rule; payment/contract require verified evidence', () => {
  for (const k of REQUIREMENT_KINDS) assert.ok(ALLOWED_POLICIES[k].length > 0, k);
  assert.deepEqual(ALLOWED_POLICIES.payment, ['verified_external_evidence']);
  assert.deepEqual(ALLOWED_POLICIES.native_contract, ['verified_external_evidence']);
});

test('template validation: bad key, disallowed policy, missing form ref, bad date', () => {
  assert.ok(validateTemplate(t({ key: 'Bad Key' })).some((i) => i.code === 'bad_key'));
  assert.ok(validateTemplate(t({ key: 'pay', kind: 'payment', completionPolicy: 'auto_on_valid_submission' })).some((i) => i.code === 'policy_not_allowed_for_kind'));
  assert.ok(validateTemplate(t({ key: 'f', kind: 'native_form' })).some((i) => i.code === 'missing_ref'));
  assert.ok(validateTemplate(t({ key: 'a', dueDate: '2026-13-45' })).some((i) => i.code === 'bad_due_date'));
  assert.deepEqual(validateTemplate(t({ key: 'ok' })), []);
});

test('packet validation: duplicates, unknown dependency, cycles, year, version', () => {
  const codes = (items: RequirementTemplate[], year = '2026-2027', version = 1) => validatePacket({ items, academicYear: year, version }).map((i) => i.code);
  assert.ok(codes([t({ key: 'a' }), t({ key: 'a' })]).includes('duplicate_key'));
  assert.ok(codes([t({ key: 'a', dependsOn: ['zz'] })]).includes('unknown_dependency'));
  assert.ok(codes([t({ key: 'a', dependsOn: ['b'] }), t({ key: 'b', dependsOn: ['a'] })]).includes('dependency_cycle'));
  assert.ok(codes([t({ key: 'a' })], '2026').includes('bad_academic_year'));
  assert.ok(codes([t({ key: 'a' })], '2026-2027', 0).includes('bad_version'));
  assert.deepEqual(codes([t({ key: 'a' }), t({ key: 'b', dependsOn: ['a'] })]), []);
});

test('publishing: next version, frozen, earlier versions and draft untouched, invalid refused', () => {
  const d = draft([t({ key: 'a' })]);
  const v1 = publishPacket(d, [], NOW);
  assert.equal(v1.version, 1); assert.equal(v1.status, 'published'); assert.equal(d.status, 'draft');
  const v2 = publishPacket(draft([t({ key: 'a' }), t({ key: 'b' })]), [v1], NOW);
  assert.equal(v2.version, 2); assert.equal(v1.items.length, 1);
  assert.throws(() => { (v1.items[0] as RequirementTemplate).title = 'changed'; }, TypeError);   // frozen (strict mode in ESM)
  assert.throws(() => publishPacket(draft([t({ key: 'x', dependsOn: ['nope'] })]), [], NOW), /packet invalid/);
  assert.throws(() => publishPacket(v1, [], NOW), /only a draft/);
  // another school's / year's versions do not influence numbering
  assert.equal(publishPacket({ ...d, schoolId: 's2' }, [v1], NOW).version, 1);
});

const facts = { schoolId: 's1', studentObjectId: 'stu1', enrollmentObjectId: 'enr1', academicYear: '2026-2027', program: 'Primary', grade: 'K', enrollmentType: 'new' as const };
const pk = (items: RequirementTemplate[]) => publishPacket(draft(items), [], NOW);

test('resolve: program/grade/type targeting ANDs dimensions, ORs values, case-insensitive', () => {
  const p = pk([t({ key: 'all' }), t({ key: 'newonly', applies: { enrollmentTypes: ['new'] } }), t({ key: 'ret', applies: { enrollmentTypes: ['returning'] } }), t({ key: 'g35', applies: { grades: ['3', '4'] } }), t({ key: 'prim', applies: { programs: ['primary'], grades: ['K', '1'] } })]);
  const r = resolveRequirements(p, facts, []);
  assert.deepEqual(r.items.map((i) => i.template.key).sort(), ['all', 'newonly', 'prim']);
  assert.deepEqual(r.unresolved, []);
});

test('resolve: rule on a dimension the enrollment lacks is reported, never guessed', () => {
  const p = pk([t({ key: 'a', applies: { enrollmentTypes: ['new'] } })]);
  const r = resolveRequirements(p, { ...facts, enrollmentType: null }, []);
  assert.equal(r.items.length, 0); assert.deepEqual(r.unresolved, [{ code: 'context_missing', requirementKey: 'a', detail: 'enrollmentTypes' }]);
  assert.deepEqual(matchRules({}, { program: null, grade: null, enrollmentType: null }), { match: true });
});

test('resolve: student exceptions (exclude, include wins over missing context, conflict, scope, unknown key)', () => {
  const p = pk([t({ key: 'a' }), t({ key: 'ret', applies: { enrollmentTypes: ['returning'] } }), t({ key: 'b' })]);
  const ex = (requirementKey: string, effect: 'exclude' | 'include', extra: object = {}) => ({ schoolId: 's1', studentObjectId: 'stu1', enrollmentObjectId: null, requirementKey, effect, reason: 'r', createdBy: 'st1', createdAt: NOW, ...extra });
  const r = resolveRequirements(p, facts, [ex('a', 'exclude'), ex('ret', 'include'), ex('ghost', 'exclude')]);
  assert.deepEqual(r.items.map((i) => [i.template.key, i.origin]), [['ret', 'exception_include'], ['b', 'packet']]);
  assert.deepEqual(r.excluded, [{ key: 'a', reason: 'student_exception' }]);
  assert.ok(r.unresolved.some((u) => u.code === 'exception_unknown_requirement'));
  const c = resolveRequirements(p, facts, [ex('a', 'exclude'), ex('a', 'include')]);
  assert.ok(c.unresolved.some((u) => u.code === 'exception_conflict') && !c.items.some((i) => i.template.key === 'a'));
  // other student / other enrollment / other school never apply
  const none = resolveRequirements(p, facts, [ex('a', 'exclude', { studentObjectId: 'other' }), ex('a', 'exclude', { enrollmentObjectId: 'enrX' }), ex('a', 'exclude', { schoolId: 's2' })]);
  assert.ok(none.items.some((i) => i.template.key === 'a'));
});

test('resolve: packet for another school or year yields nothing', () => {
  const p = pk([t({ key: 'a' })]);
  assert.equal(resolveRequirements(p, { ...facts, schoolId: 's2' }, []).unresolved[0].code, 'packet_school_mismatch');
  assert.equal(resolveRequirements(p, { ...facts, academicYear: '2025-2026' }, []).unresolved[0].code, 'packet_year_mismatch');
});

const form = (policy: RequirementTemplate['completionPolicy']) => ({ state: 'not_started' as const, template: { kind: 'native_form' as const, completionPolicy: policy } });

test('state: policy (1) auto completes only after a SERVER-validated submission', () => {
  const r = applyEvent(form('auto_on_valid_submission'), 'submit', G, { ...o, validSubmission: true });
  assert.ok(r.ok && r.to === 'completed' && r.history.actorKind === 'guardian');
  assert.deepEqual(applyEvent(form('auto_on_valid_submission'), 'submit', G, o), { ok: false, error: 'invalid_submission' });
  assert.deepEqual(applyEvent(form('auto_on_valid_submission'), 'submit', G, { ...o, validSubmission: false }), { ok: false, error: 'invalid_submission' });
});

test('state: policy (2) submission then required staff review; staff approve; corrections need reason', () => {
  const sub = applyEvent(form('staff_review'), 'submit', G, { ...o, validSubmission: true });
  assert.ok(sub.ok && sub.to === 'submitted');
  assert.deepEqual(applyEvent({ ...form('staff_review'), state: 'submitted' }, 'approve', S, o).ok, true);
  assert.deepEqual(applyEvent({ ...form('staff_review'), state: 'submitted' }, 'begin_review', S, o), { ok: true, to: 'under_review', history: { assignmentId: 'a1', at: NOW, event: 'begin_review', from: 'submitted', to: 'under_review', actorKind: 'staff', actorId: 'st1', reason: null } });
  assert.deepEqual(applyEvent({ ...form('staff_review'), state: 'under_review' }, 'request_corrections', S, o), { ok: false, error: 'reason_required' });
  const c = applyEvent({ ...form('staff_review'), state: 'under_review' }, 'request_corrections', S, { ...o, reason: 'blurry' });
  assert.ok(c.ok && c.to === 'corrections_required' && c.history.reason === 'blurry');
  assert.ok(applyEvent({ ...form('staff_review'), state: 'corrections_required' }, 'submit', G, { ...o, validSubmission: true }).ok);   // resubmission
});

test('state: policy (3) verified external evidence — system actor + matching proof only', () => {
  const pay = { state: 'not_started' as const, template: { kind: 'payment' as const, completionPolicy: 'verified_external_evidence' as const } };
  assert.ok(applyEvent(pay, 'verify_evidence', SYS, { ...o, evidence: ev('payment_provider') }).ok);
  assert.deepEqual(applyEvent(pay, 'verify_evidence', G, { ...o, evidence: ev('payment_provider') }), { ok: false, error: 'actor_not_permitted' });
  assert.deepEqual(applyEvent(pay, 'verify_evidence', S, { ...o, evidence: ev('payment_provider') }), { ok: false, error: 'actor_not_permitted' });
  assert.deepEqual(applyEvent(pay, 'verify_evidence', SYS, o), { ok: false, error: 'evidence_required' });
  assert.deepEqual(applyEvent(pay, 'verify_evidence', SYS, { ...o, evidence: ev('payment_provider', 'staff') }), { ok: false, error: 'evidence_not_system_verified' });
  assert.deepEqual(applyEvent(pay, 'verify_evidence', SYS, { ...o, evidence: ev('contract_provider') }), { ok: false, error: 'evidence_type_mismatch' });
  // a guardian "submit" of a payment/contract can never complete it (browser flag has no effect)
  const sub = applyEvent(pay, 'submit', G, { ...o, validSubmission: true });
  assert.ok(sub.ok && sub.to === 'submitted');
  assert.deepEqual(applyEvent(pay, 'approve', S, o), { ok: false, error: 'policy_mismatch' });
  assert.deepEqual(applyEvent(pay, 'staff_complete', S, o), { ok: false, error: 'policy_mismatch' });
});

test('state: policy (4) staff manual completion; guardians cannot submit it', () => {
  const sv = { state: 'not_started' as const, template: { kind: 'staff_verification' as const, completionPolicy: 'staff_manual' as const } };
  assert.ok(applyEvent(sv, 'staff_complete', S, o).ok);
  assert.deepEqual(applyEvent(sv, 'staff_complete', { kind: 'staff', id: null }, o), { ok: false, error: 'staff_id_required' });
  assert.deepEqual(applyEvent(sv, 'submit', G, { ...o, validSubmission: true }), { ok: false, error: 'policy_mismatch' });
  assert.deepEqual(applyEvent(sv, 'staff_complete', G, o), { ok: false, error: 'actor_not_permitted' });
});

test('state: a parent can never complete, waive, approve, review, expire or reopen — across every policy and state', () => {
  const states = ['not_started', 'in_progress', 'submitted', 'under_review', 'corrections_required', 'completed', 'waived', 'expired'] as const;
  const policies = ['auto_on_valid_submission', 'staff_review', 'verified_external_evidence', 'staff_manual'] as const;
  for (const state of states) for (const completionPolicy of policies) for (const event of ['begin_review', 'request_corrections', 'approve', 'verify_evidence', 'staff_complete', 'waive', 'expire', 'reopen'] as const) {
    const r = applyEvent({ state, template: { kind: 'native_form', completionPolicy } }, event, G, { ...o, reason: 'because', evidence: ev('payment_provider'), validSubmission: true });
    assert.equal(r.ok, false, `${state}/${completionPolicy}/${event}`);
  }
});

test('state: waive/reopen are staff-only, need a reason and identified staff; terminal states are guarded', () => {
  const cur = { state: 'in_progress' as const, template: { kind: 'native_form' as const, completionPolicy: 'staff_review' as const } };
  assert.deepEqual(applyEvent(cur, 'waive', S, o), { ok: false, error: 'reason_required' });
  assert.deepEqual(applyEvent(cur, 'waive', { kind: 'staff', id: null }, { ...o, reason: 'x' }), { ok: false, error: 'staff_id_required' });
  assert.deepEqual(applyEvent(cur, 'waive', SYS, { ...o, reason: 'x' }), { ok: false, error: 'actor_not_permitted' });
  const w = applyEvent(cur, 'waive', S, { ...o, reason: 'hardship' });
  assert.ok(w.ok && w.to === 'waived' && w.history.reason === 'hardship' && w.history.actorId === 'st1');
  assert.deepEqual(applyEvent({ ...cur, state: 'completed' }, 'submit', G, { ...o, validSubmission: true }), { ok: false, error: 'illegal_from_state' });
  assert.deepEqual(applyEvent({ ...cur, state: 'waived' }, 'approve', S, o).ok, false);
  assert.ok(applyEvent({ ...cur, state: 'completed' }, 'reopen', S, { ...o, reason: 'new info' }).ok);
  assert.deepEqual(applyEvent({ ...cur, state: 'in_progress' }, 'reopen', S, { ...o, reason: 'x' }), { ok: false, error: 'illegal_from_state' });
  assert.ok(applyEvent({ ...cur, state: 'not_started' }, 'expire', SYS, o).ok);
  assert.deepEqual(applyEvent(cur, 'nonsense' as never, S, o), { ok: false, error: 'unknown_event' });
});

test('progress: required vs optional, waived counts as satisfied, overdue, blockedBy only for assigned deps', () => {
  const a = (key: string, state: string, extra: object = {}, tpl: Partial<RequirementTemplate> = {}) => ({ id: key, schoolId: 's1', studentObjectId: 'x', studentPermanentId: 'p', enrollmentObjectId: 'e', enrollmentPermanentId: 'pe', packetId: 'p', packetVersion: 1, requirementKey: key, template: t({ key, ...tpl }), state, dueDate: null, origin: 'packet', assignedAt: NOW, completedAt: null, completedByKind: null, waiverReason: null, evidence: [], ...extra }) as never;
  const list = [a('done', 'completed'), a('waived', 'waived'), a('rev', 'submitted'), a('fix', 'corrections_required', { dueDate: '2026-01-01' }), a('opt', 'not_started', {}, { required: false }), a('dep', 'not_started', {}, { dependsOn: ['rev', 'excluded_key'] })];
  const views = viewAssignments(list, new Date('2026-09-01T00:00:00Z'));
  const p = summarize(views);
  assert.equal(p.requiredTotal, 5); assert.equal(p.requiredSatisfied, 2); assert.equal(p.percent, 40);
  assert.equal(p.inReview, 1); assert.equal(p.correctionsRequired, 1); assert.equal(p.overdue, 1); assert.equal(p.optionalOutstanding, 1); assert.equal(p.allRequiredSatisfied, false);
  assert.deepEqual(views.find((v) => v.assignment.requirementKey === 'dep')!.blockedBy, ['rev']);
  assert.equal(summarize([]).percent, 100); assert.equal(summarize([]).allRequiredSatisfied, false);
});
