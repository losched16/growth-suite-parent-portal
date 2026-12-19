# Milestone 1 — SchoolDataPort, guardian access, event inbox (staging, flagged)

- **SchoolDataPort** (`lib/school-data`): legacy adapter only; `schoolDataFor()` always returns it. No behaviour change. Enrollments unsupported (never synthesized).
- **Guardian access** (`lib/guardian-access`, `lib/family-scope.ts`): per-school `settings.guardian_access_mode`; `legacy` (default) keeps "no assignment rows = all". `strict` = default-deny via `guardian_student_access`, fails closed, immediate revocation (status/window evaluated on every call).
  - **Caveat: do NOT enable strict for any live school yet.** Only single-student guards (`parentMayAccessStudent`) enforce it; listing sites (family page, `loadParentStudentAssignments`) are not yet on the port.
  - Conversion of "no rows = all": migration 125 adds the dry-run view `guardian_access_conversion_preview` (inserts nothing). Review per school before any insert.
- **Event inbox** (`lib/votel-events`, route `app/api/webhooks/votel-events/[schoolId]`): dark unless `GS_ENVIRONMENT=staging` and `VOTEL_EVENTS_ENABLED=true`. HMAC `X-GS-Signature: t=..,v1=..` (300 s), per-school secret by env-var reference (`VOTEL_EVENT_SECRET_*`, current + previous), idempotent on (school,event_id), ordered by version (kind pinned per object), rejects kept for audit, 503 for retry. Reconcile + health are pure helpers; applying reconcile plans is deferred.
- Migration `125_guardian_access_and_event_inbox.sql` (dashboards repo) applied to **staging DB only**. No endpoint rows exist, so nothing receives events.
- Tests: `npm run test:m1` (synthetic events, in-memory store). The Postgres store is type-checked but not yet exercised against the DB.
