// Resolves the app's "@/..." alias for node:test so the REAL lib/db.ts and pg-repo.ts load unmodified.
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import fs from 'node:fs';
const ROOT = process.cwd();
export async function resolve(specifier, context, next) {
  if (specifier.startsWith('@/')) {
    const base = path.join(ROOT, specifier.slice(2));
    for (const cand of [base + '.ts', path.join(base, 'index.ts'), base]) if (fs.existsSync(cand) && fs.statSync(cand).isFile()) return next(pathToFileURL(cand).href, context);
  }
  return next(specifier, context);
}
