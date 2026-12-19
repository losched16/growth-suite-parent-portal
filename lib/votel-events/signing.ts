// Inbound webhook authentication. The portal OWNS the secret; Votel's workflow webhook step only carries a header.
//
//   X-GS-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 over `${t}.${rawBody}`>
//
// * Raw body bytes are signed (never a re-serialised object), so key reordering can't be exploited.
// * Timestamp tolerance bounds replay of a captured request; duplicates inside the window are caught by event-id
//   idempotency in the inbox, not here.
// * Rotation: the endpoint may hold a current and a previous secret; either verifies.
// * Constant-time comparison. Secrets are referenced by env-var NAME in the DB (never stored in it).
import { createHmac, timingSafeEqual } from 'node:crypto';

export const SIGNATURE_HEADER = 'x-gs-signature';
export const TOLERANCE_SECONDS = 300;
export const SECRET_REF_RE = /^VOTEL_EVENT_SECRET_[A-Z0-9_]{1,60}$/;

export type SigResult = { ok: true } | { ok: false; reason: 'missing' | 'malformed' | 'stale_timestamp' | 'bad_signature' | 'no_secret' };

export function sign(secret: string, t: number, rawBody: string): string {
  return `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex')}`;
}

export function verifySignature(header: string | null | undefined, rawBody: string, secrets: readonly string[], nowSec: number): SigResult {
  if (!header) return { ok: false, reason: 'missing' };
  const usable = secrets.filter((s) => typeof s === 'string' && s.length >= 16);
  if (usable.length === 0) return { ok: false, reason: 'no_secret' };
  const m = /^t=(\d{9,12}),v1=([0-9a-f]{64})$/.exec(header.trim());
  if (!m) return { ok: false, reason: 'malformed' };
  const t = Number(m[1]);
  if (Math.abs(nowSec - t) > TOLERANCE_SECONDS) return { ok: false, reason: 'stale_timestamp' };
  const given = Buffer.from(m[2], 'hex');
  let match = false;
  for (const s of usable) {
    const expected = createHmac('sha256', s).update(`${t}.${rawBody}`).digest();
    if (expected.length === given.length && timingSafeEqual(expected, given)) match = true;   // no early exit: constant work per secret
  }
  return match ? { ok: true } : { ok: false, reason: 'bad_signature' };
}
