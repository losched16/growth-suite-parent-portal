// Single-use, server-signed form token issued when a form is OPENED and required when it is SUBMITTED.
// Binds: assignment, guardian, pinned native form ref + version + schema hash, and the attempt baseline. The browser can never choose
// the form, its version or whose submission this is. The nonce is the idempotency key (unique per assignment in the DB), so a replayed
// POST cannot create a second submission. Stateless apart from the nonce stored with the winning submission.
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';

export interface FormTokenClaims { a: string; g: string; f: string; v: string; h: string; b: number; n: string; e: number }
const b64 = (s: string) => Buffer.from(s).toString('base64url');
const mac = (secret: string, body: string) => createHmac('sha256', secret).update(body).digest('base64url');

export function issueFormToken(secret: string, c: Omit<FormTokenClaims, 'n' | 'e'>, nowMs: number, ttlMs = 2 * 3600_000): string {
  const body = b64(JSON.stringify({ ...c, n: randomUUID(), e: nowMs + ttlMs }));
  return `${body}.${mac(secret, body)}`;
}
export type TokenCheck = { ok: true; claims: FormTokenClaims } | { ok: false; error: 'bad_token' | 'token_expired' };
export function verifyFormToken(secret: string, token: unknown, nowMs: number): TokenCheck {
  if (typeof token !== 'string' || token.length > 2000) return { ok: false, error: 'bad_token' };
  const [body, sig] = token.split('.'); if (!body || !sig) return { ok: false, error: 'bad_token' };
  const a = Buffer.from(sig), b = Buffer.from(mac(secret, body));
  if (a.length !== b.length || !timingSafeEqual(a, b)) return { ok: false, error: 'bad_token' };
  let c: FormTokenClaims; try { c = JSON.parse(Buffer.from(body, 'base64url').toString()); } catch { return { ok: false, error: 'bad_token' }; }
  if (typeof c.n !== 'string' || typeof c.e !== 'number' || typeof c.a !== 'string') return { ok: false, error: 'bad_token' };
  return c.e < nowMs ? { ok: false, error: 'token_expired' } : { ok: true, claims: c };
}
