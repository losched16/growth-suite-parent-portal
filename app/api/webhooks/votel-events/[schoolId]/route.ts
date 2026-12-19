// POST /api/webhooks/votel-events/{schoolId} — signed Votel event intake (Milestone 1, STAGING ONLY).
// Dark by default: returns 404 unless GS_ENVIRONMENT=staging AND VOTEL_EVENTS_ENABLED=true.
// School is taken from the path and bound to that school's signing secret; the payload cannot choose it.
import { handleVotelEvent } from '@/lib/votel-events/ingest';
import { SIGNATURE_HEADER, SECRET_REF_RE } from '@/lib/votel-events/signing';
import { pgEventStore } from '@/lib/votel-events/pg-store';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const notFound = () => Response.json({ ok: false, error: 'not_found' }, { status: 404 });

export async function POST(req: Request, ctx: { params: Promise<{ schoolId: string }> }) {
  if (process.env.GS_ENVIRONMENT !== 'staging' || process.env.VOTEL_EVENTS_ENABLED !== 'true') return notFound();
  const { schoolId } = await ctx.params;
  const len = Number(req.headers.get('content-length') ?? '0');
  if (len > 64 * 1024) return Response.json({ ok: false, error: 'payload_too_large' }, { status: 413 });
  const rawBody = await req.text();
  const r = await handleVotelEvent(
    { schoolId, rawBody, contentType: req.headers.get('content-type'), signature: req.headers.get(SIGNATURE_HEADER), nowSec: Math.floor(Date.now() / 1000) },
    { store: pgEventStore, resolveSecret: (ref) => (SECRET_REF_RE.test(ref) ? process.env[ref] : undefined) },
  );
  return Response.json(r.body, { status: r.status });
}
