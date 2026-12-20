// EXPERIMENTAL, SANDBOX ONLY. Parses the human-oriented text that the Growth Suite MCP currently returns.
// Not approved for production: formatted text is inherently injectable by record content (names, values) and the
// format is unversioned. Every ambiguity throws (fail closed); nothing is inferred, defaulted or repaired.
// Replace with a structured transport as soon as one exists; callers only see RawNativeRecord / RawPage.
import { NativeParseError, type ObjectConfig, type RawNativeRecord, type RawPage } from './types.ts';

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_TEXT = 1_000_000;
const SEP = ' · ';                                   // U+00B7 with spaces: the ONLY list delimiter
const KEY_RE = /^[a-z][a-z0-9_]{0,63}$/;
// C0/C1 controls (except \n), line/paragraph separators, bidi overrides/isolates, BOM: never legitimate in this output.
// eslint-disable-next-line no-control-regex
const BAD_CHARS = /[\u0000-\u0009\u000B-\u001F\u007F-\u009F\u2028\u2029\u202A-\u202E\u2066-\u2069\uFEFF]/;

function safeText(text: unknown): string {
  if (typeof text !== 'string') throw new NativeParseError('unexpected_format', 'not a string');
  if (text.length > MAX_TEXT) throw new NativeParseError('too_large');
  if (BAD_CHARS.test(text)) throw new NativeParseError('control_chars');
  return text;
}
const noEdgeSpace = (v: string, where: string) => { if (v !== v.trim() || v === '') throw new NativeParseError('ambiguous_delimiter', `${where}: empty or padded value`); return v; };
const uuid = (v: string, where: string) => { if (!UUID_RE.test(v)) throw new NativeParseError('bad_uuid', where); return v.toLowerCase(); };
function splitStage(seg: string): { pipeline: string; stage: string } {
  const p = seg.split(' > ');
  if (p.length !== 2 || !p[0] || !p[1]) throw new NativeParseError('ambiguous_delimiter', 'pipeline > stage');
  return { pipeline: noEdgeSpace(p[0], 'pipeline'), stage: noEdgeSpace(p[1], 'stage') };
}
function orderIndex(o: ObjectConfig) { return new Map(o.fieldKeys.map((k, i) => [k, i])); }

/** An `Error:` response is a remote refusal. Its "Fix:" advice is NEVER followed automatically. */
export function assertNotRemoteError(text: string) {
  if (text.startsWith('Error:')) throw new NativeParseError('remote_error', text.replace(/\s+/g, ' ').replace(/Fix:.*/, '').trim());
}

// ---------------------------------------------------------------------------------------------------- list
function parseListLine(line: string, o: ObjectConfig): RawNativeRecord {
  const segs = line.slice(4).split(SEP);                       // after "  - "
  if (segs.length < 3) throw new NativeParseError('bad_line', 'too few segments (delimiter in name?)');
  const last = segs[segs.length - 1].match(/^id: (\S+)$/);
  if (!last) throw new NativeParseError('bad_line', 'missing id');
  const id = uuid(last[1], 'list id');
  const name = noEdgeSpace(segs[0], 'name');
  const { pipeline, stage } = splitStage(segs[1]);             // a name containing " · " shifts this and fails here
  const idx = orderIndex(o); const fields: Record<string, string> = {}; let prev = -1; let contactSeen = false;
  for (const seg of segs.slice(2, -1)) {
    const m = seg.match(/^([a-z][a-z0-9_]*): ([\s\S]+)$/);
    if (!m) throw new NativeParseError('ambiguous_delimiter', 'segment is not key: value');
    const [, key, val] = m;
    noEdgeSpace(val, key);
    if (key === 'contact') { if (contactSeen || Object.keys(fields).length) throw new NativeParseError('duplicate_field', 'contact'); contactSeen = true; continue; }  // contact NAME is dropped (PII; ids come from detail)
    if (!KEY_RE.test(key) || !idx.has(key)) throw new NativeParseError('unexpected_field', key);
    if (key in fields) throw new NativeParseError('duplicate_field', key);
    const i = idx.get(key)!; if (i <= prev) throw new NativeParseError('field_order', key); prev = i;
    fields[key] = val;
  }
  return { objectKey: o.objectKey, id, name, pipeline, stage, fields, contactIds: [], completeness: 'summary' };
}

