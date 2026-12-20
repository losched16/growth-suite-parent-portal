// Fail-closed target guard for the pgEventStore integration harness. Pure (no I/O) so it is unit-tested in `test:m1`.
// Policy: POSITIVE identification only. A target runs only if it is (a) a disposable LOCAL database whose name starts
// with `pgstore_it_`, or (b) the exact staging Supabase project, explicitly acknowledged. Everything else, including
// anything that merely "does not look like production", is refused.
export const STAGING_REF = 'anfyqupiwzoeemgmdxhd';
/** Refs seen in repo findings that may be the live database (unconfirmed). Refused even if someone mislabels them. */
export const REFUSED_REFS = ['qrvmigltjtbpgwwlqfwk', 'yontbegixkdyjypkdntk'];
export type Target = { kind: 'local-ephemeral'; database: string } | { kind: 'staging'; ref: string; viaPooler: boolean };
export class GuardError extends Error { constructor(why: string) { super(`pg-it-guard: ${why}`); this.name = 'GuardError'; } }

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const REF_RE = /\b[a-z]{20}\b/g;

export function classifyTarget(rawUrl: string | undefined, env: Record<string, string | undefined>): Target {
  if (env.PG_STORE_IT !== '1') throw new GuardError('PG_STORE_IT=1 is required (harness is opt-in)');
  if (!rawUrl) throw new GuardError('PG_STORE_IT_URL is not set');
  if (env.NODE_ENV === 'production' || env.VERCEL_ENV === 'production') throw new GuardError('production-like process');
  let u: URL; try { u = new URL(rawUrl); } catch { throw new GuardError('unparseable URL'); }
  if (u.protocol !== 'postgres:' && u.protocol !== 'postgresql:') throw new GuardError('not a postgres URL');
  const host = u.hostname.toLowerCase(); const user = decodeURIComponent(u.username); const db = decodeURIComponent(u.pathname.replace(/^\//, ''));
  const everything = `${host} ${user} ${db} ${rawUrl.toLowerCase()}`;
  for (const r of REFUSED_REFS) if (everything.includes(r)) throw new GuardError('target matches a refused (possible production) project ref');
  if (host === '' || LOCAL_HOSTS.has(host)) {
    if (/supabase/.test(everything)) throw new GuardError('local host with supabase markers');
    if (!/^pgstore_it_[a-z0-9_]{4,40}$/.test(db)) throw new GuardError('local database name must match ^pgstore_it_[a-z0-9_]{4,40}$');
    return { kind: 'local-ephemeral', database: db };
  }
  // Hosted: only the exact staging project, acknowledged twice, positively identified from host and/or pooler user.
  if (env.PG_STORE_IT_TARGET !== 'staging' || env.PG_STORE_IT_STAGING_REF !== STAGING_REF) throw new GuardError('hosted targets need PG_STORE_IT_TARGET=staging and PG_STORE_IT_STAGING_REF=<staging ref>');
  if (env.GS_ENVIRONMENT !== 'staging') throw new GuardError('GS_ENVIRONMENT must be "staging"');
  const direct = host.match(/^db\.([a-z]{20})\.supabase\.co$/); const pooler = /^[a-z0-9-]+\.pooler\.supabase\.com$/.test(host);
  if (!direct && !pooler) throw new GuardError('host is not a Supabase direct or pooler host');
  const refs = new Set<string>();
  if (direct) refs.add(direct[1]);
  const um = user.match(/\.([a-z]{20})$/); if (um) refs.add(um[1]);
  if (refs.size === 0) throw new GuardError('no project ref can be read from the host or user');
  if ([...refs].some((r) => r !== STAGING_REF)) throw new GuardError('project ref is not the staging project');
  if (pooler && !um) throw new GuardError('pooler connections must carry the ref in the user name');
  if (((host + ' ' + user).match(REF_RE) ?? []).some((r) => r !== STAGING_REF)) throw new GuardError('another project-ref-like token is present in host or user');
  return { kind: 'staging', ref: STAGING_REF, viaPooler: pooler };
}

/** DB-side identity probe results (run after connecting, before any write). */
export interface DbProbe { currentDatabase: string; currentUser: string; hasVotelTables: boolean; schoolCount: number }
export const MAX_STAGING_SCHOOLS = 25;   // a populated production database has many more; staging is near-empty
export function assertProbe(t: Target, p: DbProbe): void {
  if (!p.hasVotelTables) throw new GuardError('votel_event_* tables absent (migration 125 is staging-only): cannot be the intended target');
  if (t.kind === 'local-ephemeral') { if (p.currentDatabase !== t.database) throw new GuardError('connected database differs from URL'); return; }
  if (t.viaPooler && !p.currentUser.endsWith(`.${t.ref}`)) throw new GuardError('connected role does not carry the staging ref');
  if (p.schoolCount > MAX_STAGING_SCHOOLS) throw new GuardError(`database has ${p.schoolCount} schools: refusing (looks populated)`);
}
