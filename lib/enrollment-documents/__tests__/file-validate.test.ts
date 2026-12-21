// Content validation, safe names, private storage, tokens. MIME type / extension are never sufficient on their own.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HARD_MAX_BYTES, newStorageKey, safeFileName, sniff, validateFile } from '../file-validate.ts';
import { LocalDiskDocumentStore, MemoryDocumentStore } from '../storage.ts';
import { issueDownloadToken, issueUploadToken, verifyToken, type DownloadClaims, type UploadClaims } from '../tokens.ts';
import { syntheticJpeg, syntheticPdf, syntheticPng } from '../testing.ts';
import { foldVersion, isReleasable, type DocumentEvent } from '../types.ts';

const ALL = { allowed: ['pdf', 'png', 'jpeg'] as const, maxBytes: 10 * 1024 * 1024 };
const chk = (name: string, mime: string, bytes: Buffer, p = ALL) => validateFile({ name, declaredMime: mime, bytes }, p as never);
const code = (r: ReturnType<typeof chk>) => (r.ok ? 'ok' : r.reject);

test('well-formed PDF / PNG / JPEG are accepted and typed from their CONTENT', () => {
  for (const [n, m, b, t] of [['a.pdf', 'application/pdf', syntheticPdf(), 'pdf'], ['a.png', 'image/png', syntheticPng(), 'png'], ['a.JPG', 'image/jpeg', syntheticJpeg(), 'jpeg'], ['a.jpeg', 'image/jpg', syntheticJpeg(), 'jpeg'], ['noext', 'application/octet-stream', syntheticPdf(), 'pdf']] as const) {
    const r = chk(n, m, b); assert.equal(r.ok && r.type, t, n);
  }
});
test('MIME and extension alone are NOT enough: renamed executables, HTML, scripts, archives and mismatches are all rejected', () => {
  const exe = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(200, 1)]);
  assert.equal(code(chk('scan.pdf', 'application/pdf', exe)), 'content_unrecognized');
  assert.equal(code(chk('scan.png', 'image/png', Buffer.from('<html><script>alert(1)</script></html>'))), 'content_unrecognized');
  assert.equal(code(chk('scan.pdf', 'application/pdf', Buffer.from('PK\u0003\u0004zipfile'))), 'content_unrecognized');
  assert.equal(code(chk('run.sh', 'application/pdf', Buffer.from('#!/bin/sh\nrm -rf /'))), 'content_unrecognized');
  assert.equal(code(chk('a.pdf', 'application/pdf', syntheticPng())), 'type_mismatch', 'PNG bytes pretending to be a PDF');
  assert.equal(code(chk('a.png', 'image/png', syntheticPdf())), 'type_mismatch');
  assert.equal(code(chk('a.pdf', 'image/png', syntheticPdf())), 'type_mismatch', 'declared MIME disagrees with the content');
  assert.equal(code(chk('a.exe', 'application/pdf', syntheticPdf())), 'type_mismatch', 'extension disagrees with the content');
  assert.equal(code(chk('a.html', 'text/html', syntheticPdf())), 'type_mismatch');
});
test('invalid / hostile CONTENT is rejected even with the right name and MIME', () => {
  const png = syntheticPng();
  assert.equal(code(chk('a.png', 'image/png', png.subarray(0, png.length - 12))), 'content_malformed', 'truncated: no IEND');
  assert.equal(code(chk('a.png', 'image/png', Buffer.concat([png, Buffer.from('<?php system($_GET[1]); ?>')]))), 'trailing_data', 'payload appended after IEND');
  const badCrc = Buffer.from(png); badCrc[badCrc.length - 20] ^= 0xff; assert.equal(code(chk('a.png', 'image/png', badCrc)), 'content_malformed');
  assert.equal(code(chk('a.png', 'image/png', syntheticPng(20001, 5))), 'dimensions_excessive', 'decompression-bomb dimensions');
  assert.equal(code(chk('a.png', 'image/png', syntheticPng(0, 5))), 'content_malformed');
  const pdf = syntheticPdf();
  assert.equal(code(chk('a.pdf', 'application/pdf', pdf.subarray(0, pdf.length - 10))), 'content_malformed', 'no %%EOF');
  assert.equal(code(chk('a.pdf', 'application/pdf', Buffer.concat([pdf, Buffer.from('MZ-payload')]))), 'trailing_data');
  for (const k of ['/JavaScript', '/JS', '/OpenAction', '/Launch', '/EmbeddedFile', '/AA', '/RichMedia', '/XFA']) assert.equal(code(chk('a.pdf', 'application/pdf', syntheticPdf('x', ` ${k} (app.alert(1))`))), 'active_content', k);
  const jpg = syntheticJpeg();
  assert.equal(code(chk('a.jpg', 'image/jpeg', jpg.subarray(0, jpg.length - 2))), 'content_malformed', 'no EOI');
  assert.equal(code(chk('a.jpg', 'image/jpeg', Buffer.concat([jpg, Buffer.from('trailing')]))), 'content_malformed');
  assert.equal(code(chk('a.jpg', 'image/jpeg', Buffer.from([0xff, 0xd8, 0xff, 0xd9]))), 'content_malformed', 'header only');
  assert.equal(code(chk('a.jpg', 'image/jpeg', syntheticJpeg(0, 0))), 'content_malformed');
});
test('size limits: empty, over the requirement limit, and over the hard cap even if the requirement asks for more', () => {
  assert.equal(code(chk('a.pdf', 'application/pdf', Buffer.alloc(0))), 'empty');
  const big = Buffer.concat([syntheticPdf(), Buffer.alloc(2000, 0x20)]);
  assert.equal(code(chk('a.pdf', 'application/pdf', big, { ...ALL, maxBytes: 1000 })), 'too_large');
  assert.equal(code(chk('a.pdf', 'application/pdf', Buffer.alloc(HARD_MAX_BYTES + 1, 0x20), { ...ALL, maxBytes: HARD_MAX_BYTES * 5 })), 'too_large');
});
test('allowed types are per requirement', () => { assert.equal(code(chk('a.png', 'image/png', syntheticPng(), { allowed: ['pdf'], maxBytes: 1e6 } as never)), 'type_not_allowed'); });
test('safe file names: no paths, no controls, no bidi tricks, forced extension from the DETECTED type', () => {
  for (const [input, type, expected] of [['../../etc/passwd', 'pdf', 'passwd.pdf'], ['C:\\Users\\a\\scan.png', 'pdf', 'scan.pdf'], ['report\u0000.exe.pdf', 'pdf', 'report.exe.pdf'], ['evil\u202Efdp.exe', 'png', 'evilfdp.png'], ['....', 'jpeg', 'document.jpg'], ['', 'png', 'document.png'], ['a b  c.PDF', 'pdf', 'a-b-c.pdf'], ['<script>x.pdf', 'pdf', 'scriptx.pdf']] as const)
    assert.equal(safeFileName(input, type), expected, JSON.stringify(input));
  assert.ok(safeFileName('x'.repeat(500) + '.pdf', 'pdf').length <= 64);
  assert.match(safeFileName('Ünïcödé résumé.pdf', 'pdf'), /^[A-Za-z0-9._-]+$/);
});
test('sniff recognises only the three supported formats', () => { assert.equal(sniff(Buffer.from('GIF89a....')), null); assert.equal(sniff(Buffer.from('')), null); });