export function parseListText(raw: unknown, o: ObjectConfig, opts: { continuation: boolean; limit?: number }): RawPage {
  const text = safeText(raw); assertNotRemoteError(text);
  const lines = text.split('\n');
  const head = lines[0]; let shown: number | null = null; let total: number | null = null; let kind: 'A' | 'B' | 'C';
  const a = head.match(/^(.*): showing (\d+) of (\d+) that match\.$/);
  if (a) { if (a[1] !== o.pluralLabel) throw new NativeParseError('wrong_object_type', 'header label'); kind = 'A'; shown = +a[2]; total = +a[3]; }
  else if (head === `No ${o.pluralLabel} match that filter.`) kind = 'B';
  // OBSERVED QUIRK: continuation pages (cursor supplied) are headed "This account has no X yet." while still listing records.
  else if (head === `This account has no ${o.pluralLabel} yet.`) kind = 'C';
  else throw new NativeParseError('unexpected_format', 'header');
  const records: RawNativeRecord[] = []; let i = 1;
  while (i < lines.length && lines[i].startsWith('  - ')) records.push(parseListLine(lines[i++], o));
  let nextCursor: string | null = null;
  while (i < lines.length && lines[i] === '') i++;
  if (i < lines.length && lines[i].startsWith('More rows:')) {
    const m = lines[i].match(/^More rows: resend the SAME call adding "cursor": "([A-Za-z0-9+/_=-]{8,4096})"\.$/);
    if (!m) throw new NativeParseError('bad_cursor'); nextCursor = m[1]; i++;
  }
  while (i < lines.length && lines[i] === '') i++;
  if (i < lines.length) {                                         // only the advisory "Next steps" block may follow; it is never executed
    if (lines[i] !== 'Next steps:') throw new NativeParseError('unexpected_format', 'trailing content');
    for (i++; i < lines.length; i++) if (lines[i] !== '' && !/^ {2}\d+\. /.test(lines[i])) throw new NativeParseError('unexpected_format', 'next steps block');
  }
  if (kind === 'A') {
    if (records.length !== shown) throw new NativeParseError('count_mismatch', `lines=${records.length} header=${shown}`);
    if (total! < shown!) throw new NativeParseError('count_mismatch', 'total < shown');
    if (shown! < total! && !nextCursor) throw new NativeParseError('bad_cursor', 'more rows reported without cursor');
    if (shown === total && nextCursor) throw new NativeParseError('bad_cursor', 'cursor on a complete result');
    if (opts.continuation) throw new NativeParseError('unexpected_format', 'continuation page carried a first-page header');
  } else if (kind === 'B') {
    if (records.length || nextCursor) throw new NativeParseError('count_mismatch', 'records after an empty header');
  } else {
    // "no X yet" with records is legal ONLY on a continuation page; on a first page it contradicts itself.
    if (records.length && !opts.continuation) throw new NativeParseError('count_mismatch', 'records under an empty-account header on a first page');
    if (!records.length && nextCursor) throw new NativeParseError('bad_cursor', 'cursor without records');
  }
  if (opts.limit !== undefined && records.length > opts.limit) throw new NativeParseError('count_mismatch', 'more records than limit');
  const seen = new Set<string>(); for (const r of records) { if (seen.has(r.id)) throw new NativeParseError('duplicate_field', 'duplicate id on page'); seen.add(r.id); }
  return { records, nextCursor, reportedTotal: kind === 'A' ? total : null };
}

