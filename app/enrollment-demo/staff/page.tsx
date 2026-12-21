import { cookies } from 'next/headers';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { actionDeps, demoStaff } from '@/lib/enrollment-demo/context';
import { DEMO_STAFF_COOKIE } from '@/lib/enrollment-demo/session';
import { queryStaffQueue, QUEUE_VIEWS, VIEW_LABEL, type QueueView } from '@/lib/enrollment-requirements/queue';
import { Badge, KIND_LABEL, fmtDate } from '../ui';

export const dynamic = 'force-dynamic';
type SP = Record<string, string | string[] | undefined>;
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? '';
const FILTERS = ['academicYear', 'enrollmentType', 'grade', 'program', 'student', 'kind', 'requirement', 'state', 'submittedFrom', 'submittedTo'] as const;

export default async function StaffQueue({ searchParams }: { searchParams: Promise<SP> }) {
  const sp = await searchParams;
  const st = demoStaff((await cookies()).get(DEMO_STAFF_COOKIE)?.value);
  if (!st) redirect('/enrollment-demo');
  const d = await actionDeps();
  const f: Record<string, string> = { view: one(sp.view) }; for (const k of FILTERS) f[k] = one(sp[k]);
  const q = await queryStaffQueue(d, { schoolId: st.schoolId, staffId: st.staffId }, f);          // school-scoped + staff-authorized on the server; filters are whitelisted there
  if (!q) redirect('/enrollment-demo');
  const view = q.applied.view as QueueView;
  const hrefFor = (v: QueueView) => { const u = new URLSearchParams(); u.set('view', v); for (const k of FILTERS) if (f[k]) u.set(k, f[k]); return `/enrollment-demo/staff?${u}`; };
  const sel = 'rounded-lg border bg-white px-2 py-1.5 text-sm';
  return (
    <section>
      <div className="flex items-center justify-between"><h1 className="text-2xl font-semibold">Enrollment review queue</h1><a href="/api/enrollment-demo/logout" className="text-sm text-slate-500 underline">Sign out</a></div>
      <p className="mt-1 text-sm text-slate-600" data-testid="staff-as">{st.name} · {q.rows[0]?.school.name ?? d.schoolName?.(st.schoolId) ?? st.schoolId}</p>

      <nav aria-label="Queue views" className="mt-4 flex flex-wrap gap-2" data-testid="queue-views">
        {QUEUE_VIEWS.map((v) => (
          <Link key={v} href={hrefFor(v)} data-testid={`view-${v}`} aria-current={v === view ? 'page' : undefined}
            className={`rounded-full border px-3 py-1 text-sm ${v === view ? 'border-indigo-600 bg-indigo-600 text-white' : 'bg-white text-slate-700 hover:border-indigo-400'}`}>
            {VIEW_LABEL[v]} <span data-testid={`count-${v}`} className={`ml-1 rounded-full px-1.5 text-xs ${v === view ? 'bg-white/20' : 'bg-slate-100'}`}>{q.counts[v]}</span>
          </Link>))}
      </nav>

      <form method="get" className="mt-4 grid gap-2 rounded-xl border bg-white p-3 shadow-sm sm:grid-cols-3 lg:grid-cols-5" data-testid="queue-filters">
        <input type="hidden" name="view" value={view} />
        <label className="text-xs text-slate-500">Academic year<select name="academicYear" defaultValue={f.academicYear} className={`${sel} mt-0.5 block w-full`}><option value="">All</option>{q.facets.academicYears.map((x) => <option key={x}>{x}</option>)}</select></label>
        <label className="text-xs text-slate-500">Enrollment type<select name="enrollmentType" defaultValue={f.enrollmentType} className={`${sel} mt-0.5 block w-full`}><option value="">All</option>{q.facets.enrollmentTypes.map((x) => <option key={x}>{x}</option>)}</select></label>
        <label className="text-xs text-slate-500">Grade<select name="grade" defaultValue={f.grade} className={`${sel} mt-0.5 block w-full`}><option value="">All</option>{q.facets.grades.map((x) => <option key={x}>{x}</option>)}</select></label>
        <label className="text-xs text-slate-500">Program<select name="program" defaultValue={f.program} className={`${sel} mt-0.5 block w-full`}><option value="">All</option>{q.facets.programs.map((x) => <option key={x}>{x}</option>)}</select></label>
        <label className="text-xs text-slate-500">Student name<input name="student" defaultValue={f.student} placeholder="e.g. Linh" className={`${sel} mt-0.5 block w-full`} /></label>
        <label className="text-xs text-slate-500">Requirement type<select name="kind" defaultValue={f.kind} className={`${sel} mt-0.5 block w-full`}><option value="">All</option>{q.facets.kinds.map((x) => <option key={x} value={x}>{KIND_LABEL[x as keyof typeof KIND_LABEL] ?? x}</option>)}</select></label>
        <label className="text-xs text-slate-500">Requirement<select name="requirement" defaultValue={f.requirement} className={`${sel} mt-0.5 block w-full`}><option value="">All</option>{q.facets.requirements.map((x) => <option key={x.key} value={x.key}>{x.title}</option>)}</select></label>
        <label className="text-xs text-slate-500">Status<select name="state" defaultValue={f.state} className={`${sel} mt-0.5 block w-full`}><option value="">Any</option>{q.facets.states.map((x) => <option key={x} value={x}>{x.replace('_', ' ')}</option>)}</select></label>
        <label className="text-xs text-slate-500">Submitted from<input type="date" name="submittedFrom" defaultValue={f.submittedFrom} className={`${sel} mt-0.5 block w-full`} /></label>
        <label className="text-xs text-slate-500">Submitted to<input type="date" name="submittedTo" defaultValue={f.submittedTo} className={`${sel} mt-0.5 block w-full`} /></label>
        <label className="text-xs text-slate-400" title="The requirement model has no reviewer assignment yet">Assigned reviewer<select disabled className={`${sel} mt-0.5 block w-full bg-slate-50 text-slate-400`} data-testid="reviewer-filter"><option>Not supported yet</option></select></label>
        <div className="flex items-end gap-2 sm:col-span-2 lg:col-span-1"><button data-testid="apply-filters" className="rounded-lg bg-slate-800 px-3 py-1.5 text-sm font-medium text-white">Apply</button><Link href={`/enrollment-demo/staff?view=${view}`} className="text-sm text-slate-500 underline" data-testid="clear-filters">Clear</Link></div>
      </form>

      {q.rows.length === 0 ? <p data-testid="queue-empty" className="mt-5 rounded-xl border border-dashed bg-white p-8 text-center text-sm text-slate-600">Nothing in “{VIEW_LABEL[view]}”{Object.keys(q.applied).length > 1 ? ' for these filters' : ''}.</p> :
        <div className="mt-5 overflow-x-auto rounded-xl border bg-white shadow-sm">
          <table className="min-w-full text-left text-sm" data-testid="queue">
            <thead className="bg-slate-50 text-xs uppercase tracking-wide text-slate-500"><tr><th className="px-3 py-2">Student</th><th className="px-3 py-2">Enrollment</th><th className="px-3 py-2">Requirement</th><th className="px-3 py-2">Status</th><th className="px-3 py-2">Last submitted</th><th className="px-3 py-2" /></tr></thead>
            <tbody className="divide-y">
              {q.rows.map((r) => (
                <tr key={r.requirement.assignmentId} data-testid="queue-item" data-key={r.requirement.key} data-state={r.requirement.state} data-student={r.student.name}>
                  <td className="px-3 py-2"><div className="font-medium" data-testid="row-student">{r.student.name}</div><div className="text-xs text-slate-500">{r.student.permanentId}</div></td>
                  <td className="px-3 py-2"><div>{r.enrollment.academicYear}{r.enrollment.grade ? ` · Grade ${r.enrollment.grade}` : ''}</div><div className="text-xs text-slate-500">{r.enrollment.program ?? '—'} · {r.enrollment.type ?? '—'} · {r.enrollment.permanentId}</div></td>
                  <td className="px-3 py-2"><div>{r.requirement.title}{!r.requirement.required && <span className="ml-1 text-xs text-slate-500">(optional)</span>}</div>
                    <div className="text-xs text-slate-500">{KIND_LABEL[r.requirement.kind]}{r.requirement.dueDate ? ` · due ${fmtDate(r.requirement.dueDate)}` : ''}{r.attempts > 1 ? ` · attempt ${r.attempts}` : ''}{r.documentVersions > 1 ? ` · ${r.documentVersions} versions` : ''}</div>
                    {r.latestDocument && r.latestDocument.scan !== 'clean' && <div className="text-xs text-amber-800" data-testid="row-scan">{r.latestDocument.scan === 'infected' ? 'Blocked by security check' : r.latestDocument.scan === 'not_configured' ? 'Not malware-scanned' : `Security check: ${r.latestDocument.scan}`}</div>}</td>
                  <td className="px-3 py-2"><Badge state={r.requirement.state} /></td>
                  <td className="px-3 py-2 text-xs text-slate-600">{r.lastSubmittedAt ? new Date(r.lastSubmittedAt).toLocaleDateString('en-US') : '—'}</td>
                  <td className="px-3 py-2 text-right"><Link href={`/enrollment-demo/staff/${r.requirement.assignmentId}`} data-testid="review-link" className="rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white">Review</Link></td>
                </tr>))}
            </tbody>
          </table>
        </div>}
      <p className="mt-2 text-xs text-slate-500">{q.truncated ? `Showing the first ${q.rows.length}. ` : ''}“Outstanding” lists every required item that is not yet approved, verified or waived, so it overlaps the other tabs.</p>
    </section>
  );
}
