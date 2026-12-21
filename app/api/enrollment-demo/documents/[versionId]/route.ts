// SYNTHETIC demo document viewer. There is NO public URL for stored bytes: bytes are only released by redeeming a short-lived
// signed token, with authorization and release status re-checked on redemption and a `viewed` audit event written first.
// GET /documents/<id>        (signed-in guardian or staff cookie) -> mints a fresh short-lived token and redirects to ?t=<token>
// GET /documents/<id>?t=...  -> redeems the token; sends the bytes as an attachment (never inline), nosniff, private, no-store.
import { NextResponse, type NextRequest } from 'next/server';
import { demoGuardian, demoStaff, docDeps } from '@/lib/enrollment-demo/context';
import { DEMO_COOKIE, DEMO_STAFF_COOKIE } from '@/lib/enrollment-demo/session';
import { issueDownloadUrl, redeemDownload, type Principal } from '@/lib/enrollment-documents/actions';

export const dynamic = 'force-dynamic';
const NF = () => new NextResponse('not found', { status: 404, headers: { 'Cache-Control': 'no-store' } });

export async function GET(request: NextRequest, { params }: { params: Promise<{ versionId: string }> }) {
  const { versionId } = await params; const d = await docDeps();
  const t = request.nextUrl.searchParams.get('t');
  if (t) {
    const out = await redeemDownload(d, t);
    if (!out.ok) return out.error === 'token_expired' ? new NextResponse('link expired', { status: 410, headers: { 'Cache-Control': 'no-store' } }) : NF();
    const safe = out.fileName.replace(/[^A-Za-z0-9._-]/g, '_');
    return new NextResponse(new Uint8Array(out.bytes), { status: 200, headers: {
      'Content-Type': out.contentType, 'Content-Disposition': `attachment; filename="${safe}"`, 'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, no-store', 'Content-Security-Policy': "default-src 'none'; sandbox", 'Referrer-Policy': 'no-referrer',
    } });
  }
  const staff = demoStaff(request.cookies.get(DEMO_STAFF_COOKIE)?.value); const g = demoGuardian(request.cookies.get(DEMO_COOKIE)?.value);
  const who: Principal | null = staff ? { kind: 'staff', schoolId: staff.schoolId, staffId: staff.staffId } : g ? { kind: 'guardian', schoolId: g.schoolId, parentId: g.parentId } : null;
  if (!who) return NF();
  const iss = await issueDownloadUrl(d, who, versionId);
  if (!iss.ok) return NF();                                                              // unauthorized, other family/school, not released: identical 404
  return NextResponse.redirect(new URL(`/api/enrollment-demo/documents/${encodeURIComponent(versionId)}?t=${encodeURIComponent(iss.token)}`, request.url), 303);
}
