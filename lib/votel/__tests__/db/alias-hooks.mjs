// Resolves the app's bundler-style imports for node:test so REAL app modules load unmodified:
//   "@/x"            -> <root>/x(.ts|.tsx|/index.ts|/index.tsx)
//   "./x" / "../x"   -> extensionless relative imports (.ts|.tsx|/index.ts|/index.tsx)
//   "next/server"    -> next/server.js (Node ESM needs the extension)
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import fs from 'node:fs';
const ROOT = process.cwd();
const EXTS = ['.ts', '.tsx', '/index.ts', '/index.tsx'];
const isFile = (p) => fs.existsSync(p) && fs.statSync(p).isFile();
function tryResolve(base) {
  if (isFile(base)) return base;
  for (const e of EXTS) if (isFile(base + e)) return base + e;
  return null;
}
export async function resolve(specifier, context, next) {
  if (specifier.startsWith('@/')) {
    const hit = tryResolve(path.join(ROOT, specifier.slice(2)));
    if (hit) return next(pathToFileURL(hit).href, context);
  } else if ((specifier.startsWith('./') || specifier.startsWith('../')) && context.parentURL?.startsWith('file:') && !context.parentURL.includes('/node_modules/')) {
    const hit = tryResolve(path.resolve(path.dirname(fileURLToPath(context.parentURL)), specifier));
    if (hit && !/\.[cm]?js$|\.json$/.test(specifier)) return next(pathToFileURL(hit).href, context);
  } else if (/^next\/[a-z-]+$/.test(specifier)) {
    return next(specifier + '.js', context);
  }
  return next(specifier, context);
}
