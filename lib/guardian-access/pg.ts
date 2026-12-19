// Postgres binding for the guardian-access policy. Reads only; the table is written by the school's office tooling
// (and the migration tooling) — never by a parent-facing request.
//
// Fails CLOSED: a DB error propagates (caller returns 5xx) rather than falling back to "allowed".

import { query } from '@/lib/db';
import { parseAccessMode, type GuardianAccessMode, type GuardianAccessRow } from './policy.ts';

export async function loadAccessMode(parentId: string): Promise<{ schoolId: string; mode: GuardianAccessMode } | null> {
  const { rows } = await query<{ school_id: string; mode: string | null }>(
    `SELECT p.school_id, s.settings->>'guardian_access_mode' AS mode
       FROM parents p JOIN schools s ON s.id = p.school_id
      WHERE p.id = $1`, [parentId]);
  const r = rows[0];
  return r ? { schoolId: r.school_id, mode: parseAccessMode(r.mode) } : null;
}

export async function loadGuardianRows(parentId: string, schoolId: string): Promise<GuardianAccessRow[]> {
  const { rows } = await query<{
    school_id: string; parent_id: string; student_id: string; status: GuardianAccessRow['status'];
    permissions: string[]; effective_from: Date | null; effective_to: Date | null;
  }>(
    `SELECT school_id, parent_id, student_id, status, permissions, effective_from, effective_to
       FROM guardian_student_access WHERE parent_id = $1 AND school_id = $2`, [parentId, schoolId]);
  return rows.map((r) => ({
    schoolId: r.school_id, parentId: r.parent_id, studentId: r.student_id, status: r.status,
    permissions: r.permissions ?? [], effectiveFrom: r.effective_from, effectiveTo: r.effective_to,
  }));
}
