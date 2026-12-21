import { cookies } from 'next/headers';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { demo, demoGuardian } from '@/lib/enrollment-demo/context';
import { DEMO_COOKIE } from '@/lib/enrollment-demo/session';
import { loadEnrollmentView } from '@/lib/enrollment-requirements/service';
import { Badge, Bar, HOW_COMPLETED, KIND_LABEL, fmtDate } from '../../ui';

export default async function ChildPage({ params, searchParams }: { params: Promise<{ studentKey: string }>; searchParams: Promise<{ enrollment?: string }> }) {
  const [{ studentKey }, sp] = [await params, await searchParams];
  const g = demoGuardian((await cookies()).get(DEMO_COOKIE)?.value);
  if (!g) return <p data-testid="signed-out" className="text-sm">Please <Link className="underline" href="/enrollment-demo">choose a guardian</Link> to continue.</p>;
  const d = await demo();
  const ctx = { schoolId: g.schoolId, parentId: g.parentId };
  const r = await loadEnrollmentView({ port: d.port, repo: d.repo, now: d.now }, ctx, studentKey, sp.enrollment ?? null);
  if (r.status === 'not_found') notFound();                              // unauthorized / unknown / other school: identical response
  if (r.status === 'error') throw new Error('load_failed');
  if (r.status === 'not_supported') return <p data-testid="not-supported">Enrollment details are not available for this school yet.</p>;
  if (r.status === 'no_enrollments') return (
    <div data-testid="no-enrollments" className="rounded-xl border border-dashed bg-white p-8 text-center">
      <h1 className="text-xl font-semibold">{r.student.firstName} {r.student.lastName}</h1>
      <p className="mt-2 text-sm text-slate-600">There is no enrollment on file for this child yet. The school office will add one when enrollment opens.</p>
      <Link href="/enrollment-demo" className="mt-4 inline-block text-sm underline">Back to your children</Link>
    </div>
  );
  const canSubmit = !!(await d.port.getStudent(ctx, studentKey, 'submit_forms'));
  const p = r.progress;
  return (
    <section>
      <Link href="/enrollment-demo" className="text-sm text-slate-500 underline">← Your children</Link>
      <h1 className="mt-2 text-2xl font-semibold" data-testid="student-name">{r.student.firstName} {r.student.lastName}</h1>
      <div className="mt-1 text-sm text-slate-600">{r.selected.academicYear} enrollment · {r.selected.enrollmentType === 'returning' ? 'Returning student' : r.selected.enrollmentType === 'new' ? 'New student' : 'Type not recorded'}
        {r.selected.program ? ` · ${r.selected.program}` : ''}{r.selected.gradeAtEntry ? ` · Grade ${r.selected.gradeAtEntry}` : ''}</div>

      {r.enrollments.length > 1 && (
        <nav aria-label="School year" className="mt-4 flex flex-wrap gap-2" data-testid="year-switcher">
          {r.enrollments.map((e) => (
            <Link key={e.enrollmentId} href={`/enrollment-demo/children/${studentKey}?enrollment=${e.enrollmentId}`} aria-current={e.enrollmentId === r.selected.enrollmentId ? 'page' : undefined}
              className={`rounded-full px-3 py-1 text-sm ring-1 ring-inset ${e.enrollmentId === r.selected.enrollmentId ? 'bg-slate-900 text-white ring-slate-900' : 'bg-white text-slate-700 ring-slate-300'}`}>{e.academicYear}</Link>
          ))}
        </nav>
      )}
      {!canSubmit && <p data-testid="view-only" className="mt-4 rounded-lg bg-slate-100 px-3 py-2 text-sm text-slate-700">You have view-only access for this child. Another guardian (or the school) completes the items below.</p>}

      <div className="mt-5 rounded-xl border bg-white p-5 shadow-sm" data-testid="progress">
        <div className="flex items-baseline justify-between"><h2 className="font-semibold">Enrollment progress</h2><span className="text-sm text-slate-600" data-testid="progress-text">{p.requiredSatisfied} of {p.requiredTotal} required items done</span></div>
        <div className="mt-3"><Bar percent={p.percent} /></div>
        <ul className="mt-3 flex flex-wrap gap-x-5 gap-y-1 text-sm text-slate-600">
          <li>{p.completed} complete</li>{p.waived > 0 && <li>{p.waived} waived</li>}{p.inReview > 0 && <li>{p.inReview} in review</li>}
          {p.correctionsRequired > 0 && <li className="font-medium text-amber-800">{p.correctionsRequired} need your attention</li>}{p.overdue > 0 && <li className="font-medium text-rose-700">{p.overdue} overdue</li>}
          {p.optionalOutstanding > 0 && <li>{p.optionalOutstanding} optional</li>}
        </ul>
        {p.allRequiredSatisfied && <p className="mt-3 text-sm font-medium text-emerald-700">All required items are complete. 🎉</p>}
        {r.packetVersion !== null && <p className="mt-2 text-xs text-slate-400">Checklist version {r.packetVersion}</p>}
      </div>

      {r.requirements.length === 0
        ? <p data-testid="no-requirements" className="mt-5 rounded-xl border border-dashed bg-white p-6 text-center text-sm text-slate-600">No checklist has been assigned for this enrollment yet.</p>
        : <ul className="mt-5 space-y-3" data-testid="requirements">
            {r.requirements.map((v) => { const a = v.assignment, t = a.template; return (
              <li key={a.id} data-testid="requirement" data-key={a.requirementKey} data-state={a.state} className="rounded-xl border bg-white p-4 shadow-sm">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div>
                    <div className="font-medium">{t.title} {!t.required && <span className="ml-1 text-xs font-normal text-slate-500">(optional)</span>}</div>
                    <div className="text-xs text-slate-500">{KIND_LABEL[t.kind]} · {HOW_COMPLETED[t.completionPolicy]}</div>
                  </div>
                  <Badge state={a.state} />
                </div>
                {a.dueDate && !v.satisfied && <div className={`mt-2 text-sm ${v.overdue ? 'font-medium text-rose-700' : 'text-slate-600'}`}>{v.overdue ? 'Overdue — was due ' : 'Due '}{fmtDate(a.dueDate)}</div>}
                {v.blockedBy.length > 0 && <div className="mt-2 text-sm text-slate-500">Waiting on: {v.blockedBy.map((k) => r.requirements.find((x) => x.assignment.requirementKey === k)?.assignment.template.title ?? k).join(', ')}</div>}
                {a.state === 'waived' && a.waiverReason && <div className="mt-2 text-sm text-teal-800">{a.waiverReason}</div>}
                {a.state === 'corrections_required' && <div className="mt-2 text-sm text-amber-900">The school asked for changes. Please review the note from staff and resubmit.</div>}
                {canSubmit && t.kind === 'native_form' && ['not_started', 'in_progress', 'corrections_required'].includes(a.state) &&
                  <button disabled title="Form filling is a later slice (S3)" className="mt-3 cursor-not-allowed rounded-lg bg-slate-200 px-3 py-1.5 text-sm text-slate-500">{a.state === 'not_started' ? 'Start form' : 'Continue form'} · coming soon</button>}
              </li>); })}
          </ul>}
    </section>
  );
}
