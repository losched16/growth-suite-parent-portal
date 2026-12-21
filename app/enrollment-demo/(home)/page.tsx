import { cookies } from 'next/headers';
import Link from 'next/link';
import { demo, demoGuardian } from '@/lib/enrollment-demo/context';
import { DEMO_COOKIE } from '@/lib/enrollment-demo/session';
import { loadChildren } from '@/lib/enrollment-requirements/service';
import { GUARDIANS, SCHOOLS, STAFF_USERS } from '@/lib/school-data/fixtures/synthetic-schools';

const PERSONAS: Record<string, string> = {
  'Ana Rivera': 'Two children (new Kindergartner + returning 3rd grader)', 'Ben Rivera': 'Co-guardian; access to Sofia revoked',
  'Carla Okafor': 'One returning child on an earlier packet version', 'Dev Okafor': 'Co-guardian with view-only access',
  'Paula Tran': 'Cedar: birth cert awaiting review; immunization sent back then replaced (v2); Minh complete except fee', 'Raul Ortiz': 'Cedar: Ines (corrections needed) and Tomas (nothing uploaded yet)',
  'June Ashby': 'Cedar: Wren — an upload was quarantined by a security check', 'Simon Tran': 'Cedar co-guardian: view-only, cannot upload or see medical documents', 'Reva Ortiz': 'Cedar co-guardian whose access was revoked',
  'Uma Unauthorized': 'Shares a CRM contact link with children but has NO access', 'Omar Other': 'Guardian at a different school',
};

export default async function Page({ searchParams }: { searchParams: Promise<{ simulate?: string }> }) {
  const sp = await searchParams;
  const g = demoGuardian((await cookies()).get(DEMO_COOKIE)?.value);
  if (!g) {
    return (
      <section>
        <h1 className="text-2xl font-semibold">Choose a synthetic guardian</h1>
        <p className="mt-1 text-sm text-slate-600">Each persona exercises a different authorization or enrollment case.</p>
        <ul className="mt-5 grid gap-3 sm:grid-cols-2">
          {GUARDIANS.map((x) => (
            <li key={x.parentId}>
              <a href={`/api/enrollment-demo/login?as=${x.parentId}`} data-testid={`persona-${x.name.split(' ')[0].toLowerCase()}`} className="block rounded-xl border bg-white p-4 shadow-sm hover:border-emerald-400">
                <div className="font-medium">{x.name}</div>
                <div className="text-xs text-slate-500">{SCHOOLS.find((s) => s.id === x.schoolId)?.name}</div>
                <div className="mt-2 text-sm text-slate-700">{PERSONAS[x.name]}</div>
              </a>
            </li>
          ))}
        </ul>
        <h2 className="mt-8 text-lg font-semibold">Or sign in as synthetic school staff</h2>
        <p className="mt-1 text-sm text-slate-600">Isolated review interface. Staff can approve, request corrections or waive; guardians cannot.</p>
        <ul className="mt-3 grid gap-3 sm:grid-cols-2">
          {STAFF_USERS.map((x) => (
            <li key={x.staffId}><a href={`/api/enrollment-demo/login?staff=${x.staffId}`} data-testid={`staff-${x.staffId}`} className="block rounded-xl border bg-white p-4 shadow-sm hover:border-indigo-400"><div className="font-medium">{x.name}</div><div className="text-xs text-slate-500">{SCHOOLS.find((s) => s.id === x.schoolId)?.name}</div></a></li>
          ))}
        </ul>
      </section>
    );
  }
  if (sp.simulate === 'slow') await new Promise((r) => setTimeout(r, 4000));
  if (sp.simulate === 'error') throw new Error('simulated failure');
  const d = await demo();
  const res = await loadChildren(d.port, { schoolId: g.schoolId, parentId: g.parentId });
  if (res.status === 'error') throw new Error('load_failed');
  return (
    <section>
      <h1 className="text-2xl font-semibold">Your children</h1>
      {res.status === 'empty' ? (
        <div data-testid="empty-children" className="mt-5 rounded-xl border border-dashed bg-white p-8 text-center">
          <h2 className="font-medium">No children are linked to your account yet</h2>
          <p className="mx-auto mt-2 max-w-md text-sm text-slate-600">If you expected to see your child here, please contact the school office so they can confirm your access. For privacy, we can’t show students until the school has authorized you.</p>
        </div>
      ) : (
        <ul className="mt-5 grid gap-4 sm:grid-cols-2">
          {res.children.map((c) => (
            <li key={c.student.portalStudentId} data-testid="child-card" className="rounded-xl border bg-white p-5 shadow-sm">
              <div className="text-lg font-semibold">{c.student.firstName} {c.student.lastName}</div>
              <div className="text-sm text-slate-600">{c.student.grade ? `Grade ${c.student.grade}` : 'Grade not recorded'}</div>
              <div className="mt-3 text-sm">
                {c.enrollments.status === 'ok' && (c.enrollments.current
                  ? <>Enrollment for <b>{c.enrollments.current.academicYear}</b> · {c.enrollments.current.enrollmentType === 'returning' ? 'Returning student' : c.enrollments.current.enrollmentType === 'new' ? 'New student' : 'Type not recorded'}
                      {c.enrollments.count > 1 && <span className="text-slate-500"> ({c.enrollments.count} school years)</span>}</>
                  : <span className="text-slate-500">No enrollment yet</span>)}
                {c.enrollments.status === 'not_supported' && <span className="text-slate-500">Enrollment details are not available yet</span>}
                {c.enrollments.status === 'error' && <span className="text-rose-700">Couldn’t load enrollment — try again later</span>}
              </div>
              <Link href={`/enrollment-demo/children/${c.student.portalStudentId}`} className="mt-4 inline-block rounded-lg bg-emerald-600 px-3.5 py-2 text-sm font-medium text-white hover:bg-emerald-700">View enrollment checklist</Link>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
