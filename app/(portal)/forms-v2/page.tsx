// /forms-v2 — list of available forms for the parent's school, with
// per-student completion status.
//
// Each row shows: title, category, brief description, and a
// per-student completion indicator. Click → /forms-v2/{slug}.

import Link from 'next/link';
import { CheckCircle2, Circle, FileText, History, Clock, Lock } from 'lucide-react';
import { requireParent } from '@/lib/identity';
import { loadSchoolSettings } from '@/lib/school-settings';
import { loadStudentsForFamily } from '@/lib/family-data';
import { formSlugsAllowedBeforeEnrolled } from '@/lib/enrollment-gate';
import { query } from '@/lib/db';
import { loadApplicantStudentConfig } from '@/lib/forms/applicant-student';
import { loadApplicantStepsState } from '@/lib/forms/applicant-next-steps';
import { ApplicantSteps } from '../ApplicantSteps';
import {
  studentMatchesAppliesTo,
  type FormAppliesTo,
  type AppliesToContext,
} from '@/lib/forms/applies-to';

export const dynamic = 'force-dynamic';

interface DefRow {
  id: string;
  slug: string;
  display_name: string;
  description: string | null;
  category: string | null;
  per_student: boolean;
  required_for: string | null;
  is_optional: boolean | null;
  list_in_checklist: boolean | null;
  fee_amount: string | null;
  one_submission_per_year: boolean;
  resubmission_allowed: boolean;
  needs_review: boolean;
  applies_to: FormAppliesTo | null;
}

interface SubRow {
  form_definition_id: string;
  student_id: string | null;
  status: string;
  submitted_at: string;
  is_legacy: boolean;
  cosign_status: string | null;
}

interface FlagCountRow {
  form_definition_id: string | null;
  flag_count: string;
}



const CATEGORY_LABEL: Record<string, string> = {
  permission: 'Permission',
  trip: 'Field Trip',
  medical: 'Medical',
  registration: 'Registration',
  release: 'Release',
  legal: 'Legal',
};

const CATEGORY_ORDER = ['registration', 'medical', 'permission', 'release', 'legal', 'trip'];

type SearchParams = Promise<{ submitted?: string }>;

