// Server-only wiring: env flags + client factory. Kept separate so the pure
// modules stay importable by plain `node --test`.
//
// Safety defaults:
//  - The whole Votel parent-portal path is OFF unless VOTEL_PORTAL_POC === 'true'
//    AND the deployment is not production (VERCEL_ENV !== 'production').
//  - Writes are OFF unless VOTEL_WRITES_ENABLED === 'true'.
//  - When VOTEL_WRITE_ALLOWLIST (comma-separated contact UUIDs) is set, writes can
//    only target those contacts (used to confine the sandbox live test to Sarah).

import { VotelClient } from './client.ts';

export function votelPortalEnabled(): boolean {
  if (process.env.VERCEL_ENV === 'production') return false;
  return process.env.VOTEL_PORTAL_POC === 'true';
}

export function createServerVotelClient(): VotelClient {
  const apiKey = process.env.VOTEL_API_KEY;
  if (!apiKey) throw new Error('VOTEL_API_KEY is not set');
  const allow = (process.env.VOTEL_WRITE_ALLOWLIST ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  return new VotelClient({
    apiKey,
    baseUrl: process.env.VOTEL_API_BASE,
    writesEnabled: process.env.VOTEL_WRITES_ENABLED === 'true',
    writeAllowlist: allow.length ? new Set(allow) : undefined,
  });
}
