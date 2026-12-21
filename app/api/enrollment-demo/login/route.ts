// Demo sign-in as a SYNTHETIC guardian. 404 unless the fixture guard says the demo is available (never in production).
import { NextResponse, type NextRequest } from 'next/server';
import { GUARDIANS } from '@/lib/school-data/fixtures/synthetic-schools';
import { fixtureAllowedFor } from '@/lib/school-data/fixture-guard';
import { DEMO_COOKIE, signGuardian } from '@/lib/enrollment-demo/session';

export const dynamic = 'force-dynamic';
export async function GET(request: NextRequest) {
  const g = GUARDIANS.find((x) => x.parentId === request.nextUrl.searchParams.get('as'));
  if (!g || !fixtureAllowedFor(process.env, g.schoolId)) return new NextResponse('not found', { status: 404 });
  const res = NextResponse.redirect(new URL('/enrollment-demo', request.url), 303);
  res.cookies.set(DEMO_COOKIE, signGuardian(g.parentId), { httpOnly: true, sameSite: 'lax', secure: process.env.NODE_ENV === 'production', path: '/', maxAge: 3600 });
  return res;
}
