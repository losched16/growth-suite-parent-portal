// READ-ONLY MCP connectivity PoC. Isolated: no imports from the app, never deployed, no writes.
//   node run.mjs discover                      connect, record handshake, tools/list, (safe) context call
//   node run.mjs call <tool> '<json-args>'     call ONE allowlisted read-only tool; prints a sanitized response shape
// Credentials: GROWTH_SUITE_MCP_URL, GROWTH_SUITE_MCP_API_KEY (env only; never printed, logged or written).
// Auth: Authorization: Bearer <key> -- the exact header the vendor-published mycrm-mcp 2.0.1 proxy sends.
// ONE attempt only: no OAuth provider is configured, so a 401 fails fast and is NOT retried.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { mkdirSync, writeFileSync } from 'node:fs';

const READ_ONLY_ALLOWLIST = new Set(['get_custom_objects_context', 'list_custom_objects', 'get_custom_object']);
const WRITE_LIKE = /(create|update|delete|remove|link|unlink|move|add|set|send|import|merge|assign|archive|restore|bulk)/i;

const url = process.env.GROWTH_SUITE_MCP_URL;
const key = process.env.GROWTH_SUITE_MCP_API_KEY;
if (!url || !key) { console.error('Missing GROWTH_SUITE_MCP_URL and/or GROWTH_SUITE_MCP_API_KEY (env only).'); process.exit(2); }
const u = new URL(url);
if (u.protocol !== 'https:' || u.hostname !== 'login.mygrowthsuite.com') { console.error('Refusing: URL must be https://login.mygrowthsuite.com/... (sandbox endpoint).'); process.exit(2); }

const scrub = (s) => String(s).split(key).join('[KEY]')
  .replace(/Bearer\s+[A-Za-z0-9._~+\/-]+=*/gi, 'Bearer [REDACTED]')
  .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '[email]').replace(/(?<![\w-])(?:\+\d[\d\s().-]{8,}\d|\(\d{3}\)\s?\d{3}[\s.-]\d{4}|\d{3}[\s.-]\d{3}[\s.-]\d{4})(?![\w-])/g, '[phone]');
const sanitize = (v) => JSON.parse(scrub(JSON.stringify(v)));
mkdirSync('out', { recursive: true });
const save = (name, data) => writeFileSync(`out/${name}`, scrub(JSON.stringify(data, null, 2)), { mode: 0o600 });

async function connect() {
  const transport = new StreamableHTTPClientTransport(u, { requestInit: { headers: { Authorization: `Bearer ${key}`, 'X-MCP-Client': 'gs-readonly-poc' } } });
  const client = new Client({ name: 'gs-readonly-poc', version: '0.0.1' }, { capabilities: {} });
  await client.connect(transport);
  return { client, transport };
}
function classify(e) {
  const m = scrub(e?.message ?? e); const code = e?.code;
  if (code === 401 || /\b401\b|unauthori[sz]ed/i.test(m)) return `AUTH_FAILURE (401): ${m}`;
  if (code === 403 || /\b403\b|forbidden/i.test(m)) return `PERMISSION_FAILURE (403): ${m}`;
  if (/ENOTFOUND|ECONNREFUSED|ETIMEDOUT|fetch failed|network|proxy/i.test(m)) return `TRANSPORT_FAILURE: ${m}`;
  return `OTHER (${code ?? 'n/a'}): ${m}`;
}
function shape(res) {
  return { isError: !!res.isError, hasStructuredContent: res.structuredContent !== undefined,
    contentBlocks: (res.content ?? []).map((c) => ({ type: c.type, jsonParsable: c.type === 'text' ? (() => { try { JSON.parse(c.text); return true; } catch { return false; } })() : null, chars: c.text?.length })),
    meta: res._meta ? Object.keys(res._meta) : [] };
}
async function guardedCall(client, tools, name, args) {
  const t = tools.find((x) => x.name === name);
  if (!t) throw new Error(`Tool not exposed: ${name}`);
  if (!READ_ONLY_ALLOWLIST.has(name) || WRITE_LIKE.test(name)) throw new Error(`Blocked by read-only guard: ${name}`);
  if (t.annotations?.destructiveHint === true || t.annotations?.readOnlyHint === false) throw new Error(`Blocked: tool annotations are not read-only: ${name}`);
  return client.callTool({ name, arguments: args });
}
async function listAll(client) {
  const tools = []; let cursor;
  do { const r = await client.listTools(cursor ? { cursor } : undefined); tools.push(...r.tools); cursor = r.nextCursor; } while (cursor);
  return tools;
}

