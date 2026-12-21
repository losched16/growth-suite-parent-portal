import { cookies } from 'next/headers';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { actionDeps, demoStaff } from '@/lib/enrollment-demo/context';
import { DEMO_STAFF_COOKIE } from '@/lib/enrollment-demo/session';
import { STUDENTS, ENROLLMENTS } from '@/lib/school-data/fixtures/synthetic-schools';
import { Badge, fmtDate } from '../ui';

export const dynamic = 'force-dynamic';
export default async function StaffQueue() {
  const st = demoStaff((await cookies()).get(DEMO_STAFF_COOKIE)?.value);
  if (!st) redirect('/enrollment-demo');
  const d = await actionDeps();
  const rows = await d.repo.listSchoolAssignments(st.schoolId, ['submitted', 'under_review', 'corrections_required']);   // scoped to the staff member's school on the server
  const items = await Promise.all(rows.map(async (a) => ({ a, n: (await d.repo.listSubmissions(st.schoolId, a.id)).length })));
  return (
    <section>
      <div className="flex items-center justify-between"><h1 className="text-2xl font-semibold">Review queue</h1><a href="/api/enrollment-demo/logout" className="text-sm text-slate-500 underline">Sign out</a></div>
      <p className="mt-1 text-sm text-slate-600" data-testid="staff-as">{st.name}</p>
      {items.length === 0 ? <p data-testid="queue-empty" className="mt-5 rounded-xl border border-dashed bg-white p-8 text-center text-sm text-slate-600">Nothing is waiting for review.</p> :
        <ul className="mt-5 space-y-3" data-testid="queue">
          {items.map(({ a, n }) => { const stu = STUDENTS.find((x) => x.objectId === a.studentObjectId); const enr = ENROLLMENTS.find((x) => x.objectId === a.enrollmentObjectId); return (
            <li key={a.id} data-testid="queue-item" data-key={a.requirementKey} data-state={a.state} className="flex flex-wrap items-center justify-between gap-3 rounded-xl border bg-white p-4 shadow-sm">
              <div><div className="font-medium">{a.template.title}</div><div className="text-sm text-slate-600">{stu?.firstName} {stu?.lastName} · {enr?.academicYear}{a.dueDate ? ` · due ${fmtDate(a.dueDate)}` : ''}</div>
                {n > 1 && <div className="text-xs text-indigo-700">Resubmitted · attempt {n}</div>}</div>
              <div className="flex items-center gap-3"><Badge state={a.state} /><Link href={`/enrollment-demo/staff/${a.id}`} data-testid="review-link" className="rounded-lg bg-indigo-600 px-3 py-1.5 text-sm font-medium text-white">Review</Link></div>
            </li>); })}
        </ul>}
    </section>
  );
}
