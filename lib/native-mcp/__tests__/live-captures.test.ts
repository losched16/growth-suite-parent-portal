// OFFLINE check of the parser against REAL sandbox responses captured by poc/mcp-readonly (gitignored out/ folder).
// Skipped when the captures are absent (CI, fresh clones). Makes no network calls and needs no credentials.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { parseDetailText, parseListText } from '../text-parser.ts';
import { OBJECTS } from './support.ts';

const dir = new URL('../../../poc/mcp-readonly/out/', import.meta.url);
const files = existsSync(dir) ? readdirSync(dir).filter((f) => f.startsWith('call.')) : [];
const text = (f: string) => JSON.parse(readFileSync(new URL(f, dir), 'utf8')).content[0].text as string;
const present = files.length > 0;

test('live captures: every real list and detail response parses (sandbox)', { skip: !present && 'no captures present' }, () => {
  let lists = 0, details = 0;
  for (const f of files) {
    const t = text(f);
    const o = Object.values(OBJECTS).find((x) => t.startsWith(x.pluralLabel) || t.startsWith(x.singularLabel));
    if (!o) continue;
    if (f.startsWith('call.list')) { const p = parseListText(t, o, { continuation: false }); assert.ok(p.records.length > 0); lists++; }
    else { const id = t.match(/ {2}id: (\S+) \(pass/)![1]; const r = parseDetailText(t, o, { expectId: id }); assert.equal(r.id, id); assert.ok(Object.keys(r.fields).length > 0); details++; }
  }
  assert.ok(lists > 0 && details > 0, `parsed ${lists} lists, ${details} details`);
});
