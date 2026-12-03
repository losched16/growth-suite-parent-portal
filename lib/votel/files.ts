// Server-side validation of files uploaded through an imported Votel form. Pure (no I/O).
//
// Files live in the PORTAL database (same model as parent_uploads / portal_form_submission_files);
// they are never sent to Votel (no verified file API) and never written to a contact field.
// Nothing the browser says about a file is trusted: size is measured, type is allow-listed AND
// sniffed from the bytes, the name is sanitised, and the block's own limits apply.

import { createHash } from 'node:crypto';

export const PORTAL_MAX_BYTES = 10 * 1024 * 1024;
// Same allow-list as lib/actions/upload-document.ts (kept in sync deliberately).
export const ALLOWED_MIME = [
  'application/pdf', 'image/jpeg', 'image/png', 'image/heic', 'image/heif', 'image/webp',
  'application/msword', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'text/plain',
];

export interface UploadedFile { name: string; type: string; bytes: Uint8Array }
export interface ValidFile { originalFilename: string; mimeType: string; sizeBytes: number; sha256: string; bytes: Uint8Array }
export interface FileBlockSpec { label: string; required: boolean; accept?: string; max_size_mb: number; max_files: number }

const startsWith = (b: Uint8Array, sig: number[]) => sig.every((v, i) => b[i] === v);
/** Magic-byte check for the types where a mismatch is a realistic attack (renamed executables/HTML). null = no sniffer for this type. */
function sniff(mime: string, b: Uint8Array): boolean | null {
  switch (mime) {
    case 'application/pdf': return startsWith(b, [0x25, 0x50, 0x44, 0x46]);                 // %PDF
    case 'image/jpeg': return startsWith(b, [0xff, 0xd8, 0xff]);
    case 'image/png': return startsWith(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    case 'application/vnd.openxmlformats-officedocument.wordprocessingml.document':
    case 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': return startsWith(b, [0x50, 0x4b]);   // zip
    case 'application/msword': case 'application/vnd.ms-excel': return startsWith(b, [0xd0, 0xcf, 0x11, 0xe0]);
    case 'text/plain': return !b.subarray(0, 4096).includes(0);                             // no NUL bytes
    default: return null;
  }
}
function acceptMatches(accept: string | undefined, mime: string): boolean {
  if (!accept) return true;
  return accept.split(',').map((s) => s.trim()).filter(Boolean).some((a) => a === mime || (a.endsWith('/*') && mime.startsWith(a.slice(0, -1))));
}
export function sanitizeFilename(name: string): string {
  const base = String(name).split(/[\\/]/).pop() ?? '';
  const clean = base.replace(/[\u0000-\u001f\u007f"<>:|?*]/g, '').replace(/^\.+/, '').trim().slice(0, 200);
  return clean || 'upload';
}

export type FilesResult = { ok: true; files: ValidFile[] } | { ok: false; error: string };

export function validateUploads(spec: FileBlockSpec, files: UploadedFile[]): FilesResult {
  if (files.length === 0) return spec.required ? { ok: false, error: 'required' } : { ok: true, files: [] };
  if (files.length > Math.max(1, spec.max_files)) return { ok: false, error: `too many files (max ${spec.max_files})` };
  const cap = Math.min(spec.max_size_mb, PORTAL_MAX_BYTES / 1048576) * 1048576;
  const out: ValidFile[] = [];
  for (const f of files) {
    const size = f.bytes.byteLength;                                 // measured, never the client-declared size
    if (size === 0) return { ok: false, error: `"${sanitizeFilename(f.name)}" is empty` };
    if (size > cap) return { ok: false, error: `"${sanitizeFilename(f.name)}" is too large (max ${Math.floor(cap / 1048576)} MB)` };
    const mime = String(f.type).toLowerCase();
    if (!ALLOWED_MIME.includes(mime)) return { ok: false, error: `file type "${mime || 'unknown'}" is not allowed` };
    if (!acceptMatches(spec.accept, mime)) return { ok: false, error: `file type "${mime}" is not accepted by this form` };
    if (sniff(mime, f.bytes) === false) return { ok: false, error: `"${sanitizeFilename(f.name)}" does not look like a ${mime} file` };
    out.push({ originalFilename: sanitizeFilename(f.name), mimeType: mime, sizeBytes: size, sha256: createHash('sha256').update(f.bytes).digest('hex'), bytes: f.bytes });
  }
  return { ok: true, files: out };
}
