# Existing School Dashboard (`growth-suite-dashboards`) — migration impact assessment

Method: **read-only static review** of branch `claude/zen-archimedes-uy1uw4` (shallow clone; no code run, no DB read, no changes, no push). Evidence is file/folder inventory, `STATE-OF-THE-PRODUCT.md` (last updated 2026-05-23, partly stale), grep-level dependency counts and migration table names. It is an inventory, not a line-by-line audit; counts are indicative.

## 1. Inventory (size)
Next.js 16 App Router; ~134 migrations (110 tables created); ~201 API routes (79 `school/*`, 71 `admin/*`, 14 `export/*`, 9 `auth/*`, 6 `cron/*`, 5 `webhooks/*`, 4 `v1/*`); ~35 widget components; 40+ per-school scripts; shared Supabase DB used by the portal and a separate `family-graph` service.
Functional areas: Enrollment/Family/Roster hubs; per-classroom dashboards; Payments (Stripe Connect, invoices, plans, products, FACTS import, autopay, reconcile cron); Financial Aid; Forms (builder, submissions, print, send, PDF templates, notifications); Documents/Immunizations/Health; Attendance (events, signatures, history); Menus/Lunch roster; Staff directory + staff requests; Notifications; Pickup persons; Admissions analytics/funnel; Data migration/CSV import; Onboarding; Votel connect/launch (`app/auth/votel`); GHL sync + webhooks (contact, enroll, deposit, applicant-invite, portal-welcome); dashboard provisioning API (`v1`).

## 2. Classification
### A. Likely retainable as-is (not tied to student slots or to the CRM student model)
Forms builder/submissions/PDF/notifications (data-driven from `portal_form_definitions`); Payments/Invoices/Products/Plans/Stripe Connect/FACTS/autopay/reconcile (own tables; but see D); Menus & lunch roster; Staff directory & requests; Notifications; Pickup persons & PIN; Attendance events/signatures; Documents/uploads; Admin shell, auth, staff login, billing status, webhook log; embed/chrome conventions (`AutoSubmitForm`, `PreserveEmbedParams`).

### B. Dependent on the legacy student-slot architecture (must be re-pointed behind `SchoolDataPort` / native objects)
- `lib/sync/slot-keys.ts` (`student_<n>_<base>` parsing), `run-ghl-sync.ts`, `derive-field-schema.ts`, `desert-garden-config.ts` (hardcoded DGM), `ghl-student-metadata.ts`, `opportunity-student-fields.ts`, `enrolled-family-sync.ts`, `create-*-family*.ts`, `promote-parent2.ts`, `pre-enroll-prospects.ts`, `student-id-backfill.ts`, `schedule-times.ts` (≈8 files in `lib/sync` + 5 in `lib/votel` + onboarding + 3 school pages + 2 APIs reference slots).
- Widgets with heavy slot/GHL-attribute coupling: `StudentRosterRich` (slot/ghl 32, students 55), `PortalFormsTracker` (21), `AttendanceDashboard` (17), `DocumentTracker` (11), `FamilyHubTable`, `RostersHub`, `EnrollmentHubTable`.
- Scripts: `sync-wooster-from-ghl.mjs`, `setup-school-for-sync.mjs`, `refresh-student-metadata-from-ghl.mjs`, import scripts (one-off; do not generalize).
- Tables `students`, `parents`, `families` (referenced in ~150–180 files in the dashboards repo) are the legacy identity model; the native Student/Application/Enrollment objects have no counterpart tables here yet (only `votel_*` event tables from migration 125).

### C. Potentially replaceable by native Growth Suite reporting (verify first; reporting rules in `reporting-and-dashboard-architecture.md` still apply)
`AdmissionsAnalytics`, `AdmissionsFunnelStages`, `EnrollmentByGradeChart`, `EnrollmentTargetsTable`, `ApplicationsCard`, `RecentEnrollments`, `RecentFormSubmissions`, Marketing/Payments **placeholders**, `HelloWorld`, `DonorDashboard`, simple `FormCompletionGrid`, parts of `PaymentsOverview`. Caveats: native has no cross-object joins, no verified drill-down, no verified role-based dashboard access, and conversion must use cohort logic — so funnel/conversion widgets are replaceable only for simple counts. Financial and medical widgets must NOT move to native dashboards unless native role access is verified.

