// Per-school settings (schools.settings jsonb, migration 071) — the
// data-driven replacement for what used to be hardcoded school-id sets
// sprinkled through the code. Absent keys fall back to the platform
// defaults below, so a brand-new school needs zero setup to behave sanely
// and every behavior is opt-in from the school Settings page.

import { query } from '@/lib/db';

export interface SchoolSettings {
  // Active academic year, e.g. '2026-27'. Drives enrollment rows, payment
  // plans, and the year the portal stamps on submissions.
  academic_year: string;
  // Pipeline stage that unlocks parent-portal account creation. null = any
  // active parent can create a login (ungated).
  portal_gate_stage: string | null;
  // Auto-assign a random 8-digit Student ID to active students missing one
  // (written to the contact first, then mirrored).
  auto_student_ids: boolean;
  // Nightly Parent-2 → own-contact promotion for email marketing.
  promote_parent2: boolean;
  // When non-empty: only contacts carrying one of these tags become roster
  // families ("withdrawn" keeps the family but marks students withdrawn).
  roster_tag_filter: string[];
  // Can parents ADD authorized pickup people themselves? Default true.
  // false = the office vets every addition (parents see a "contact the
  // school" notice instead of the add form; the create endpoint rejects
  // direct POSTs). Editing/deactivating existing people stays available
  // either way. DGM runs false: admissions@ vets every new pickup person.
  parent_managed_pickups: boolean;
  // Can parents edit student ALLERGY info on the Family page? Default true.
  // false = read-only display + "contact the admissions coordinator" notice
  // (DGM: allergy changes must be vetted by the office). Other health
  // fields (provider, phone) stay parent-editable either way.
  parent_editable_allergies: boolean;
  // Can parents edit ANY family info in the portal (their own contact
  // info, student health fields, per-student assignment)? Default true.
  // false = the whole Family section is read-only with a "contact the
  // office" notice (DGM: every change goes through the office/CRM).
  parent_editable_family: boolean;
  // Who gets the "new parent upload" email. Empty = fall back to
  // school_branding.admin_change_notification_email / support_email.
  // DGM: admissions@ + Henderson + Blanken.
  upload_notification_emails: string[];
  // The school runs kiosk check-in/out with PINs. Default true. false =
  // no PIN controls anywhere in the portal (the pickup list is just a
  // list of authorized people). Mirrors dashboards' kiosk_enabled.
  kiosk_enabled: boolean;
  // Hold these back until the family has an Enrolled student (see
  // lib/enrollment-gate.ts). Default off; DGM turns both on.
  pin_requires_enrolled: boolean;
  documents_require_enrolled: boolean;
  // Until a family has an Enrolled student, show ONLY these forms (by slug) —
  // plus any form the school pushed to them by invite. null = no restriction.
  // After enrollment the family sees every form their targeting allows.
  forms_before_enrolled: string[] | null;
  // Pre-fill form fields nobody wired up when their label clearly asks for something
  // we hold (see lib/forms/infer-prefill.ts). Always on for forms created after
  // 2026-11-12; this switches it on for the school's older forms too.
  infer_form_prefill: boolean;
}

export const SCHOOL_SETTINGS_DEFAULTS: SchoolSettings = {
  academic_year: '2026-27',
  portal_gate_stage: null,
  auto_student_ids: false,
  promote_parent2: false,
  roster_tag_filter: [],
  parent_managed_pickups: true,
  parent_editable_allergies: true,
  parent_editable_family: true,
  upload_notification_emails: [],
  kiosk_enabled: true,
  pin_requires_enrolled: false,
  documents_require_enrolled: false,
  forms_before_enrolled: null,
  infer_form_prefill: false,
};

export function normalizeSchoolSettings(raw: unknown): SchoolSettings {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  return {
    academic_year: typeof r.academic_year === 'string' && r.academic_year.trim()
      ? r.academic_year.trim() : SCHOOL_SETTINGS_DEFAULTS.academic_year,
    portal_gate_stage: typeof r.portal_gate_stage === 'string' && r.portal_gate_stage.trim()
      ? r.portal_gate_stage.trim() : null,
    auto_student_ids: r.auto_student_ids === true,
    promote_parent2: r.promote_parent2 === true,
    roster_tag_filter: Array.isArray(r.roster_tag_filter)
      ? r.roster_tag_filter.map((t) => String(t ?? '').trim()).filter(Boolean)
      : [],
    // Opt-out flag: anything but an explicit false stays enabled.
    parent_managed_pickups: r.parent_managed_pickups !== false,
    parent_editable_allergies: r.parent_editable_allergies !== false,
    parent_editable_family: r.parent_editable_family !== false,
    upload_notification_emails: Array.isArray(r.upload_notification_emails)
      ? r.upload_notification_emails.map((e) => String(e ?? '').trim()).filter((e) => e.includes('@'))
      : [],
    kiosk_enabled: r.kiosk_enabled !== false,
    pin_requires_enrolled: r.pin_requires_enrolled === true,
    documents_require_enrolled: r.documents_require_enrolled === true,
    forms_before_enrolled: Array.isArray(r.forms_before_enrolled)
      ? r.forms_before_enrolled.map((s) => String(s ?? '').trim()).filter(Boolean)
      : null,
    infer_form_prefill: r.infer_form_prefill === true,
  };
}

export async function loadSchoolSettings(schoolId: string): Promise<SchoolSettings> {
  const { rows } = await query<{ settings: unknown }>(
    `SELECT settings FROM schools WHERE id = $1`,
    [schoolId],
  );
  return normalizeSchoolSettings(rows[0]?.settings);
}
