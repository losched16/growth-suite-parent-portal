// GET /api/cron/votel-reconcile — settles Votel sync for submissions that are
// pending / failed / unverified / stuck in flight (see lib/votel/sync.ts).
//
// NOT registered in vercel.json: nothing schedules it until a human adds it
// after the staging proof. Fail-closed on CRON_SECRET (stricter than the older
// cron routes: no secret => 401 in every environment). Off unless
// VOTEL_PORTAL_POC=true and not production.

import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { createServerVotelClient, votelPortalEnabled } from '@/lib/votel/server';
import { pgMappingRepo, pgSubmissionRepo } from '@/lib/votel/pg-repo';
import { reconcileDue } from '@/lib/votel/sync';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 120;

export async function GET(request: NextRequest) {
  if (!votelPortalEnabled()) return new NextResponse('Not found', { status: 404 });
  // Staging sets ONLY VOTEL_RECONCILE_SECRET (CRON_SECRET is forbidden there, so no scheduled job can ever authenticate);
  // the reconciler is then run by hand: curl -H "Authorization: Bearer $VOTEL_RECONCILE_SECRET" <staging-url>/api/cron/votel-reconcile
  const secret = process.env.VOTEL_RECONCILE_SECRET || process.env.CRON_SECRET;
  if (!secret || request.headers.get('authorization') !== `Bearer ${secret}`) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  }
  const results = await reconcileDue({ mapping: pgMappingRepo, subs: pgSubmissionRepo, votel: createServerVotelClient() }, 25);
  // Counts only — no ids of contacts, no error bodies.
  const tally: Record<string, number> = {};
  for (const r of results) tally[r.status] = (tally[r.status] ?? 0) + 1;
  return NextResponse.json({ processed: results.length, tally });
}
