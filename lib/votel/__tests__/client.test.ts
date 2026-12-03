import test from 'node:test';
import assert from 'node:assert/strict';
import { VotelClient, VotelApiError, VotelWriteBlockedError, buildLeadWrite } from '../client.ts';

const KEY = 'sk_super_secret_value_123';
const CID = '8369e2c4-4f66-41c4-8f0f-98684d69815f';
const res = (status: number, body: unknown = {}, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers });

function mk(handler: (url: string, init: RequestInit) => Response | Promise<Response>, extra = {}) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const sleeps: number[] = [];
  const client = new VotelClient({
    apiKey: KEY, sleep: async (ms) => { sleeps.push(ms); },
    fetchImpl: (async (url: string, init: RequestInit) => { calls.push({ url, init }); return handler(url, init); }) as typeof fetch,
    ...extra,
  });
  return { client, calls, sleeps };
}

test('key travels only in the X-API-Key header', async () => {
  const { client, calls } = mk(() => res(200, { id: CID, custom_fields: {} }));
  await client.getLead(CID);
  assert.equal((calls[0].init.headers as Record<string, string>)['X-API-Key'], KEY);
  assert.ok(!calls[0].url.includes(KEY));
  assert.ok(!JSON.stringify(client).includes(KEY), 'toJSON must hide the key');
});

test('errors never contain the key or the response body', async () => {
  const { client } = mk(() => res(500, { detail: 'leaks parent@example.invalid ' + KEY }), { maxReadRetries: 0 });
  await assert.rejects(() => client.getLead(CID), (e: Error) => {
    assert.ok(e instanceof VotelApiError);
    assert.ok(!e.message.includes(KEY)); assert.ok(!e.message.includes('example.invalid'));
    assert.match(e.message, /GET .* 500/);
    return true;
  });
});

test('reads retry on 429 honouring Retry-After, and on 5xx with backoff; not on 404', async () => {
  let n = 0;
  const a = mk(() => (++n === 1 ? res(429, {}, { 'retry-after': '2' }) : res(200, { id: CID, custom_fields: {} })));
  await a.client.getLead(CID);
  assert.equal(a.calls.length, 2); assert.deepEqual(a.sleeps, [2000]);

  const b = mk(() => res(404));
  await assert.rejects(() => b.client.getLead(CID));
  assert.equal(b.calls.length, 1);

  const c = mk(() => res(503), { maxReadRetries: 2 });
  await assert.rejects(() => c.client.getLead(CID));
  assert.equal(c.calls.length, 3); assert.deepEqual(c.sleeps, [250, 500]);
});

test('non-UUID ids are rejected before any request (no path injection)', async () => {
  const { client, calls } = mk(() => res(200));
  await assert.rejects(() => client.getLead('../../settings/api-keys'));
  await assert.rejects(() => client.getForm('x'));
  assert.equal(calls.length, 0);
});

test('writes are disabled by default, allowlist-gated, and never retried', async () => {
  const off = mk(() => res(200));
  await assert.rejects(() => off.client.writeLeadCustomFields(CID, { custom_x: '1' }), VotelWriteBlockedError);
  assert.equal(off.calls.length, 0);

  const gated = mk(() => res(200), { writesEnabled: true, writeAllowlist: new Set([CID]) });
  await assert.rejects(() => gated.client.writeLeadCustomFields('11111111-1111-4111-8111-111111111111', { custom_x: '1' }), VotelWriteBlockedError);
  assert.equal(gated.calls.length, 0);
  await assert.rejects(() => gated.client.writeLeadCustomFields(CID, {}), VotelWriteBlockedError);

  const flaky = mk(() => res(500), { writesEnabled: true });
  await assert.rejects(() => flaky.client.writeLeadCustomFields(CID, { custom_x: '1' }), (e: VotelApiError) => e.retryable === true);
  assert.equal(flaky.calls.length, 1, 'a write is attempted exactly once');
});

test('write request shape is isolated in one function (UNVERIFIED shape, pinned here)', () => {
  assert.deepEqual(buildLeadWrite(CID, { custom_a: 'b' }), { method: 'PATCH', path: `/leads/${CID}/view`, body: { custom_fields: { custom_a: 'b' } } });
});
