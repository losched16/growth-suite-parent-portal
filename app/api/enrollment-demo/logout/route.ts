import { NextResponse, type NextRequest } from 'next/server';
import { demoEnabled } from '@/lib/enrollment-demo/context';
import { DEMO_COOKIE, DEMO_STAFF_COOKIE } from '@/lib/enrollment-demo/session';

export const dynamic = 'force-dynamic';
export async function GET(request: NextRequest) {
  if (!demoEnabled()) return new NextResponse('not found', { status: 404 });
  const res = NextResponse.redirect(new URL('/enrollment-demo', request.url), 303);
  res.cookies.delete(DEMO_COOKIE); res.cookies.delete(DEMO_STAFF_COOKIE);
  return res;
}
