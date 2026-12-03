// GET /api/votel-forms/file/:fileId — download a file uploaded through a Votel-backed form.
// Disabled (404) unless the PoC flag is on and not production. Authorization is the session's school + family
// (+ the legacy student restriction); not-found and not-authorised are deliberately indistinguishable.
import { NextResponse } from 'next/server';
import { readSessionFresh } from '@/lib/identity';
import { votelPortalEnabled } from '@/lib/votel/server';
import { pgFileRepo } from '@/lib/votel/pg-repo';

export const dynamic = 'force-dynamic';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function GET(_req: Request, { params }: { params: Promise<{ fileId: string }> }) {
  if (!votelPortalEnabled()) return new NextResponse('Not found', { status: 404 });
  const claims = await readSessionFresh();
  if (!claims) return NextResponse.json({ error: 'unauthenticated' }, { status: 401 });
  const { fileId } = await params;
  if (!UUID.test(fileId)) return new NextResponse('Not found', { status: 404 });
  const f = await pgFileRepo.getForParent(fileId, claims);
  if (!f) return new NextResponse('Not found', { status: 404 });
  const safeName = f.originalFilename.replace(/[^\w.\- ]/g, '_');
  return new NextResponse(Buffer.from(f.bytes), { headers: {
    'Content-Type': f.mimeType, 'Content-Disposition': `attachment; filename="${safeName}"`,
    'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, no-store', 'Content-Security-Policy': "default-src 'none'; sandbox",
  } });
}
