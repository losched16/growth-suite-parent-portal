// POST /api/portal/dismiss-card — a parent hides (or restores) a persistent card on the Home page,
// e.g. the "Setting up tuition payments" (FACTS) card. Family-wide: one parent dismissing hides it
// for the household. Only whitelisted card keys; nothing else on the page is affected.
//
//   fields: card_key = facts_setup, action = dismiss (default) | restore

import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { query } from '@/lib/db';
import { readSessionFresh } from '@/lib/identity';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const CARD_KEYS = new Set(['facts_setup']);

export async function POST(request: NextRequest) {
  const session = await readSessionFresh();
  if (!session) return NextResponse.json({ error: 'unauthorized' }, { status: 401 });

  const fd = await request.formData().catch(() => null);
  const key = String(fd?.get('card_key') ?? '').trim();
  const action = String(fd?.get('action') ?? 'dismiss').trim();
  if (!CARD_KEYS.has(key)) return NextResponse.json({ error: 'invalid_card' }, { status: 400 });

  if (action === 'restore') {
    await query(`DELETE FROM portal_card_dismissals WHERE family_id = $1 AND card_key = $2`, [session.family_id, key]);
  } else {
    await query(
      `INSERT INTO portal_card_dismissals (school_id, family_id, card_key, parent_id)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (family_id, card_key) DO NOTHING`,
      [session.school_id, session.family_id, key, session.parent_id],
    );
  }
  return NextResponse.redirect(new URL('/home', request.url), 303);
}
