import { cookies } from 'next/headers';
import { notFound } from 'next/navigation';
import Link from 'next/link';
import { demoEnabled, demoGuardian } from '@/lib/enrollment-demo/context';
import { DEMO_COOKIE } from '@/lib/enrollment-demo/session';
import { SCHOOLS } from '@/lib/school-data/fixtures/synthetic-schools';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'Enrollment (synthetic demo)' };

export default async function DemoLayout({ children }: { children: React.ReactNode }) {
  if (!demoEnabled()) notFound();                                   // 404 in production / when the flag is off
  const g = demoGuardian((await cookies()).get(DEMO_COOKIE)?.value);
  const school = g && SCHOOLS.find((s) => s.id === g.schoolId);
  return (
    <div className="min-h-screen bg-slate-50 text-slate-900">
      <div className="bg-amber-100 px-4 py-1.5 text-center text-xs font-medium text-amber-900" data-testid="synthetic-banner">
        SYNTHETIC DEMO DATA — no real school, family or student. Not available in production.
      </div>
      <header className="border-b bg-white">
        <div className="mx-auto flex max-w-4xl items-center justify-between px-4 py-3">
          <Link href="/enrollment-demo" className="font-semibold">{school?.name ?? 'Family Portal · Enrollment'}</Link>
          {g && (
            <div className="flex items-center gap-3 text-sm">
              <span data-testid="signed-in-as">{g.name}</span>
              <a href="/api/enrollment-demo/logout" className="text-slate-500 underline">Switch guardian</a>
            </div>
          )}
        </div>
      </header>
      <main className="mx-auto max-w-4xl px-4 py-6">{children}</main>
    </div>
  );
}
