import { cookies } from 'next/headers';
import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';
import { actionDeps, demoStaff } from '@/lib/enrollment-demo/context';
import { DEMO_STAFF_COOKIE } from '@/lib/enrollment-demo/session';
import { staffAct, staffReviewData, type StaffAction } from '@/lib/enrollment-requirements/actions';
import { STUDENTS, ENROLLMENTS } from '@/lib/school-data/fixtures/synthetic-schools';
import { Badge, REVIEW_LABEL, ScanChip, fmtBytes } from '../../ui';
import { docDeps } from '@/lib/enrollment-demo/context';
import { staffDocumentAct, staffDocumentData, type DocStaffAction } from '@/lib/enrollment-documents/actions';

export const dynamic = 'force-dynamic';
export default async function StaffReview({ params, searchParams }: { params: Promise<{ assignmentId: string }>; searchParams: Promise<{ err?: string; done?: string }> }) {
  const { assignmentId } = await params; const sp = await searchParams;
  const st = demoStaff((await cookies()).get(DEMO_STAFF_COOKIE)?.value);
  if (!st) redirect('/enrollment-demo');
  const dd = await docDeps();
  const docData = await staffDocumentData(dd, { schoolId: st.schoolId, staffId: st.staffId }, assignmentId);
  if (docData) {
    // Document requirement review: decisions are bound to the exact version shown; approving is the ONLY way the upload satisfies the item.
    const a = docData.assignment; const stu = STUDENTS.find((x) => x.objectId === a.studentObjectId), enr = ENROLLMENTS.find((x) => x.objectId === a.enrollmentObjectId);
    const latest = docData.versions.find((v) => v.latest);
    async function docAct(fd: FormData) {
      'use server';
      const s2 = demoStaff((await cookies()).get(DEMO_STAFF_COOKIE)?.value); if (!s2) redirect('/enrollment-demo');
      const action = String(fd.get('action')) as DocStaffAction;
      const reason = String(fd.get('reason') ?? '').trim() || undefined, internal = String(fd.get('internalNote') ?? '').trim() || undefined, versionId = String(fd.get('versionId') ?? '') || undefined;
      if (action === 'request_corrections' && !reason) redirect(`/enrollment-demo/staff/${assignmentId}?err=${encodeURIComponent('Please explain what the parent needs to fix — they will see this.')}`);
      const r = await staffDocumentAct(await docDeps(), { schoolId: s2.schoolId, staffId: s2.staffId }, assignmentId, action, { versionId, reason, internalNote: internal });
      redirect(`/enrollment-demo/staff/${assignmentId}?${r.ok ? `done=${action}` : `err=${encodeURIComponent(`Could not ${action.replace('_', ' ')}: ${r.error}`)}`}`);
    }
    const can = (...x: string[]) => x.includes(a.state);
    const evs = [...docData.events].filter((e) => !['url_issued'].includes(e.type));
    return (
      <section className="max-w-3xl">
        <Link href="/enrollment-demo/staff" className="text-sm text-slate-500 underline">← Review queue</Link>
        <div className="mt-2 flex items-center justify-between gap-3"><h1 className="text-2xl font-semibold" data-testid="review-title">{a.template.title}</h1><Badge state={a.state} /></div>
        <p className="text-sm text-slate-600" data-testid="review-student">{stu?.firstName} {stu?.lastName} · {enr?.academicYear} · {enr?.grade ? `Grade ${enr.grade}` : ''} · {enr?.program} · {enr?.enrollmentType}</p>
        <p className="text-xs text-slate-500" data-testid="review-identity">School {st.schoolId.slice(0, 8)}… · Student {a.studentPermanentId} · Enrollment {a.enrollmentPermanentId} · Requirement {a.requirementKey}{docData.policy.sensitive ? ' · sensitive (health)' : ''}</p>
        {sp.err && <p role="alert" data-testid="staff-error" className="mt-3 rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-800">{sp.err}</p>}
        {sp.done && <p data-testid="staff-done" className="mt-3 rounded-lg bg-emerald-50 px-3 py-2 text-sm text-emerald-900">Done: {sp.done.replace('_', ' ')}.</p>}
        {docData.versions.length === 0 ? <p className="mt-5 text-sm text-slate-600" data-testid="no-docs">No document uploaded yet.</p> : [...docData.versions].reverse().map((v) => (
          <div key={v.version.id} data-testid="doc-version" data-version={v.version.version} data-latest={v.latest} className="mt-5 rounded-xl border bg-white p-5 shadow-sm">
            <div className="flex flex-wrap items-center justify-between gap-2"><h2 className="font-semibold">Version {v.version.version}{v.latest ? ' (latest)' : ' (replaced — preserved)'}{a.satisfiedByDocumentVersionId === v.version.id ? ' · satisfies requirement' : ''}</h2>
              <div className="flex items-center gap-2"><ScanChip scan={v.status.scan} /><span className="rounded bg-slate-100 px-1.5 py-0.5 text-xs" data-testid="doc-review">{REVIEW_LABEL[v.status.review] ?? v.status.review}</span></div></div>
            <p className="mt-1 text-sm">{v.version.displayName} · {v.version.detectedType.toUpperCase()} (from content) · {fmtBytes(v.version.sizeBytes)} · uploaded {new Date(v.version.at).toLocaleString('en-US')} by {v.version.uploadedBy}</p>
            <p className="text-xs text-slate-500">sha256 {v.version.sha256.slice(0, 16)}… · scan engine: {v.status.scanEngine ?? 'none'}</p>
            {v.releasable ? <a href={`/api/enrollment-demo/documents/${v.version.id}`} data-testid="doc-view" className="mt-2 inline-block text-sm text-indigo-700 underline">View / download (short-lived link, audited)</a>
              : <p data-testid="doc-held" className="mt-2 text-sm text-rose-700">Not released for viewing{v.status.scan === 'infected' ? ' — blocked by a security check; kept for incident review.' : ' — it has not passed a security check.'}</p>}
          </div>))}
        {can('submitted', 'under_review', 'corrections_required', 'completed', 'not_started', 'in_progress') && (
          <form action={docAct} className="mt-5 space-y-3 rounded-xl border bg-white p-5 shadow-sm" data-testid="staff-actions">
            <h2 className="font-semibold">Review</h2>
            <input type="hidden" name="versionId" value={latest?.version.id ?? ''} />
            <label className="block text-sm"><span className="font-medium">Explanation for the parent (visible to them)</span><textarea name="reason" rows={2} data-testid="parent-visible-reason" className="mt-1 block w-full rounded-lg border px-3 py-2" /></label>
            <label className="block text-sm"><span className="font-medium">Internal note (staff only — never shown to parents)</span><textarea name="internalNote" rows={2} data-testid="internal-note" className="mt-1 block w-full rounded-lg border px-3 py-2" /></label>
            <div className="flex flex-wrap gap-2">
              {can('submitted') && <button name="action" value="begin_review" data-testid="act-begin" className="rounded-lg border px-3 py-1.5 text-sm">Begin review</button>}
              {can('under_review') && <button name="action" value="approve" data-testid="act-approve" className="rounded-lg bg-emerald-600 px-3 py-1.5 text-sm font-medium text-white">Approve this version</button>}
              {can('under_review') && <button name="action" value="request_corrections" data-testid="act-corrections" className="rounded-lg bg-amber-600 px-3 py-1.5 text-sm font-medium text-white">Request corrections</button>}
              {can('completed', 'waived') && <button name="action" value="reopen" data-testid="act-reopen" className="rounded-lg border px-3 py-1.5 text-sm">Reopen (reason required)</button>}
              {!can('completed', 'waived') && <button name="action" value="waive" data-testid="act-waive" className="rounded-lg border px-3 py-1.5 text-sm text-slate-700">Waive (reason required)</button>}
            </div>
          </form>)}
        <div className="mt-5 rounded-xl border bg-white p-5 shadow-sm" data-testid="audit">
          <h2 className="font-semibold">Audit history</h2>
          <ol className="mt-2 space-y-1 text-sm">{docData.history.map((h, i) => <li key={i} data-testid="audit-row">{new Date(h.at).toLocaleString('en-US')} · <b>{h.event}</b> · {h.from} → {h.to} · {h.actorKind}{h.actorId ? ` (${h.actorId})` : ''}{h.reason ? ` — parent-visible: “${h.reason}”` : ''}</li>)}</ol>
          <h3 className="mt-3 text-sm font-semibold">Document events</h3>
          <ol className="mt-1 space-y-1 text-sm" data-testid="doc-events">{evs.map((e, i) => <li key={i} data-testid="doc-event">{new Date(e.at).toLocaleString('en-US')} · <b>{e.type.replace('_', ' ')}</b> · {e.actorKind}{e.actorId ? ` (${e.actorId})` : ''}{e.detail.status ? ` · ${e.detail.status}` : ''}</li>)}</ol>
          {docData.notes.length > 0 && <><h3 className="mt-3 text-sm font-semibold">Internal notes</h3><ul className="mt-1 space-y-1 text-sm" data-testid="internal-notes">{docData.notes.map((n, i) => <li key={i}>{new Date(n.at).toLocaleString('en-US')} · {n.staffId}: {n.note}</li>)}</ul></>}
        </div>
      </section>
    );
  }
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
