// Staging safety guard. Active ONLY when GS_ENVIRONMENT === 'staging'.
// Called once at server start (instrumentation.ts): an unsafe staging configuration makes the server refuse to boot,
// instead of quietly sending email, charging cards, syncing a real school from GoHighLevel, or touching production data.
// It adds NO behaviour to production or local dev (returns immediately unless GS_ENVIRONMENT=staging).
// Pure function over an env map: unit-tested without a server. Messages name variables, never values.

export type StagingApp = 'portal' | 'dashboards';
type Env = Record<string, string | undefined>;

/** Credentials/switches that must be ABSENT in staging: they would reach real people, money or real CRM data. */
export const STAGING_FORBIDDEN_VARS: readonly string[] = [
  'RESEND_API_KEY',                                      // no email
  'STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET', 'STRIPE_CONNECT_WEBHOOK_SECRET', 'STRIPE_CLIENT_ID',   // no payments
  'GHL_PIT', 'GHL_LOCATION_ID', 'GHL_WEBHOOK_SECRET', 'GHL_WEBHOOK_SECRET_PREVIOUS', 'GHL_ENROLL_TOKEN', 'GHL_LOGIN_SECRET',   // no legacy GHL sync / webhooks
  'PARENT_DEMO_BYPASS', 'DEV_AUTH_BYPASS',               // no auth bypasses
  'CRON_SECRET',                                         // cron routes fail closed without it (no scheduled jobs)
];

const hostOf = (u: string | undefined): string | null => { try { return u ? new URL(u).hostname : null; } catch { return null; } };

export function stagingViolations(env: Env, _app: StagingApp): string[] {
  if (env.GS_ENVIRONMENT !== 'staging') return [];
  const v: string[] = [];
  if (env.VERCEL_ENV === 'production') v.push('VERCEL_ENV=production: a staging build must not be a production deployment');
  const allow = (env.STAGING_DB_HOST_ALLOWLIST ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  if (allow.length === 0) v.push('STAGING_DB_HOST_ALLOWLIST must list the isolated staging database host(s)');
  const dbHost = hostOf(env.DATABASE_URL);
  if (!env.DATABASE_URL) v.push('DATABASE_URL is not set');
  else if (!dbHost) v.push('DATABASE_URL is not a valid URL');
  else if (!allow.includes(dbHost)) v.push('DATABASE_URL host is not in STAGING_DB_HOST_ALLOWLIST (refusing to connect to an unlisted database)');
  for (const k of STAGING_FORBIDDEN_VARS) if (env[k]) v.push(`${k} must not be set in staging`);
  if ((env.STRIPE_SECRET_KEY ?? '').startsWith('sk_live')) v.push('a live Stripe key is present');
  if (env.VOTEL_WRITES_ENABLED === 'true') {
    if (!(env.VOTEL_WRITE_ALLOWLIST ?? '').trim()) v.push('VOTEL_WRITES_ENABLED=true requires VOTEL_WRITE_ALLOWLIST (sandbox contact ids)');
    if (env.VOTEL_SANDBOX_ACK !== 'sandbox-only') v.push('VOTEL_WRITES_ENABLED=true requires VOTEL_SANDBOX_ACK=sandbox-only');
  }
  const base = env.VOTEL_API_BASE;
  if (base && !/^https:\/\/app\.votel\.ai\/api\/?$/.test(base) && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/.test(base)) v.push('VOTEL_API_BASE must be the Votel API or a local mock');
  if (env.VOTEL_FORMS_ADMIN_ENABLED === 'true' && !env.VOTEL_PORTAL_POC) { /* allowed: dashboards-only flag */ }
  return v;
}

export function assertStagingSafe(env: Env = process.env, app: StagingApp = 'portal'): void {
  const v = stagingViolations(env, app);
  if (v.length) throw new Error(`Unsafe staging configuration — refusing to start:\n - ${v.join('\n - ')}`);
}
