// PRIVATE document storage port. Local/synthetic implementations only in S4: a directory outside the web root (never `public/`),
// files addressed by opaque random keys, owner-only permissions. There is no URL for a stored object: bytes leave the store ONLY through
// the authorized download path (actions.ts redeemDownload). No hosted storage is touched.
import { mkdir, readFile, rm, writeFile, readdir } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { STORAGE_KEY_RE } from './file-validate.ts';

export interface PrivateDocumentStore {
  readonly kind: string;
  put(key: string, bytes: Buffer): Promise<void>;
  get(key: string): Promise<Buffer | null>;
  remove(key: string): Promise<void>;
  keys(): Promise<string[]>;                               // for the orphan reconciler
}
const need = (key: string) => { if (!STORAGE_KEY_RE.test(key)) throw new Error('invalid storage key'); };

export class MemoryDocumentStore implements PrivateDocumentStore {
  readonly kind = 'memory'; private m = new Map<string, Buffer>();
  failNextPut = false;                                      // test hook: simulate a storage outage
  async put(key: string, bytes: Buffer) { need(key); if (this.failNextPut) { this.failNextPut = false; throw new Error('storage unavailable'); } this.m.set(key, Buffer.from(bytes)); }
  async get(key: string) { need(key); const b = this.m.get(key); return b ? Buffer.from(b) : null; }
  async remove(key: string) { need(key); this.m.delete(key); }
  async keys() { return [...this.m.keys()]; }
}

export class LocalDiskDocumentStore implements PrivateDocumentStore {
  readonly kind = 'local-disk'; private root: string;
  constructor(root: string = process.env.ENROLLMENT_DOC_STORE_DIR || join(tmpdir(), 'gs-enrollment-docs-synthetic')) {
    const r = resolve(root);
    if (/[\\/]public([\\/]|$)/.test(r)) throw new Error('document store must not be inside a public directory');
    if (r.startsWith(resolve(process.cwd()) + sep)) throw new Error('document store must be outside the application directory');
    this.root = r;
  }
  private path(key: string) { need(key); return join(this.root, key.slice(0, 2), key); }
  async put(key: string, bytes: Buffer) { const p = this.path(key); await mkdir(join(this.root, key.slice(0, 2)), { recursive: true, mode: 0o700 }); await writeFile(p, bytes, { mode: 0o600, flag: 'wx' }); }
  async get(key: string) { try { return await readFile(this.path(key)); } catch { return null; } }
  async remove(key: string) { await rm(this.path(key), { force: true }); }
  async keys() { const out: string[] = []; try { for (const d of await readdir(this.root)) for (const f of await readdir(join(this.root, d))) if (STORAGE_KEY_RE.test(f)) out.push(f); } catch { /* empty */ } return out; }
}