const [cmd, tool, argJson] = process.argv.slice(2);
let session;
try {
  session = await connect();
  const { client, transport } = session;
  const hs = { protocolVersion: client.getServerVersion ? undefined : undefined, serverInfo: client.getServerVersion(), capabilities: client.getServerCapabilities(), instructionsPresent: !!client.getInstructions(), sessionIdPresent: !!transport.sessionId };
  console.log('A. CONNECT: PASS'); console.log(JSON.stringify(sanitize(hs), null, 2));
  const tools = await listAll(client);
  save('tools.json', tools);
  console.log(`B. TOOLS/LIST: PASS (${tools.length} tools; full schemas in out/tools.json)`);
  if (cmd === 'discover') {
    const wanted = ['get_custom_objects_context','list_custom_objects','get_custom_object','create_custom_objects','update_custom_objects','link_custom_object_contacts','move_custom_object_stage','delete_custom_objects'];
    for (const w of wanted) { const t = tools.find((x) => x.name === w); console.log(`${w}: ${t ? 'EXPOSED' : 'NOT EXPOSED'}${t ? ' annotations=' + JSON.stringify(t.annotations ?? null) + ' outputSchema=' + (t.outputSchema ? 'yes' : 'no') : ''}`); }
    console.log('Other custom-object-ish tools:', tools.map((t) => t.name).filter((n) => /custom_object|object/i.test(n) && !wanted.includes(n)).join(', ') || '(none)');
    console.log('Write-capable tools visible to this key:', tools.filter((t) => WRITE_LIKE.test(t.name)).length, 'of', tools.length);
    const ctx = tools.find((t) => t.name === 'get_custom_objects_context');
    if (ctx && !(ctx.inputSchema?.required?.length)) {
      const r = await guardedCall(client, tools, 'get_custom_objects_context', {}); save('context.raw.json', r);
      console.log('C. CONTEXT call: shape', JSON.stringify(shape(r)));
    } else console.log('C. CONTEXT call: skipped (tool absent or requires arguments; use `call`)');
  } else if (cmd === 'call') {
    const r = await guardedCall(client, tools, tool, argJson ? JSON.parse(argJson) : {});
    save(`call.${tool}.${Date.now()}.json`, r);
    console.log('shape:', JSON.stringify(shape(r)));
  } else if (cmd === 'verify') {
    // verify <tool> '<config json>' -- read-only checks of structure, timestamps, filters, pagination, stability.
    // config: { base:{}, limitKey, cursorKey, nextCursorPath, itemsPath, idPath, updatedPath, createdPath, sinceArgs:{...}, sinceValue }
    const c = JSON.parse(argJson); const get = (o, p) => p.split('.').reduce((a, k) => (a == null ? undefined : a[k]), o);
    const parse = (r) => { if (r.structuredContent !== undefined) return { kind: 'structuredContent', data: r.structuredContent };
      const t = (r.content ?? []).find((b) => b.type === 'text')?.text; try { return { kind: 'json_in_text', data: JSON.parse(t) }; } catch { return { kind: 'formatted_text', data: null }; } };
    const page = async (extra) => { const r = await guardedCall(client, tools, tool, { ...c.base, ...extra }); const p = parse(r);
      if (p.kind === 'formatted_text') throw new Error('FORMATTED_TEXT: response is not JSON; adapter would need brittle text parsing'); return { kind: p.kind, items: get(p.data, c.itemsPath) ?? [], next: get(p.data, c.nextCursorPath) ?? null, raw: p.data }; };
    const walk = async (limit) => { const ids = []; const kinds = new Set(); const items = []; let cur = null; let pages = 0;
      do { const pg = await page({ ...(limit ? { [c.limitKey]: limit } : {}), ...(cur ? { [c.cursorKey]: cur } : {}) }); kinds.add(pg.kind); pages++;
        for (const it of pg.items) { ids.push(get(it, c.idPath)); items.push(it); } cur = pg.next; } while (cur && pages < 200);
      return { ids, items, pages, kinds: [...kinds] }; };
    const full = await walk(null); const l1 = await walk(1); const l2 = await walk(2); const again = await walk(null);
    const uniq = (a) => new Set(a).size; const same = (a, b) => a.length === b.length && [...a].sort().every((x, i) => x === [...b].sort()[i]);
    console.log('response kind:', full.kinds.join(','));
    console.log(`records: full=${full.ids.length} (unique ${uniq(full.ids)}), limit1 pages=${l1.pages} ids=${l1.ids.length} (unique ${uniq(l1.ids)}), limit2 pages=${l2.pages} ids=${l2.ids.length} (unique ${uniq(l2.ids)})`);
    console.log('PAGINATION limit1 == full set:', same(l1.ids, full.ids), '| limit2 == full set:', same(l2.ids, full.ids), '| duplicates:', l1.ids.length - uniq(l1.ids) + l2.ids.length - uniq(l2.ids));
    console.log('STABLE repeat read:', same(again.ids, full.ids));
    const withTs = (k) => full.items.filter((i) => get(i, k)).length;
    console.log(`TIMESTAMPS in raw list items: created_at ${c.createdPath ? withTs(c.createdPath) : 'n/a'}/${full.items.length}, updated_at ${c.updatedPath ? withTs(c.updatedPath) : 'n/a'}/${full.items.length}`);
    if (c.sinceArgs && c.updatedPath) {
      const f = await walk(null).then(async () => { const ids = []; let cur = null, n = 0; do { const pg = await page({ ...c.sinceArgs, ...(cur ? { [c.cursorKey]: cur } : {}) }); pg.items.forEach((i) => ids.push(get(i, c.idPath))); cur = pg.next; n++; } while (cur && n < 200); return ids; });
      const expected = full.items.filter((i) => get(i, c.updatedPath) && get(i, c.updatedPath) > c.sinceValue).map((i) => get(i, c.idPath));
      console.log('FILTER parity (server filter vs local filter on raw updated_at):', same(f, expected), `server=${f.length} local=${expected.length}`);
    } else console.log('FILTER parity: NOT RUN (needs sinceArgs and updatedPath; timestamps may be absent from list output)');
    save('verify.summary.json', { kinds: full.kinds, counts: { full: full.ids.length, l1: l1.ids.length, l2: l2.ids.length } });
  } else { console.error('Usage: discover | call <tool> <json>'); process.exitCode = 2; }
} catch (e) { console.error(classify(e)); process.exitCode = 1; }
finally { try { await session?.transport?.terminateSession?.(); } catch {} try { await session?.client?.close(); } catch {} }