test('private store: opaque keys only, no traversal, never inside public/ or the app directory, owner-only files', async () => {
  const m = new MemoryDocumentStore();
  for (const bad of ['../x', 'a/b', '', 'ZZ'.repeat(16), 'a'.repeat(31), 'a'.repeat(33)]) await assert.rejects(() => m.put(bad, Buffer.from('x')), /invalid storage key/);
  assert.throws(() => new LocalDiskDocumentStore('/srv/app/public/uploads'), /public/);
  assert.throws(() => new LocalDiskDocumentStore(join(process.cwd(), 'storage')), /outside the application directory/);
  const root = await mkdtemp(join(tmpdir(), 'gs-doc-test-')); const s = new LocalDiskDocumentStore(root); const key = newStorageKey();
  await s.put(key, Buffer.from('hello')); assert.equal((await s.get(key))?.toString(), 'hello');
  await assert.rejects(() => s.put(key, Buffer.from('overwrite')), /./, 'never overwrites existing evidence');
  assert.equal(((await stat(join(root, key.slice(0, 2), key))).mode & 0o777).toString(8), '600');
  assert.deepEqual(await s.keys(), [key]); assert.equal(await s.get(newStorageKey()), null);
  await s.remove(key); assert.deepEqual(await readdir(join(root, key.slice(0, 2))), []);
});
test('tokens are purpose-bound: an upload token is not a download token (and vice versa); tampering and expiry fail', () => {
  const now = 1_000_000;
  const up = issueUploadToken('s3cret', { a: 'A', g: 'G', b: 0 }, now), dl = issueDownloadToken('s3cret', { v: 'V', k: 'staff', p: 'P', s: 'S' }, now);
  assert.equal(verifyToken<UploadClaims>('s3cret', up, 'up', now).ok, true); assert.equal(verifyToken<DownloadClaims>('s3cret', dl, 'dl', now).ok, true);
  assert.deepEqual(verifyToken('s3cret', up, 'dl', now), { ok: false, error: 'bad_token' }); assert.deepEqual(verifyToken('s3cret', dl, 'up', now), { ok: false, error: 'bad_token' });
  assert.deepEqual(verifyToken('other', dl, 'dl', now), { ok: false, error: 'bad_token' });
  const [body, sig] = dl.split('.'); const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, 'base64url').toString()), v: 'OTHER' })).toString('base64url');
  assert.deepEqual(verifyToken('s3cret', `${forged}.${sig}`, 'dl', now), { ok: false, error: 'bad_token' });
  assert.deepEqual(verifyToken('s3cret', dl, 'dl', now + 120_001), { ok: false, error: 'token_expired' });
  const long = issueDownloadToken('s3cret', { v: 'V', k: 'staff', p: 'P', s: 'S' }, now, 86_400_000);
  assert.deepEqual(verifyToken('s3cret', long, 'dl', now + 300_001), { ok: false, error: 'token_expired' }, 'ttl is clamped to 5 minutes');
  for (const junk of [undefined, null, 42, '', 'a.b.c', 'x'.repeat(2000)]) assert.equal((verifyToken('s3cret', junk, 'dl', now) as { ok: boolean }).ok, false);
});
test('status is DERIVED from append-only events; release rules: infected/failed/pending never release; unscanned only by explicit policy', () => {
  const e = (type: DocumentEvent['type'], detail: Record<string, string> = {}): DocumentEvent => ({ id: type, schoolId: 's', assignmentId: 'a', versionId: 'v', at: '', type, actorKind: 'system', actorId: null, detail });
  assert.equal(isReleasable(foldVersion('v', [e('uploaded')]), 'allow_staff_review'), false, 'pending');
  assert.equal(isReleasable(foldVersion('v', [e('scan_recorded', { status: 'clean', engine: 'x' })]), 'hold'), true);
  assert.equal(isReleasable(foldVersion('v', [e('scan_recorded', { status: 'not_configured', engine: 'none' })]), 'hold'), false);
  assert.equal(isReleasable(foldVersion('v', [e('scan_recorded', { status: 'not_configured', engine: 'none' })]), 'allow_staff_review'), true);
  for (const s of ['infected', 'failed', 'pending']) assert.equal(isReleasable(foldVersion('v', [e('scan_recorded', { status: s, engine: 'x' })]), 'allow_staff_review'), false, s);
  assert.equal(isReleasable(foldVersion('v', [e('scan_recorded', { status: 'clean', engine: 'x' }), e('security_rejected')]), 'hold'), false, 'security rejection always wins');
  assert.equal(foldVersion('other', [e('approved')]).review, 'pending', 'events for other versions are ignored');
});