### D. Required for the future School Operations Hub (keep and evolve)
Family Hub / `FamilyDetailCard` / `StudentRosterRich` (rebased on `SchoolDataPort`), `StudentDocumentsBrowser`, `StudentImmunizations`/health/allergies, classroom widgets (allergies, hot lunch, parent contacts, pickup restrictions), `DocumentTracker`, `FinancialAidQueue`, `FinanceDashboard`, tuition/billing (`family_tuition_enrollments`, `tuition_grids`, `payment_plans`), guardian authorization (`guardian_student_access`, `parent_student_assignments`), enrollment-packet administration and requirement tracking (future), role-specific permissions (`view_financial`, `view_medical`), drill-down to individual students.

## 3. Dependencies on the Parent Portal and the shared database
- One shared Postgres/Supabase; every table keyed by `school_id`. Both apps read/write the same tables. Of the 110 dashboards-created tables, ~45 are also referenced in portal code, most heavily: `portal_form_definitions` (30 portal files), `portal_form_submissions` (27), `payments` (26), `invoices` (23), `school_payment_config` (19), `payment_accounts` (13), `payment_methods` (12), `parent_student_assignments` (12), `family_tuition_enrollments` (12), `tuition_grids` (11), `pickup_persons` (10), `guardian_student_access` (6, new), `votel_*` (2 each).
- **Schema ownership lives in the dashboards repo** (migrations numbered there, e.g. 125 applied to staging); the portal has no migration runner of its own → any change to a shared table is a two-repo change.
- `lib/votel/*` in the dashboards repo is a **generated copy** from the portal (`scripts/votel/sync-to-dashboards.sh`); do not edit there.
- `family-graph` service (`FAMILY_GRAPH_URL`, `lib/family-graph/client.ts`, used by `auth/operator.ts`, `ghl/associations.ts`, `sync/*`) is a third coupled component.
- Legacy GHL: sync, 5 webhooks, 6 crons, `GHL_*` env vars; staging boot-guard forbids these in staging.
- Parent portal enforces guardian access via `lib/guardian-access`; the dashboard's staff views do not (staff are authorized differently) — the Operations Hub must keep these two models separate.

## 4. Migration impact assessment
| Area | Impact | Risk | Notes |
|---|---|---|---|
| Student/roster/family widgets | **High**: re-point to `SchoolDataPort`; remove slot parsing | High (largest surface; live schools Wooster, DGM) | Do behind a flag per school; keep legacy adapter until parity proven |
| GHL sync pipeline + webhooks + crons | **High**: replaced by native read model/events | High | Hardcoded per-school scripts retire; event inbox (M1) is the new ingress |
| Payments/tuition/Stripe | Low–Medium: independent of student slots; links to student ids | Medium (money) | Needs stable student identity map (permanent ids ↔ portal ids); Stripe plan to move to native payments is unverified |
| Forms | Low: data-driven; target resolution changes (student/enrollment from session, not slots) | Medium | Aligns with forms architecture doc |
| Reporting widgets (section C) | Medium: candidates for retirement, no removal yet | Medium | Comparison needed; both coexist per the reporting doc |
| Health/medical/financial widgets | Medium: stay in Hub; permission gating (`view_medical`/`view_financial`) | High if exposed | Never expose via native dashboards |
| Shared DB schema | Medium: new tables for native identity map/read model go in dashboards migrations; portal must tolerate | Medium | Coordinate two repos; no prod migrations without approval |
| Auth/embed (`auth/votel/*`, `chrome=none`) | Low | Low | Retain |

## 5. Recommended sequence (no work started)
1. Keep dashboards frozen; define the identity map (permanent Student/Application/Enrollment ids ↔ native UUID ↔ portal ids).
2. Route one read-only widget (e.g. `StudentCardList` / `FamilyListTable`) through `SchoolDataPort` in staging with the legacy adapter, proving the seam before any native data.
3. Build the native adapter only on a structured/REST transport (see `TRANSPORT-ALTERNATIVES.md`).
4. Compare section C widgets against native dashboards feature-by-feature before retiring anything.
5. Retire GHL sync/webhooks per school only after reconciliation matches.

## 6. Not verified / limits of this review
Runtime behaviour, data volumes, per-school customizations beyond the two named scripts, actual query paths in widget fetchers, completeness of `STATE-OF-THE-PRODUCT.md` (dated 2026-05-23; migrations are numbered ~134 vs "32" it states), and which of the 71 admin routes are still used.
