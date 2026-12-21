// S4 Task 4: staff review queue — filters, views, identity, isolation.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSyntheticRequirements } from '../../school-data/fixtures/seed-requirements.ts';
import { seedCedar } from '../../school-data/fixtures/seed-s4.ts';
import * as F from '../../school-data/fixtures/synthetic-schools.ts';
import { queryStaffQueue, QUEUE_VIEWS } from '../queue.ts';

const NOW = new Date('2026-09-01T12:00:00Z');
const SC = { schoolId: F.SCHOOL_CEDAR, staffId: 'staff-synthetic-3' };
async function world() { const repo = await buildSyntheticRequirements(NOW); const { deps } = await seedCedar(repo, NOW); return deps; }

test('every row carries explicit school, student, enrollment and requirement identity (both ids)', async () => {
  const d = await world(); const q = (await queryStaffQueue(d, SC, { view: 'all' }))!;
  assert.ok(q.rows.length > 0);
  for (const r of q.rows) {
    assert.equal(r.school.id, F.SCHOOL_CEDAR); assert.ok(r.school.name);
    assert.ok(r.student.objectId && r.student.permanentId && r.student.name);
    assert.ok(r.enrollment.objectId && r.enrollment.permanentId && r.enrollment.academicYear);
    assert.ok(r.requirement.assignmentId && r.requirement.key && r.requirement.kind);
  }
});
test('views: awaiting review / corrections / completed / outstanding / waived each contain only the right states', async () => {
  const d = await world();
  for (const v of QUEUE_VIEWS) {
    const q = (await queryStaffQueue(d, SC, { view: v }))!;
    for (const r of q.rows) {
      const s = r.requirement.state;
      if (v === 'awaiting_review') assert.ok(['submitted', 'under_review'].includes(s));
      if (v === 'corrections_required') assert.equal(s, 'corrections_required');
      if (v === 'completed') assert.equal(s, 'completed');
      if (v === 'waived') assert.equal(s, 'waived');
      if (v === 'outstanding') { assert.equal(r.requirement.required, true); assert.ok(!['completed', 'waived'].includes(s)); }
    }
    assert.equal(q.counts[v], q.rows.length, `count for ${v} matches rows`);
  }
  const all = (await queryStaffQueue(d, SC, { view: 'all' }))!;
  assert.ok(all.counts.awaiting_review > 0 && all.counts.completed > 0 && all.counts.waived > 0 && all.counts.outstanding > 0);
});
test('filters: year, type, grade, program, student name, kind, requirement, state, submission date', async () => {
  const d = await world();
  const q = async (f: Record<string, string>) => (await queryStaffQueue(d, SC, { view: 'all', ...f }))!;
  assert.ok((await q({ grade: '7' })).rows.every((r) => r.enrollment.grade === '7' && r.student.name.includes('Ines') || r.student.name.length > 0));
  const g7 = await q({ grade: '7' }); assert.ok(g7.rows.length > 0 && g7.rows.every((r) => r.enrollment.grade === '7'));
  const ret = await q({ enrollmentType: 'returning' }); assert.ok(ret.rows.length > 0 && ret.rows.every((r) => r.enrollment.type === 'returning'));
  assert.ok((await q({ program: 'Middle School' })).rows.every((r) => r.enrollment.program === 'Middle School'));
  assert.ok((await q({ academicYear: '2025-2026' })).rows.every((r) => r.enrollment.academicYear === '2025-2026'));
  const nm = await q({ student: 'linh' }); assert.ok(nm.rows.length > 0 && nm.rows.every((r) => /linh/i.test(r.student.name)));
  assert.ok((await q({ kind: 'document_upload' })).rows.every((r) => r.requirement.kind === 'document_upload'));
  assert.ok((await q({ requirement: 'immunization_record' })).rows.every((r) => r.requirement.key === 'immunization_record'));
  assert.ok((await q({ state: 'corrections_required' })).rows.every((r) => r.requirement.state === 'corrections_required'));
  const none = await q({ submittedFrom: '2099-01-01' }); assert.equal(none.rows.length, 0);
  const some = await q({ submittedFrom: '2000-01-01', submittedTo: '2099-01-01' }); assert.ok(some.rows.length > 0 && some.rows.every((r) => r.lastSubmittedAt));
});
test('unknown / malicious filter values are ignored, never interpreted; reviewer filter is explicitly unsupported', async () => {
  const d = await world();
  const q = (await queryStaffQueue(d, SC, { view: "all'; drop table x;--", kind: 'bogus', state: 'bogus', enrollmentType: 'x', submittedFrom: 'not-a-date' } as never))!;
  assert.equal(q.applied.view, 'awaiting_review'); assert.equal(q.applied.kind, undefined); assert.equal(q.applied.state, undefined); assert.equal(q.reviewerFilter, 'not_supported');
});
test('SCHOOL ISOLATION: other-school staff, guardians and unknown ids get null; Cedar rows never include other schools and vice versa', async () => {
  const d = await world();
  for (const who of [{ schoolId: F.SCHOOL_MAPLE, staffId: 'staff-synthetic-3' }, { schoolId: F.SCHOOL_CEDAR, staffId: 'staff-synthetic-1' }, { schoolId: F.SCHOOL_CEDAR, staffId: F.PAULA.parentId }, { schoolId: F.SCHOOL_CEDAR, staffId: 'nobody' }])
    assert.equal(await queryStaffQueue(d, who, { view: 'all' }), null, `${who.schoolId}/${who.staffId}`);
  const cedar = (await queryStaffQueue(d, SC, { view: 'all' }))!;
  assert.ok(cedar.rows.every((r) => r.school.id === F.SCHOOL_CEDAR));
  const maple = (await queryStaffQueue(d, { schoolId: F.SCHOOL_MAPLE, staffId: 'staff-synthetic-1' }, { view: 'all' }))!;
  assert.ok(maple.rows.length > 0 && maple.rows.every((r) => r.school.id === F.SCHOOL_MAPLE));
  const ids = new Set(cedar.rows.map((r) => r.requirement.assignmentId)); assert.ok(maple.rows.every((r) => !ids.has(r.requirement.assignmentId)));
});
test('the queue is read-only: querying changes nothing', async () => {
  const d = await world(); const before = JSON.stringify(await d.repo.listSchoolAssignments(F.SCHOOL_CEDAR));
  await queryStaffQueue(d, SC, { view: 'all' }); await queryStaffQueue(d, SC, { view: 'outstanding', student: 'x' });
  assert.equal(JSON.stringify(await d.repo.listSchoolAssignments(F.SCHOOL_CEDAR)), before);
});
test('quarantined uploads surface as a document flag, not as awaiting review', async () => {
  const d = await world(); const q = (await queryStaffQueue(d, SC, { view: 'all', student: 'wren' }))!;
  const quarantined = q.rows.filter((r) => r.latestDocument?.scan === 'infected'); assert.ok(quarantined.length >= 1);
  assert.ok(quarantined.every((r) => r.latestDocument!.review === 'security_rejected' && !['submitted', 'under_review', 'completed'].includes(r.requirement.state)));
});
