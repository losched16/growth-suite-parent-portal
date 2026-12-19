// Postgres binding for the legacy adapter. Same SQL shape as the existing identity/family reads.
import { query } from '@/lib/db';
import { parentMayAccessStudent } from '@/lib/family-scope';
import { legacyContactSlotsPort, type LegacyReads, type LegacyStudentRow } from './legacy-adapter.ts';

type Row = { id: string; family_id: string; school_id: string; first_name: string; last_name: string; grade: string | null; status: string | null };
const map = (r: Row): LegacyStudentRow => ({ id: r.id, familyId: r.family_id, schoolId: r.school_id, firstName: r.first_name, lastName: r.last_name, grade: r.grade, status: r.status });

export const pgLegacyReads: LegacyReads = {
  async getParentFamilyId(parentId, schoolId) {
    const { rows } = await query<{ family_id: string }>(
      `SELECT family_id FROM parents WHERE id = $1 AND school_id = $2 AND status = 'active'`, [parentId, schoolId]);
    return rows[0]?.family_id ?? null;
  },
  async listFamilyStudents(familyId) {
    const { rows } = await query<Row>(
      `SELECT id, family_id, school_id, first_name, last_name, grade, status FROM students WHERE family_id = $1 ORDER BY first_name, id`, [familyId]);
    return rows.map(map);
  },
  async getStudent(studentId) {
    const { rows } = await query<Row>(
      `SELECT id, family_id, school_id, first_name, last_name, grade, status FROM students WHERE id = $1`, [studentId]);
    return rows[0] ? map(rows[0]) : null;
  },
};

export const pgLegacyPort = legacyContactSlotsPort(pgLegacyReads, parentMayAccessStudent);
