// Demo-only session: a SEPARATE signed cookie naming one SYNTHETIC guardian. It is not a portal session (never accepted by
// proxy.ts / requireParent), and it can only ever name a guardian from the synthetic fixtures. Identity comes from this signed
// cookie, never from a query string on the data pages.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { GUARDIANS, STAFF_USERS, type FxGuardian, type FxStaff } from '../school-data/fixtures/synthetic-schools.ts';

export const DEMO_COOKIE = 'gs_enrollment_demo';
const key = () => process.env.PARENT_SESSION_SECRET || 'synthetic-demo-only';
const sig = (v: string) => createHmac('sha256', key()).update(`enrollment-demo:${v}`).digest('base64url');
export const signGuardian = (parentId: string) => `${parentId}.${sig(parentId)}`;
export function readGuardian(cookie: string | undefined | null): FxGuardian | null {
  if (!cookie) return null;
  const [id, s] = cookie.split('.');
  if (!id || !s) return null;
  const a = Buffer.from(s), b = Buffer.from(sig(id));
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  return GUARDIANS.find((g) => g.parentId === id) ?? null;
}

export const DEMO_STAFF_COOKIE = 'gs_enrollment_demo_staff';
export const signStaff = (staffId: string) => `${staffId}.${sig(`staff:${staffId}`)}`;
export function readStaff(cookie: string | undefined | null): FxStaff | null {
  if (!cookie) return null;
  const i = cookie.lastIndexOf('.'); if (i < 1) return null;
  const id = cookie.slice(0, i), s = cookie.slice(i + 1);
  const a = Buffer.from(s), b = Buffer.from(sig(`staff:${id}`));
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  return STAFF_USERS.find((x) => x.staffId === id) ?? null;
}