// -------------------------------------------------------------------------------------------------- detail
function parseContacts(s: string): string[] {
  // "NAME (uuid) · primary, NAME (uuid)" -- names may contain anything, so require the whole string to be covered.
  const re = /(?:^|, )(.+?) \(([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\)(?: · primary)?(?=, |$)/gi;
  const ids: string[] = []; let covered = 0; let m: RegExpExecArray | null;
  while ((m = re.exec(s))) { ids.push(m[2].toLowerCase()); covered += m[0].length; }
  if (!ids.length || covered !== s.length) throw new NativeParseError('ambiguous_delimiter', 'contacts line');
  if (new Set(ids).size !== ids.length) throw new NativeParseError('duplicate_field', 'contact id');
  return ids;
}
function parseFieldLine(line: string, o: ObjectConfig): [string, string] {
  const body = line.slice(6);                                    // after "    - "
  const allowed = new Set(o.fieldKeys); const cands: Array<{ key: string; at: number; len: number }> = [];
  const re = / \(([a-z][a-z0-9_]*)\): /g; let m: RegExpExecArray | null;
  while ((m = re.exec(body))) { if (allowed.has(m[1])) cands.push({ key: m[1], at: m.index, len: m[0].length }); re.lastIndex = m.index + 1; }
  if (cands.length === 0) throw new NativeParseError('unexpected_field', 'no expected key on field line');
  if (cands.length > 1) throw new NativeParseError('ambiguous_delimiter', 'several candidate keys on one line');
  const c = cands[0]; return [c.key, noEdgeSpace(body.slice(c.at + c.len), c.key)];
}

export function parseDetailText(raw: unknown, o: ObjectConfig, opts: { expectId: string }): RawNativeRecord {
  const text = safeText(raw); assertNotRemoteError(text);
  const lines = text.split('\n'); const idx = orderIndex(o);
  const pre = `${o.singularLabel}: `;
  if (!lines[0].startsWith(pre)) throw new NativeParseError('wrong_object_type', 'detail header');
  const name = noEdgeSpace(lines[0].slice(pre.length), 'name');
  let i = 1; const want = (re: RegExp, what: string) => { const m = lines[i]?.match(re); if (!m) throw new NativeParseError('unexpected_format', what); i++; return m; };
  const { pipeline, stage } = splitStage(want(/^ {2}stage: (.+)$/, 'stage line')[1]);
  want(/^ {2}priority: (.+) · starred: (yes|no)$/, 'priority line');
  let contactIds: string[] = [];
  if (lines[i]?.startsWith('  contacts: ')) { contactIds = parseContacts(lines[i].slice(12)); i++; }
  if (lines[i] !== '  fields:') throw new NativeParseError('unexpected_format', 'fields section'); i++;
  const fields: Record<string, string> = {}; let prev = -1;
  while (i < lines.length && lines[i].startsWith('    - ')) {
    const [k, v] = parseFieldLine(lines[i], o);
    if (k in fields) throw new NativeParseError('duplicate_field', k);
    const n = idx.get(k)!; if (n <= prev) throw new NativeParseError('field_order', k); prev = n;
    fields[k] = v; i++;
  }
  if (lines[i] !== undefined && !/^ {2}(history \(newest first\):|id: )/.test(lines[i]))
    throw new NativeParseError('multiline_value_unsupported', 'unrecognised line inside fields (multiline value or format change)');
  if (lines[i] === '  history (newest first):') {                // history is parsed for shape only; never trusted or used for sync
    i++; while (i < lines.length && (/^ {4}- \S+ \S+ UTC · /.test(lines[i]) || /^ {4}and \d+ older$/.test(lines[i]) || /^ {4}- .*\bUTC\b/.test(lines[i]))) i++;
  }
  const idm = want(/^ {2}id: (\S+) \(pass this as record to update_custom_objects or delete_custom_objects\)$/, 'id line');
  const id = uuid(idm[1], 'detail id');
  if (id !== opts.expectId.toLowerCase()) throw new NativeParseError('id_mismatch', 'detail id differs from requested id');
  while (i < lines.length && lines[i] === '') i++;
  if (i < lines.length) {
    if (lines[i] !== 'Next steps:') throw new NativeParseError('unexpected_format', 'trailing content');
    for (i++; i < lines.length; i++) if (lines[i] !== '' && !/^ {2}\d+\. /.test(lines[i])) throw new NativeParseError('unexpected_format', 'next steps block');
  }
  return { objectKey: o.objectKey, id, name, pipeline, stage, fields, contactIds, completeness: 'detail' };
}