export default async function FormsV2ListPage({ searchParams }: { searchParams: SearchParams }) {
  const id = await requireParent();
  const CURRENT_YEAR = (await loadSchoolSettings(id.school.id)).academic_year;
  const { submitted } = await searchParams;

  const [defs, students, subs, flagCounts] = await Promise.all([
    query<DefRow>(
      `SELECT id, slug, display_name, description, category, per_student,
              required_for, is_optional, fee_amount, one_submission_per_year,
              resubmission_allowed, needs_review, applies_to, list_in_checklist
       FROM portal_form_definitions
       WHERE school_id = $1 AND is_active = true
         -- Parents never see staff-facing forms (supply/labor/incident
         -- requests). IS DISTINCT FROM keeps legacy null-audience forms visible.
         AND audience IS DISTINCT FROM 'staff'
         -- On-demand forms (e.g. the Enrollment Amendment) are reachable by a
         -- direct link/button but excluded from the forms checklist — UNLESS
         -- the school pushed this form to the family (open invite), which
         -- surfaces it here regardless.
         AND (COALESCE(list_in_checklist, true) = true
              OR EXISTS (
                SELECT 1 FROM enrollment_invites i
                 WHERE i.form_definition_id = portal_form_definitions.id
                   AND i.family_id = $2
                   AND i.consumed_at IS NULL AND i.expires_at > now()
              ))
       ORDER BY
         CASE category
           WHEN 'registration' THEN 1
           WHEN 'medical' THEN 2
           WHEN 'permission' THEN 3
           WHEN 'release' THEN 4
           WHEN 'legal' THEN 5
           WHEN 'trip' THEN 6
           ELSE 9
         END,
         display_name`,
      [id.parent.school_id, id.parent.family_id],
    ).then((r) => r.rows),
    loadStudentsForFamily(id.parent.family_id, { forParentId: id.parent.id }),
    // Include legacy_imported as "submitted" for completion-tracking purposes.
    // Drop the year filter so legacy submissions (whatever year they were
    // stamped with) still count.
    query<SubRow>(
      `SELECT form_definition_id, student_id, status, submitted_at,
              (legacy_source IS NOT NULL) AS is_legacy, cosign_status
       FROM portal_form_submissions
       WHERE family_id = $1
         AND status IN ('submitted', 'paid', 'pending_payment', 'legacy_imported')`,
      [id.parent.family_id],
    ).then((r) => r.rows),
    // Per-form flag counts so the list can show ⚠ badges.
    query<FlagCountRow>(
      `SELECT form_definition_id, COUNT(*)::text AS flag_count
       FROM portal_migration_flags
       WHERE school_id = $1 AND family_id = $2 AND status = 'pending'
       GROUP BY form_definition_id`,
      [id.parent.school_id, id.parent.family_id],
    ).then((r) => r.rows),
  ]);

  // Build the AppliesToContext per student so each form's applies_to
  // rule can be evaluated cheaply. We fetch the active enrollment +
  // tuition_grid display_name + addon keys for every student in one
  // query. When a student has no active enrollment, the rule simply
  // won't match grid/addon criteria — they'll still be evaluated
  // against metadata.* fields (which is the typical fallback).
  const studentIds = students.map((s) => s.id);
  const enrollmentCtxByStudent = new Map<string, { tuitionGridName: string | null; addonKeys: string[] }>();
  if (studentIds.length > 0) {
    const { rows: enrRows } = await query<{
      student_id: string;
      tuition_grid_name: string | null;
      addons: Array<{ key?: string }> | null;
    }>(
      `SELECT fte.student_id,
              g.display_name AS tuition_grid_name,
              fte.addons
         FROM family_tuition_enrollments fte
         LEFT JOIN tuition_grids g ON g.id = fte.tuition_grid_id
        WHERE fte.school_id = $1
          AND fte.student_id = ANY($2::uuid[])
          AND fte.status = 'active'`,
      [id.parent.school_id, studentIds],
    );
    for (const r of enrRows) {
      const addons = Array.isArray(r.addons) ? r.addons : [];
      enrollmentCtxByStudent.set(r.student_id, {
        tuitionGridName: r.tuition_grid_name,
        addonKeys: addons.map((a) => a?.key).filter((k): k is string => typeof k === 'string'),
      });
    }
  }

  // The PRIMARY parent's GHL contact tags (synced) — powers applies_to.
  // tag_match. P1 is the source of truth; P2 tags are communication mirrors.
  const { rows: tagRows } = await query<{ tag: string }>(
    `SELECT DISTINCT t.tag FROM ghl_contact_tags t
       JOIN parents p ON p.ghl_contact_id = t.ghl_contact_id
      WHERE t.school_id = $1 AND p.family_id = $2 AND p.is_primary = true
       UNION
       -- The family's pipeline STAGES, as 'stage:<name>' pseudo-tags, so a form can be shown
       -- by stage (tag_match: ["stage:Pending"]) with no tag to maintain.
       SELECT DISTINCT 'stage:' || o.stage_name FROM ghl_opportunities o
         JOIN parents p2 ON p2.ghl_contact_id = o.ghl_contact_id
        WHERE o.school_id = $1 AND p2.family_id = $2 AND o.status = 'open' AND o.stage_name IS NOT NULL`,
    [id.parent.school_id, id.parent.family_id],
  );
  const familyTags = tagRows.map((r) => r.tag).filter(Boolean);

  // Open (unconsumed, unexpired) invites for this family — a form the
  // school PUSHED to them. An invite overrides applies_to: the form shows
  // in this family's checklist even when no targeting rule matches, for
  // the invited student (or all students when the invite is family-wide).
  const { rows: inviteRows } = await query<{ form_definition_id: string; student_id: string | null }>(
    `SELECT form_definition_id, student_id FROM enrollment_invites
      WHERE family_id = $1 AND consumed_at IS NULL AND expires_at > now()`,
    [id.parent.family_id],
  );
  const invitesByForm = new Map<string, { familyWide: boolean; studentIds: Set<string> }>();
  for (const inv of inviteRows) {
    const entry = invitesByForm.get(inv.form_definition_id)
      ?? { familyWide: false, studentIds: new Set<string>() };
    if (inv.student_id) entry.studentIds.add(inv.student_id);
    else entry.familyWide = true;
    invitesByForm.set(inv.form_definition_id, entry);
  }

  // Returns the subset of students this form is visible to.
  // For non-per_student (family-level) forms, applies_to is ignored —
  // there's no per-student concept there. Family-level forms always show.
  function applicableStudents(def: DefRow) {
    const invite = invitesByForm.get(def.id);
    if (invite?.familyWide) return students;
    // On-demand per-student form pushed to specific children: only those children.
    if (def.per_student && def.list_in_checklist === false && invite && invite.studentIds.size > 0) {
      const only = students.filter((s) => invite.studentIds.has(s.id));
      if (only.length > 0) return only;
    }
    if (!def.applies_to) return students;
    if (invite && invite.studentIds.size > 0) {
      const byRule = applicableStudentsByRule(def);
      const extra = students.filter((s) => invite.studentIds.has(s.id) && !byRule.includes(s));
      return [...byRule, ...extra];
    }
    return applicableStudentsByRule(def);
  }

  // Family carries one of the rule's excluded tags → hidden outright
  // (e.g. the enrollment agreement hidden from "enrolled - 26/27").
  function familyExcluded(def: DefRow): boolean {
    const excl = def.applies_to?.tag_exclude;
    if (!excl?.length || familyTags.length === 0) return false;
    const have = new Set(familyTags.map((t) => t.toLowerCase()));
    return excl.some((t) => have.has(t.toLowerCase()));
  }

  function applicableStudentsByRule(def: DefRow) {
    if (!def.applies_to) return students;
    if (familyExcluded(def)) return [];
    if (!def.per_student) {
      // Family-level form: the only applies_to lever that makes sense is
      // tag_match (program/grade are per-student). Gate the whole family on
      // the tag; forms without tag_match are unaffected (shown to all).
      const want = def.applies_to.tag_match;
      if (!want?.length) return students;
      const have = new Set(familyTags.map((t) => t.toLowerCase()));
      return want.some((t) => have.has(t.toLowerCase())) ? students : [];
    }
    return students.filter((s) => {
      const enr = enrollmentCtxByStudent.get(s.id);
      const ctx: AppliesToContext = {
        studentId: s.id,
        metadata: (s.metadata ?? {}) as Record<string, unknown>,
        tuitionGridName: enr?.tuitionGridName ?? null,
        enrollmentAddonKeys: enr?.addonKeys ?? [],
        tags: familyTags,
      };
      return studentMatchesAppliesTo(ctx, def.applies_to);
    });
  }

  // Filter out forms that apply to nobody (e.g. K-only form in a
  // family with only Primary kids). A pushed form (open invite) always
  // stays visible.
  // Pre-enrolled families (no Enrolled child yet) see only the school's allowed
  // forms (e.g. the enrollment agreement) until a child is moved to Enrolled.
  const preEnrolledAllow = await formSlugsAllowedBeforeEnrolled(id.parent.school_id, id.parent.family_id);
  const visibleDefs = defs.filter((d) => {
    if (invitesByForm.has(d.id)) return true;
    if (preEnrolledAllow && !preEnrolledAllow.has(d.slug)) return false;
    if (familyExcluded(d)) return false;
    if (!d.per_student) return true;
    if (!d.applies_to) return true;
    return applicableStudents(d).length > 0;
  });

  // Admissions schools (settings.applicant_student): the per-child document
  // forms are hidden by applies_to until the application creates the child.
  // Until then show them greyed out, so a new family sees what is coming.
  const lockedDefs: DefRow[] = [];
  if (!students.some((s) => (s.metadata as Record<string, unknown> | null)?.applicant === true)) {
    const applicantCfg = await loadApplicantStudentConfig(id.parent.school_id).catch(() => null);
    if (applicantCfg) {
      for (const d of defs) {
        if (d.slug === applicantCfg.form_slug || invitesByForm.has(d.id) || familyExcluded(d)) continue;
        lockedDefs.push(d);
      }
    }
  }
  if (lockedDefs.length > 0) {
    const lockedIds = new Set(lockedDefs.map((d) => d.id));
    for (let i = visibleDefs.length - 1; i >= 0; i--) if (lockedIds.has(visibleDefs[i].id)) visibleDefs.splice(i, 1);
  }

  const applicantSteps = await loadApplicantStepsState(id.parent.school_id, id.family.id).catch(() => null);
  // Admissions schools: the application leads its section; documents follow.
  if (applicantSteps) visibleDefs.sort((a, b) => Number(b.slug === applicantSteps.formSlug) - Number(a.slug === applicantSteps.formSlug));

  const flagCountByDefId = new Map<string, number>();
  let crossFormFlagCount = 0;
  for (const fc of flagCounts) {
    if (fc.form_definition_id) {
      flagCountByDefId.set(fc.form_definition_id, Number(fc.flag_count));
    } else {
      crossFormFlagCount += Number(fc.flag_count);
    }
  }
  const totalFlagCount = flagCounts.reduce((acc, fc) => acc + Number(fc.flag_count), 0);

  // Group submissions by form for fast lookup.
  const submittedByForm = new Map<string, Set<string>>(); // formId → studentIds (or empty set for per-family done)
  const familyDone = new Set<string>();
  // Forms with a submission still waiting on a second guardian's signature —
  // they're "submitted" (Parent 1 done) but NOT fully executed.
  const awaitingCosignForm = new Set<string>();
  for (const s of subs) {
    if (s.cosign_status === 'awaiting') awaitingCosignForm.add(s.form_definition_id);
    if (s.student_id) {
      const ex = submittedByForm.get(s.form_definition_id) ?? new Set();
      ex.add(s.student_id);
      submittedByForm.set(s.form_definition_id, ex);
    } else {
      familyDone.add(s.form_definition_id);
    }
  }

  // Form done = all APPLICABLE students covered (per-student) OR family
  // submission exists. We count against `applicableStudents(def)` so a
  // K-only form is considered "done" once it's signed for the family's
  // K kids — Primary siblings don't make the form linger as "incomplete".
  function isFormComplete(def: DefRow): boolean {
    if (def.per_student) {
      const applicable = applicableStudents(def);
      if (applicable.length === 0) return true; // applies to no one → not pending
      const set = submittedByForm.get(def.id);
      if (!set) return false;
      return applicable.every((s) => set.has(s.id));
    }
    return familyDone.has(def.id);
  }

  function studentsDone(def: DefRow): string[] {
    if (!def.per_student) return [];
    const set = submittedByForm.get(def.id);
    if (!set) return [];
    return applicableStudents(def)
      .filter((s) => set.has(s.id))
      .map((s) => s.preferred_name || s.first_name);
  }

  // Applicable students who have NOT yet submitted this per-student form.
  function studentsNeeded(def: DefRow): string[] {
    if (!def.per_student) return [];
    const set = submittedByForm.get(def.id);
    return applicableStudents(def)
      .filter((s) => !set || !set.has(s.id))
      .map((s) => s.preferred_name || s.first_name);
  }

  // Group by category for the layout — only the forms that have at
  // least one applicable student.
  const byCategory = new Map<string, DefRow[]>();
  for (const def of visibleDefs) {
    const cat = def.category ?? 'other';
    const ex = byCategory.get(cat) ?? [];
    ex.push(def);
    byCategory.set(cat, ex);
  }
  const orderedCategories = [
    ...CATEGORY_ORDER.filter((c) => byCategory.has(c)),
    ...[...byCategory.keys()].filter((c) => !CATEGORY_ORDER.includes(c)).sort(),
  ];

  // Optional forms don't count toward the family's completion — they're
  // offered, not owed.
  const requiredDefs = visibleDefs.filter((d) => d.is_optional !== true);
  const total = requiredDefs.length;
  const complete = requiredDefs.filter((d) => isFormComplete(d)).length;
  const pct = total ? Math.round((complete / total) * 100) : 0;

  return (
    <div className="space-y-6">
      <header className="flex flex-wrap items-baseline justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold text-gray-900">Forms</h1>
          <p className="mt-1 text-sm text-gray-600">
            {total === 0
              ? (visibleDefs.length === 0
                  ? 'No forms configured by your school yet.'
                  : 'Forms your school has sent you are listed below.')
              : `${complete} of ${total} complete (${pct}%) for the ${CURRENT_YEAR} year.`}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Link
            href="/forms-v2/history"
            className="inline-flex items-center gap-1.5 rounded-md border border-gray-300 bg-white px-3 py-1.5 text-xs font-medium text-gray-700 hover:bg-gray-50"
          >
            <History className="h-3.5 w-3.5" /> Submission history
          </Link>
        </div>
      </header>

      {applicantSteps ? <ApplicantSteps state={applicantSteps} /> : null}

      {submitted ? (
        <div className="rounded-md border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-800">
          Submitted! You can review the entry on your history page.
        </div>
      ) : null}

      {totalFlagCount > 0 ? (
        <div className="rounded-lg border border-amber-300 bg-amber-50 p-3">
          <div className="flex items-start gap-2">
            <span className="text-lg leading-none">⚠️</span>
            <div className="flex-1 text-sm">
              <div className="font-semibold text-amber-900">
                {totalFlagCount} {totalFlagCount === 1 ? 'item' : 'items'} need your attention
              </div>
              <div className="text-xs text-amber-800 mt-0.5">
                We moved your account from the old form system. Some of your previous answers may need
                review or per-student confirmation. Look for the ⚠ badges below to find what needs your input.
              </div>
            </div>
          </div>
        </div>
      ) : null}

      {total > 0 ? (
        <div className="h-2 w-full overflow-hidden rounded-full bg-gray-100">
          <div
            className="h-full rounded-full transition-all"
            style={{ width: `${pct}%`, background: 'var(--brand)' }}
          />
        </div>
      ) : null}

      {visibleDefs.length === 0 && lockedDefs.length === 0 ? (
        <div className="rounded-lg border border-dashed border-gray-300 bg-white p-8 text-center">
          <FileText className="mx-auto mb-3 h-10 w-10 text-gray-300" />
          <h2 className="text-base font-semibold text-gray-900">No forms yet</h2>
          <p className="mx-auto mt-2 max-w-md text-sm text-gray-600">
            Your school hasn&apos;t added any forms to fill out yet. Check back later.
          </p>
        </div>
      ) : (
        <div className="space-y-6">
          {orderedCategories.map((cat) => (
            <section key={cat} className="space-y-2">
              <h2 className="text-xs font-semibold uppercase tracking-wide text-gray-500">
                {CATEGORY_LABEL[cat] ?? cat}
              </h2>
              <ul className="space-y-2">
                {(byCategory.get(cat) ?? []).map((def) => (
                  <FormRow
                    key={def.id}
                    def={def}
                    complete={isFormComplete(def)}
                    awaitingCosign={awaitingCosignForm.has(def.id)}
                    studentsDone={studentsDone(def)}
                    studentsNeeded={studentsNeeded(def)}
                    totalStudents={def.per_student ? applicableStudents(def).length : students.length}
                    flagCount={flagCountByDefId.get(def.id) ?? 0}
                    pushed={invitesByForm.has(def.id)}
                  />
                ))}
              </ul>
            </section>
          ))}
          {lockedDefs.length > 0 ? (
            <section className="space-y-2">
              <h2 className="text-xs font-semibold uppercase tracking-wide text-gray-500">
                Required forms
              </h2>
              <p className="text-xs text-gray-500">
                These open up as soon as you submit the application. Complete the application first.
              </p>
              <ul className="space-y-2">
                {lockedDefs.map((def) => (
                  <li key={def.id}>
                    <div
                      aria-disabled="true"
                      className="flex cursor-not-allowed items-start gap-3 rounded-lg border border-gray-200 bg-gray-50 px-4 py-3 opacity-60"
                    >
                      <Lock className="mt-0.5 h-5 w-5 text-gray-400" />
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-baseline justify-between gap-2">
                          <h3 className="text-sm font-semibold text-gray-700">{def.display_name}</h3>
                          <span className="rounded-full bg-gray-200 px-2 py-0.5 text-[10px] font-medium uppercase tracking-wide text-gray-600">
                            {def.is_optional ? 'Optional · ' : ''}Opens after application
                          </span>
                        </div>
                        {def.description ? (
                          <p className="mt-1 line-clamp-2 text-xs text-gray-500">{def.description}</p>
                        ) : null}
                      </div>
                    </div>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
        </div>
      )}
    </div>
  );
}

function FormRow({
  def, complete, awaitingCosign, studentsDone, studentsNeeded, totalStudents, flagCount, pushed,
}: {
  def: DefRow;
  complete: boolean;
  awaitingCosign: boolean;
  studentsDone: string[];
  studentsNeeded: string[];
  totalStudents: number;
  flagCount: number;
  // The school sent this form to the family (open invite): highlight it as something to complete.
  pushed: boolean;
}) {
  // A form waiting on the second guardian's signature is submitted but not
  // fully executed — show it as in-progress, not green "Complete".
  const fullyComplete = complete && !awaitingCosign;
  const needsAction = pushed && !fullyComplete;
  return (
    <li>
      <Link
        href={`/forms-v2/${def.slug}`}
        className={`flex items-start gap-3 rounded-lg border px-4 py-3 transition ${
          fullyComplete ? 'border-emerald-200 bg-emerald-50/40'
            : needsAction ? 'border-2 border-amber-300 bg-amber-50 hover:border-amber-400'
            : awaitingCosign ? 'border-amber-200 bg-amber-50/40'
            : 'border-gray-200 bg-white hover:border-gray-300 hover:bg-gray-50'
        }`}
      >
        <div className="mt-0.5">
          {fullyComplete ? (
            <CheckCircle2 className="h-5 w-5 text-emerald-600" />
          ) : awaitingCosign ? (
            <Clock className="h-5 w-5 text-amber-500" />
          ) : (
            <Circle className="h-5 w-5 text-gray-300" />
          )}
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h3 className="text-sm font-semibold text-gray-900">{def.display_name}</h3>
            <div className="flex items-center gap-2">
              {needsAction ? (
                <span className="rounded-full bg-amber-200 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-amber-900">
                  <Clock className="inline h-3 w-3 mr-0.5" /> Sent by the school &middot; needs to be completed
                </span>
              ) : null}
              {def.is_optional && !needsAction ? (
                <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[10px] font-medium uppercase tracking-wide text-slate-500">
                  Optional
                </span>
              ) : null}
              {def.fee_amount && Number(def.fee_amount) > 0 ? (
                <span className="rounded-full bg-blue-100 px-2 py-0.5 text-[10px] font-medium text-blue-800">
                  ${Number(def.fee_amount).toFixed(2)} fee
                </span>
              ) : null}
              {def.needs_review ? (
                <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-medium text-amber-800">
                  Draft
                </span>
              ) : null}
              {awaitingCosign ? (
                <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-medium uppercase tracking-wide text-amber-800">
                  <Clock className="inline h-3 w-3 mr-0.5" /> Awaiting co-signer
                </span>
              ) : fullyComplete ? (
                <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-[10px] font-medium uppercase tracking-wide text-emerald-800">
                  Complete
                </span>
              ) : def.per_student && studentsDone.length > 0 ? (
                <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-medium uppercase tracking-wide text-amber-800">
                  {studentsDone.length}/{totalStudents} done
                </span>
              ) : def.is_optional ? null : (
                <span className="rounded-full bg-gray-100 px-2 py-0.5 text-[10px] font-medium uppercase tracking-wide text-gray-700">
                  <Clock className="inline h-3 w-3 mr-0.5" /> Pending
                </span>
              )}
              {flagCount > 0 ? (
                <span className="rounded-full bg-amber-200 px-2 py-0.5 text-[10px] font-semibold text-amber-900" title={`${flagCount} item(s) to review`}>
                  ⚠ {flagCount}
                </span>
              ) : null}
            </div>
          </div>
          {def.description ? (
            <p className="mt-1 line-clamp-2 text-xs text-gray-600">{def.description}</p>
          ) : null}
          {def.per_student && studentsDone.length > 0 && !complete ? (
            <p className="mt-1 text-[11px] text-emerald-700">Done for: {studentsDone.join(', ')}</p>
          ) : null}
          {def.per_student && !fullyComplete && studentsNeeded.length > 0
            && (studentsNeeded.length > 1 || studentsDone.length > 0 || totalStudents > 1) ? (
            <p className="mt-0.5 text-[11px] font-medium text-amber-700">Still needed for: {studentsNeeded.join(', ')}</p>
          ) : null}
        </div>
      </Link>
    </li>
  );
}
