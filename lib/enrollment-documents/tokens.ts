// Short-lived signed tokens for documents. Separate purpose tags ('up' / 'dl') so a form token or upload token can never be replayed as a
// download URL token (or vice versa). Authorization is re-checked on redemption: a token alone never grants access.
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';

export type UploadClaims = { t: 'up'; a: string; g: string; b: number; n: string; e: number };
export type DownloadClaims = { t: 'dl'; v: string; k: 'guardian' | 'staff'; p: string; s: string; e: number; n: string };
type AnyClaims = UploadClaims | DownloadClaims;
const b64 = (s: string) => Buffer.from(s).toString('base64url');
const mac = (secret: string, body: string) => createHmac('sha256', `docs:${secret}`).update(body).digest('base64url');
const sign = (secret: string, c: AnyClaims) => { const body = b64(JSON.stringify(c)); return `${body}.${mac(secret, body)}`; };

export const DOWNLOAD_TTL_MS = 120_000, DOWNLOAD_TTL_MAX_MS = 300_000, UPLOAD_TTL_MS = 3600_000;
export const issueUploadToken = (secret: string, c: { a: string; g: string; b: number }, nowMs: number) => sign(secret, { t: 'up', ...c, n: randomUUID(), e: nowMs + UPLOAD_TTL_MS });
export const issueDownloadToken = (secret: string, c: { v: string; k: 'guardian' | 'staff'; p: string; s: string }, nowMs: number, ttlMs = DOWNLOAD_TTL_MS) =>
  sign(secret, { t: 'dl', ...c, n: randomUUID(), e: nowMs + Math.min(Math.max(ttlMs, 1000), DOWNLOAD_TTL_MAX_MS) });

export type Verified<T> = { ok: true; claims: T } | { ok: false; error: 'bad_token' | 'token_expired' };
export function verifyToken<T extends AnyClaims>(secret: string, token: unknown, want: T['t'], nowMs: number): Verified<T> {
  if (typeof token !== 'string' || token.length > 1500) return { ok: false, error: 'bad_token' };
  const [body, sig] = token.split('.'); if (!body || !sig) return { ok: false, error: 'bad_token' };
  const a = Buffer.from(sig), b = Buffer.from(mac(secret, body));
  if (a.length !== b.length || !timingSafeEqual(a, b)) return { ok: false, error: 'bad_token' };
  let c: AnyClaims; try { c = JSON.parse(Buffer.from(body, 'base64url').toString()); } catch { return { ok: false, error: 'bad_token' }; }
  if (c.t !== want || typeof c.e !== 'number' || typeof c.n !== 'string') return { ok: false, error: 'bad_token' };
  return c.e < nowMs ? { ok: false, error: 'token_expired' } : { ok: true, claims: c as T };
}
