import test from 'node:test';
import assert from 'node:assert/strict';
import { stagingViolations, assertStagingSafe, STAGING_FORBIDDEN_VARS } from '../../staging-guard.ts';

const good = { GS_ENVIRONMENT: 'staging', STAGING_DB_HOST_ALLOWLIST: 'db.stg.example.invalid', DATABASE_URL: 'postgres://u:p@db.stg.example.invalid:6543/postgres', VOTEL_API_KEY: 'k' };

test('inactive outside staging: production/local behaviour is untouched', () => {
  assert.deepEqual(stagingViolations({ DATABASE_URL: 'postgres://u:p@prod.example/x', RESEND_API_KEY: 'x', STRIPE_SECRET_KEY: 'sk_live_x' }, 'portal'), []);
  assert.doesNotThrow(() => assertStagingSafe({}, 'dashboards'));
});
test('a clean staging config passes', () => { assert.deepEqual(stagingViolations(good, 'portal'), []); });
test('refuses an unlisted / missing / malformed database', () => {
  assert.ok(stagingViolations({ ...good, DATABASE_URL: 'postgres://u:p@aws-0.pooler.supabase.com:6543/postgres' }, 'portal').some((m) => /not in STAGING_DB_HOST_ALLOWLIST/.test(m)));
  assert.ok(stagingViolations({ ...good, STAGING_DB_HOST_ALLOWLIST: '' }, 'portal').some((m) => /ALLOWLIST must list/.test(m)));
  assert.ok(stagingViolations({ ...good, DATABASE_URL: undefined }, 'portal').length > 0);
  assert.ok(stagingViolations({ ...good, DATABASE_URL: 'nonsense' }, 'portal').length > 0);
});
test('every email/payment/GHL/bypass/cron variable is refused, naming the variable but never its value', () => {
  for (const k of STAGING_FORBIDDEN_VARS) {
    const v = stagingViolations({ ...good, [k]: 'SECRET-VALUE-123' }, 'dashboards');
    assert.ok(v.some((m) => m.includes(k)), k);
    assert.ok(!v.join(' ').includes('SECRET-VALUE-123'), `${k}: value must not leak`);
  }
});
test('production deployment flag is refused', () => { assert.ok(stagingViolations({ ...good, VERCEL_ENV: 'production' }, 'portal').length > 0); });
test('Votel writes need an explicit sandbox allowlist AND acknowledgement; off by default', () => {
  assert.deepEqual(stagingViolations({ ...good, VOTEL_WRITES_ENABLED: 'false' }, 'portal'), []);
  assert.equal(stagingViolations({ ...good, VOTEL_WRITES_ENABLED: 'true' }, 'portal').length, 2);
  assert.deepEqual(stagingViolations({ ...good, VOTEL_WRITES_ENABLED: 'true', VOTEL_WRITE_ALLOWLIST: 'a-b', VOTEL_SANDBOX_ACK: 'sandbox-only' }, 'portal'), []);
});
test('VOTEL_API_BASE must be Votel or a local mock', () => {
  assert.deepEqual(stagingViolations({ ...good, VOTEL_API_BASE: 'https://app.votel.ai/api' }, 'portal'), []);
  assert.deepEqual(stagingViolations({ ...good, VOTEL_API_BASE: 'http://127.0.0.1:4010/api' }, 'portal'), []);
  assert.equal(stagingViolations({ ...good, VOTEL_API_BASE: 'https://evil.example/api' }, 'portal').length, 1);
});
test('assertStagingSafe throws and lists violations', () => { assert.throws(() => assertStagingSafe({ ...good, RESEND_API_KEY: 'x' }, 'portal'), /RESEND_API_KEY must not be set/); });
