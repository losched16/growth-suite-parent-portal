// Server-side CONTENT validation for uploaded documents. MIME type and file extension are NEVER sufficient: the bytes decide.
// This is STRUCTURAL validation (is it really a well-formed PDF / PNG / JPEG, with no trailing payload and no active content);
// it is NOT malware detection — that is the MalwareScanner interface (scanner.ts).
import { createHash, randomBytes } from 'node:crypto';
import { DOC_TYPES, EXT_FOR, MIME_FOR, type DocType } from './types.ts';

export const HARD_MAX_BYTES = 10 * 1024 * 1024;
export const DEFAULT_ALLOWED: readonly DocType[] = ['pdf', 'png', 'jpeg'];
export type FileReject =
  | 'empty' | 'too_large' | 'type_not_allowed' | 'content_unrecognized' | 'content_malformed' | 'type_mismatch' | 'active_content' | 'trailing_data' | 'dimensions_excessive';
export type FileCheck = { ok: true; type: DocType; sha256: string; size: number } | { ok: false; reject: FileReject; detail?: string };

const CRC_TABLE = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
const crc32 = (b: Uint8Array) => { let c = 0xffffffff; for (const x of b) c = CRC_TABLE[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };

export function sniff(b: Buffer): DocType | null {
  if (b.length >= 5 && b.subarray(0, 5).toString('latin1') === '%PDF-') return 'pdf';
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpeg';
  return null;
}

const PDF_ACTIVE = ['/JavaScript', '/JS', '/Launch', '/EmbeddedFile', '/OpenAction', '/AA', '/RichMedia', '/XFA', '/SubmitForm', '/ImportData'];
function checkPdf(b: Buffer): FileCheck | null {
  const head = b.subarray(0, 1024).toString('latin1');
  if (!/^%PDF-[12]\.\d/.test(head)) return { ok: false, reject: 'content_malformed', detail: 'bad PDF header' };
  const tail = b.subarray(Math.max(0, b.length - 1024)).toString('latin1');
  if (!tail.includes('%%EOF')) return { ok: false, reject: 'content_malformed', detail: 'missing %%EOF' };
  const after = tail.slice(tail.lastIndexOf('%%EOF') + 5);
  if (after.replace(/[\r\n\s\0]/g, '').length > 0) return { ok: false, reject: 'trailing_data', detail: 'bytes after %%EOF' };
  const body = b.toString('latin1');
  for (const k of PDF_ACTIVE) if (new RegExp(`${k.replace('/', '\\/')}(?![A-Za-z])`).test(body)) return { ok: false, reject: 'active_content', detail: `PDF contains ${k}` };
  return null;
}
function checkPng(b: Buffer): FileCheck | null {
  let o = 8, first = true, sawIdat = false;
  while (o + 12 <= b.length) {
    const len = b.readUInt32BE(o); const type = b.subarray(o + 4, o + 8).toString('latin1');
    if (len > b.length || o + 12 + len > b.length) return { ok: false, reject: 'content_malformed', detail: 'chunk overruns file' };
    if (first && type !== 'IHDR') return { ok: false, reject: 'content_malformed', detail: 'IHDR must be first' };
    const data = b.subarray(o + 8, o + 8 + len);
    if (b.readUInt32BE(o + 8 + len) !== crc32(b.subarray(o + 4, o + 8 + len))) return { ok: false, reject: 'content_malformed', detail: `bad CRC in ${type}` };
    if (type === 'IHDR') {
      if (len !== 13) return { ok: false, reject: 'content_malformed', detail: 'bad IHDR' };
      const w = data.readUInt32BE(0), h = data.readUInt32BE(4);
      if (w === 0 || h === 0) return { ok: false, reject: 'content_malformed', detail: 'zero dimension' };
      if (w > 20000 || h > 20000 || w * h > 100_000_000) return { ok: false, reject: 'dimensions_excessive' };
    }
    if (type === 'IDAT') sawIdat = true;
    first = false; o += 12 + len;
    if (type === 'IEND') return o === b.length ? (sawIdat ? null : { ok: false, reject: 'content_malformed', detail: 'no image data' }) : { ok: false, reject: 'trailing_data', detail: 'bytes after IEND' };
  }
  return { ok: false, reject: 'content_malformed', detail: 'no IEND' };
}
function checkJpeg(b: Buffer): FileCheck | null {
  if (b[b.length - 2] !== 0xff || b[b.length - 1] !== 0xd9) return { ok: false, reject: 'content_malformed', detail: 'missing EOI' };
  let o = 2, sof = false;
  while (o + 4 <= b.length) {
    if (b[o] !== 0xff) return { ok: false, reject: 'content_malformed', detail: 'bad marker' };
    const m = b[o + 1];
    if (m === 0xff) { o++; continue; }
    if (m === 0xd9) return null;
    const len = b.readUInt16BE(o + 2);
    if (len < 2 || o + 2 + len > b.length) return { ok: false, reject: 'content_malformed', detail: 'segment overruns file' };
    if ((m >= 0xc0 && m <= 0xcf) && ![0xc4, 0xc8, 0xcc].includes(m)) {
      const h = b.readUInt16BE(o + 5), w = b.readUInt16BE(o + 7);
      if (w === 0 || h === 0) return { ok: false, reject: 'content_malformed', detail: 'zero dimension' };
      if (w * h > 100_000_000) return { ok: false, reject: 'dimensions_excessive' };
      sof = true;
    }
    if (m === 0xda) return sof ? null : { ok: false, reject: 'content_malformed', detail: 'no frame header' };   // entropy-coded data follows
    o += 2 + len;
  }
  return { ok: false, reject: 'content_malformed', detail: 'no scan data' };
}

const EXT_TYPE: Record<string, DocType> = { pdf: 'pdf', png: 'png', jpg: 'jpeg', jpeg: 'jpeg' };
export interface FileInput { name: string; declaredMime: string; bytes: Buffer }
export interface FilePolicy { allowed: readonly DocType[]; maxBytes: number }

export function validateFile(f: FileInput, p: FilePolicy): FileCheck {
  const max = Math.min(p.maxBytes, HARD_MAX_BYTES);
  if (!Buffer.isBuffer(f.bytes) || f.bytes.length === 0) return { ok: false, reject: 'empty' };
  if (f.bytes.length > max) return { ok: false, reject: 'too_large', detail: `${f.bytes.length} > ${max}` };
  const type = sniff(f.bytes);
  if (!type) return { ok: false, reject: 'content_unrecognized' };                         // e.g. an .exe or .html renamed to .pdf
  if (!p.allowed.includes(type)) return { ok: false, reject: 'type_not_allowed', detail: type };
  // A declared MIME / extension that DISAGREES with the content is rejected (never "trusted instead"); agreement alone proves nothing.
  const declared = (f.declaredMime || '').toLowerCase().split(';')[0].trim();
  if (declared && declared !== 'application/octet-stream' && declared !== MIME_FOR[type] && !(type === 'jpeg' && declared === 'image/jpg')) return { ok: false, reject: 'type_mismatch', detail: `declared ${declared}, content is ${type}` };
  const ext = /\.([A-Za-z0-9]{1,5})$/.exec(f.name || '')?.[1]?.toLowerCase();
  if (ext && EXT_TYPE[ext] !== type) return { ok: false, reject: 'type_mismatch', detail: `extension .${ext}, content is ${type}` };
  const bad = type === 'pdf' ? checkPdf(f.bytes) : type === 'png' ? checkPng(f.bytes) : checkJpeg(f.bytes);
  if (bad) return bad;
  return { ok: true, type, sha256: createHash('sha256').update(f.bytes).digest('hex'), size: f.bytes.length };
}

/** A name that is safe to show and to put in Content-Disposition. It is NEVER used to build a storage path. */
export function safeFileName(original: string, type: DocType): string {
  const base = String(original ?? '').normalize('NFKC').split(/[\\/]/).pop() ?? '';
  const stem = base.replace(/\.[^.]*$/, '').replace(/[^A-Za-z0-9._ -]+/g, '').replace(/\.{2,}/g, '.').replace(/^[. -]+|[. -]+$/g, '').replace(/\s+/g, '-').slice(0, 60);
  return `${stem || 'document'}.${EXT_FOR[type]}`;
}
export const newStorageKey = () => randomBytes(16).toString('hex');
export const STORAGE_KEY_RE = /^[0-9a-f]{32}$/;
export const isDocType = (v: unknown): v is DocType => (DOC_TYPES as readonly unknown[]).includes(v);
