// Which requirements apply to a given Enrollment? Pure and deterministic.
// Rules: school (packet) x academic year (packet) x program x grade x enrollment type, then individual student exceptions.
// A rule that targets a dimension the enrollment does not carry is NOT guessed: the item is left out and reported.
import type { AppliesRules, EnrollmentType, Issue, PacketConfig, RequirementTemplate, StudentException } from './types.ts';

export interface EnrollmentFacts {
  schoolId: string; studentObjectId: string; enrollmentObjectId: string; academicYear: string;
  program: string | null; grade: string | null; enrollmentType: EnrollmentType | null;
}
export interface Resolved { items: Array<{ template: RequirementTemplate; origin: 'packet' | 'exception_include' }>; excluded: Array<{ key: string; reason: string }>; unresolved: Issue[] }

const norm = (s: string) => s.trim().toLowerCase();

export function matchRules(rules: AppliesRules, f: Pick<EnrollmentFacts, 'program' | 'grade' | 'enrollmentType'>): { match: true } | { match: false; missing: string | null } {
  const dims: Array<[keyof AppliesRules, string | null]> = [['programs', f.program], ['grades', f.grade], ['enrollmentTypes', f.enrollmentType]];
  for (const [dim, have] of dims) {
    const want = rules[dim] as string[] | undefined;
    if (!want || want.length === 0) continue;
    if (have === null || have === undefined || have === '') return { match: false, missing: dim };
    if (!want.map(norm).includes(norm(have))) return { match: false, missing: null };
  }
  return { match: true };
}

export function resolveRequirements(packet: PacketConfig, f: EnrollmentFacts, exceptions: readonly StudentException[]): Resolved {
  const out: Resolved = { items: [], excluded: [], unresolved: [] };
  if (packet.schoolId !== f.schoolId) { out.unresolved.push({ code: 'packet_school_mismatch' }); return out; }
  if (packet.academicYear !== f.academicYear) { out.unresolved.push({ code: 'packet_year_mismatch' }); return out; }
  const mine = exceptions.filter((e) => e.schoolId === f.schoolId && e.studentObjectId === f.studentObjectId && (e.enrollmentObjectId === null || e.enrollmentObjectId === f.enrollmentObjectId));
  const keys = new Set(packet.items.map((t) => t.key));
  for (const e of mine) if (!keys.has(e.requirementKey)) out.unresolved.push({ code: 'exception_unknown_requirement', requirementKey: e.requirementKey });
  for (const t of packet.items) {
    const ex = mine.filter((e) => e.requirementKey === t.key);
    if (ex.some((e) => e.effect === 'exclude') && ex.some((e) => e.effect === 'include')) { out.unresolved.push({ code: 'exception_conflict', requirementKey: t.key }); continue; }
    if (ex.some((e) => e.effect === 'exclude')) { out.excluded.push({ key: t.key, reason: 'student_exception' }); continue; }
    const m = matchRules(t.applies, f);
    if (m.match) { out.items.push({ template: t, origin: 'packet' }); continue; }
    if (ex.some((e) => e.effect === 'include')) { out.items.push({ template: t, origin: 'exception_include' }); continue; }   // explicit staff decision wins
    if (m.missing) out.unresolved.push({ code: 'context_missing', requirementKey: t.key, detail: m.missing });
  }
  return out;
}
