import { cookies } from 'next/headers';
import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';
import { actionDeps, demoStaff } from '@/lib/enrollment-demo/context';
import { DEMO_STAFF_COOKIE } from '@/lib/enrollment-demo/session';
import { staffAct, staffReviewData, type StaffAction } from '@/lib/enrollment-requirements/actions';
import { STUDENTS, ENROLLMENTS } from '@/lib/school-data/fixtures/synthetic-schools';
import { Badge } from '../../ui';

export const dynamic = 'force-dynamic';
export default async function StaffReview({ params, searchParams }: { params: Promise<{ assignmentId: string }>; searchParams: Promise<{ err?: string; done?: string }> }) {
  const { assignmentId } = await params; const sp = await searchParams;
  const st = demoStaff((await cookies()).get(DEMO_STAFF_COOKIE)?.value);
  if (!st) redirect('/enrollment-demo');
  const d = await actionDeps();
  const data = await staffReviewData(d, { schoolId: st.schoolId, staffId: st.staffId }, assignmentId);
  if (!data) notFound();                                                              // other school / unknown id: identical 404
  const { assignment: a, submissions, history, notes, form } = data;
  const stu = STUDENTS.find((x) => x.objectId === a.studentObjectId), enr = ENROLLMENTS.find((x) => x.objectId === a.enrollmentObjectId);
  const labelOf = (k: string) => (form?.blocks.find((b) => 'key' in b && b.key === k) as { label?: string } | undefined)?.label ?? k;

  async function act(fd: FormData) {
    'use server';
    const s2 = demoStaff((await cookies()).get(DEMO_STAFF_COOKIE)?.value); if (!s2) redirect('/enrollment-demo');
    const action = String(fd.get('action')) as StaffAction;
    const reason = String(fd.get('reason') ?? '').trim() || undefined, internal = String(fd.get('internalNote') ?? '').trim() || undefined;
    if (action === 'request_corrections' && !reason) redirect(`/enrollment-demo/staff/${assignmentId}?err=${encodeURIComponent('Please explain what the parent needs to fix — they will see this.')}`);
    const r = await staffAct(await actionDeps(), { schoolId: s2.schoolId, staffId: s2.staffId }, assignmentId, action, reason, internal);
    redirect(`/enrollment-demo/staff/${assignmentId}?${r.ok ? `done=${action}` : `err=${encodeURIComponent(`Could not ${action}: ${r.error}`)}`}`);
  }
  const can = (...s: string[]) => s.includes(a.state);
  const last = submissions.at(-1);
  return (
    <section className="max-w-3xl">
      <Link href="/enrollment-demo/staff" className="text-sm text-slate-500 underline">← Review queue</Link>
      <div className="mt-2 flex items-center justify-between gap-3"><h1 className="text-2xl font-semibold" data-testid="review-title">{a.template.title}</h1><Badge state={a.state} /></div>
      <p className="text-sm text-slate-600" data-testid="review-student">{stu?.firstName} {stu?.lastName} · {enr?.academicYear} · {enr?.grade ? `Grade ${enr.grade}` : ''} · {enr?.program}</p>
      {sp.err && <p role="alert" data-testid="staff-error" className="mt-3 rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-800">{sp.err}</p>}
      {sp.done && <p data-testid="staff-done" className="mt-3 rounded-lg bg-emerald-50 px-3 py-2 text-sm text-emerald-900">Done: {sp.done.replace('_', ' ')}.</p>}

      {submissions.length === 0 ? <p className="mt-5 text-sm text-slate-600">No submission yet.</p> : [...submissions].reverse().map((s) => (
        <div key={s.id} data-testid="submission" data-attempt={s.attempt} className="mt-5 rounded-xl border bg-white p-5 shadow-sm">
          <div className="flex justify-between"><h2 className="font-semibold">Attempt {s.attempt}{s.id === last?.id ? ' (latest)' : ' (superseded — preserved)'}{a.satisfiedBySubmissionId === s.id ? ' · satisfies requirement' : ''}</h2><span className="text-xs text-slate-500">{new Date(s.at).toLocaleString('en-US')} · form v{s.formVersion}</span></div>
          <p className="text-xs text-slate-500">Identity snapshot: {s.studentPermanentId} / {s.enrollmentPermanentId} · schema {s.schemaHash.slice(0, 10)}… · content {s.contentHash.slice(0, 10)}…</p>
          <dl className="mt-3 grid gap-x-6 gap-y-2 text-sm sm:grid-cols-2">{Object.entries(s.answers).map(([k, v]) => <div key={k}><dt className="text-slate-500">{labelOf(k)}{s.lockedKeys.includes(k) ? ' (school data)' : ''}</dt><dd data-testid={`sans-${s.attempt}-${k}`}>{v}</dd></div>)}</dl>
          {s.proposedChanges.length > 0 && <div data-testid="proposed-changes" className="mt-3 rounded bg-amber-50 p-3 text-sm"><b>Proposed profile changes (not applied to the student record):</b><ul className="mt-1 list-disc pl-5">{s.proposedChanges.map((c) => <li key={c.key}>{c.label}: “{c.from}” → “{c.to}”</li>)}</ul></div>}
        </div>))}

      {can('submitted', 'under_review', 'corrections_required') && (
        <form action={act} className="mt-5 space-y-3 rounded-xl border bg-white p-5 shadow-sm" data-testid="staff-actions">
          <h2 className="font-semibold">Review</h2>
          <label className="block text-sm"><span className="font-medium">Explanation for the parent (visible to them)</span><textarea name="reason" rows={2} data-testid="parent-visible-reason" className="mt-1 block w-full rounded-lg border px-3 py-2" /></label>
          <label className="block text-sm"><span className="font-medium">Internal note (staff only — never shown to parents)</span><textarea name="internalNote" rows={2} data-testid="internal-note" className="mt-1 block w-full rounded-lg border px-3 py-2" /></label>
          <div className="flex flex-wrap gap-2">
            {can('submitted') && <button name="action" value="begin_review" data-testid="act-begin" className="rounded-lg border px-3 py-1.5 text-sm">Begin review</button>}
            {can('under_review') && <button name="action" value="approve" data-testid="act-approve" className="rounded-lg bg-emerald-600 px-3 py-1.5 text-sm font-medium text-white">Approve</button>}
            {can('under_review') && <button name="action" value="request_corrections" data-testid="act-corrections" className="rounded-lg bg-amber-600 px-3 py-1.5 text-sm font-medium text-white">Request corrections</button>}
            <button name="action" value="waive" data-testid="act-waive" className="rounded-lg border px-3 py-1.5 text-sm text-slate-700">Waive (reason required)</button>
          </div>
        </form>)}

      <div className="mt-5 rounded-xl border bg-white p-5 shadow-sm" data-testid="audit">
        <h2 className="font-semibold">Audit history</h2>
        <ol className="mt-2 space-y-1 text-sm">{history.map((h, i) => <li key={i} data-testid="audit-row">{new Date(h.at).toLocaleString('en-US')} · <b>{h.event}</b> · {h.from} → {h.to} · {h.actorKind}{h.actorId ? ` (${h.actorId})` : ''}{h.reason ? ` — parent-visible: “${h.reason}”` : ''}</li>)}</ol>
        {notes.length > 0 && <><h3 className="mt-3 text-sm font-semibold">Internal notes</h3><ul className="mt-1 space-y-1 text-sm" data-testid="internal-notes">{notes.map((n, i) => <li key={i}>{new Date(n.at).toLocaleString('en-US')} · {n.staffId}: {n.note}</li>)}</ul></>}
      </div>
    </section>
  );
}
