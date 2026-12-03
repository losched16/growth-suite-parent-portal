// Runs once per server start. Only does anything when GS_ENVIRONMENT=staging (see lib/staging-guard.ts).
export async function register() {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  const { assertStagingSafe } = await import('./lib/staging-guard');
  assertStagingSafe(process.env, 'portal');
}
