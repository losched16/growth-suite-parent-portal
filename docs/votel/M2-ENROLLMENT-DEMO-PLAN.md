# M2 — First integrated enrollment demonstration (staging) — implementation PLAN

Status: **planning only.** No code, migration, deployment or CRM write accompanies this document. Date: 2026-12-21.
Constraints honoured by the plan: synthetic fixtures behind `SchoolDataPort`; no second authoritative student database; no live CRM writes; no production data/migrations/deployments/merges; the broad MCP credential is never deployed; strict guardian mode is not enabled for any live school; existing functionality is preserved (all new routes/flags are additive and off by default).

## 0. Where we start (verified 2026-12-21)
- Branch `claude/zen-archimedes-uy1uw4` = M1 + MCP PoC + parser PoC + pgEventStore harness (84/84 `test:m1`; harness 12/12 locally; staging run awaiting operator, see `PGSTORE-STAGING-TEST-PLAN.md`). No commits by others since the last session; dashboards branch unchanged.
- `origin/master` has 8 newer portal commits (forms-before-enrolled gating, pushed-form highlighting, FACTS tuition notification, start-date fallback). **No file overlaps** with our branch, but our branch has not been merged/rebased onto master (merges are not authorized). The demo is built on our branch; reconcile with master when you authorize it.
- `schoolDataFor()` is **not consumed by any page yet** (M1 delivered the port only). The Native Students/Applications/Enrollments are readable only via the sandbox text parser (not for production).

## 1. What already exists vs what the 10 steps need
| # | Step | Exists today | Gap for the demo |
|---|---|---|---|
| 1 | Parent authenticates | `lib/auth/*` (magic link, password), JWT `gspp_parent_session`, `readSessionFresh()` | Reuse as is. Staging-only demo parent seeded in a synthetic school. |
| 2 | Sees authorized children | Legacy `loadStudentsForFamily` + `family-scope` (no rows = all). M1 `guardian-access` (strict = default-deny via `guardian_student_access`) and `SchoolDataPort.listStudentsForGuardian` | **New page reads ONLY through the port.** Synthetic school runs `strict` mode (allowed: it is not a live school). Listing sites are not on the port yet (M1 caveat) — this page is the first. |
| 3 | Selects a child | `?student=` selector patterns in forms-v2 | Selector is an untrusted hint; re-authorized by `getStudent(ctx, key)` on every request. |
| 4 | Retrieves the child's Enrollment | Port has `listEnrollments`; legacy adapter throws `not_supported` | **`FixtureNativeAdapter`** (kind `native-mcp`-shaped, backed by synthetic records validated by `lib/native-mcp/validate.ts`) implements it. |
| 5 | Sees assigned requirements | Nothing (design only: `forms-and-requirements-architecture.md` §4) | **Portal-owned requirement tables in Supabase** (§3) + read path. Assignment source: synthetic Enrollment's "Forms Required" list (read) → requirement rows. |
| 6 | Imports and renders a native form | `lib/votel/form-adapter.ts` (reject-never-drop), approved-import store, `FormRenderer`, `forms-votel/[assignmentId]` | Reuse adapter + renderer. Source = recorded Votel form fixture (no live call); **pin `form_version`/`schemaHash`** on the requirement. |
| 7 | Prefilled with authorized student info | `lib/votel/prefill.ts` (contact-field based) | **New port-based prefill**: values computed server-side from the authorized `StudentRecord`/`EnrollmentRecord`; out-of-scope fields omitted (not blanked). |
| 8 | Parent submits | `app/api/votel-forms/submit` (strict parse, validation, idempotent persist, then **CRM sync**) and master's 2,160-line `portal-forms/submit` (**GHL writeback**) | **New narrow submit route** reusing the strict-parse/validate code, with *no sync step* and a test that any CRM client call fails the run. Do NOT reuse the legacy route. |
| 9 | Server validates and processes | Strict parsing, per-block validation, idempotency key | Add: target (student/enrollment/requirement) derived from session + port, never from the request; pinned-version check; unique idempotency per (requirement, student, form version). |
| 10 | Requirement status updates | — | State machine in one DB transaction with the submission (`not_started → submitted/complete`), history row, guardians cannot set `complete`/`waived` directly. |

## 2. Architecture for the demo
```
Browser ──► /enrollment (new, flagged) ──► session ► requireGuardianContext
                                               │
                    SchoolDataPort (kind: fixture|legacy)  ◄── factory chooses per school (staging: synthetic school = fixture)
                    ├─ listStudentsForGuardian / getStudent       (applies guardian_student_access itself)
                    └─ listEnrollments(ctx, studentKey)
                                               │
              RequirementService (portal-owned, Supabase) ─ reads/creates requirement rows keyed to native/permanent ids
              FormService  (import via lib/votel/form-adapter, pinned version, rendered by existing FormRenderer)
              SubmissionService (strict parse → validate → one tx: submission + requirement state + history) ── NO CRM client
```
Transport independence: nothing above the port knows whether data came from fixtures, the sandbox text transport, structured MCP or REST (`TRANSPORT-ALTERNATIVES.md`). The Supabase tables hold only **application-specific state** (requirements, submissions, files, audit) and **references** (native UUIDs, permanent ids); no student/enrollment attributes are copied as authoritative data. Prefill reads through the port per request.

## 3. Proposed data model (additive, staging only, NOT applied — go in the dashboards repo's migrations when authorized)
- `enrollment_requirement(id, school_id, requirement_key, kind check in (form,contract,document_upload,payment,staff_approval,manual), student_permanent_id, student_object_id, enrollment_permanent_id, enrollment_object_id, form_ref, form_version, schema_hash, state check in (not_started,in_progress,submitted,pending_review,complete,rejected,waived,expired), required, due_at, depends_on text[], completed_at, completed_by_kind, created_at, updated_at, unique(school_id, enrollment_object_id, requirement_key))`
- `enrollment_requirement_history(id, requirement_id, school_id, from_state, to_state, actor_kind, actor_id, reason, at)`
- `enrollment_form_submission(id, school_id, requirement_id, student_object_id, enrollment_object_id, form_ref, form_version, schema_hash, answers jsonb, idempotency_key, status, submitted_by_parent_id, submitted_at, unique(school_id, idempotency_key), unique(requirement_id, form_version, student_object_id) where status<>'void')` + RLS enabled, no anon policies, school-scoped access in code like M1.
Only kind `form` is implemented in M2 (other kinds reserved, contracts explicitly out of scope).

## 4. Work breakdown (each slice independently shippable, all behind `ENROLLMENT_DEMO=true` + `GS_ENVIRONMENT=staging`, hard-off in production like `votelPortalEnabled()`)
| Slice | Deliverable | Tests |
|---|---|---|
| S0 Fixtures + `FixtureNativeAdapter` | synthetic school/parents/students/enrollments/forms (two families, siblings, one parent restricted to one child, one cross-family decoy) passed through `validateNative`; adapter implements `SchoolDataPort` incl. enrollments | adapter contract tests (same suite the legacy adapter passes), no-existence-oracle, invalid/ambiguous records are not shown |
| S1 Children page | `/enrollment` lists authorized children via the port; strict-mode synthetic school | A can't see B's kids; restricted parent sees one; revoked access disappears immediately |
| S2 Enrollment + requirements read | selected child → enrollment(s) by academic year → requirement rows (created idempotently from the fixture's required-forms list) | wrong-student selector → 404 (not 403); requirement belongs to the enrollment's student |
| S3 Form import + render | recorded Votel form → adapter report must be `ok`; version/schema hash pinned; rendered with existing `FormRenderer` | adapter reject-never-drop; changed form version detected, not silently applied |
| S4 Prefill | port-based prefill; sibling data never in HTML | HTML snapshot assertions for sibling absence |
| S5 Submit + status | narrow route; one transaction; idempotent; history | unknown/smuggled keys rejected; client-supplied student/enrollment/contact ids ignored; duplicate retry returns stored outcome; concurrent double submit → one row; guardian cannot set `complete`; **CRM-call tripwire** (any client call throws) |
| S6 Integration + E2E | in-memory E2E for all 10 steps; Postgres integration on the disposable local DB (same guard/harness pattern as pgEventStore); Playwright run against local build with fixture mode | 10-step journey test; tenant isolation; rollback atomicity |
| S7 Staging acceptance | extend `STAGING-ACCEPTANCE-SCRIPT.md` (synthetic school only) | manual script + operator sign-off |

## 5. Security invariants (each gets a test)
1. Every authority (school, parent, student, enrollment, requirement) is derived server-side from session + port; request ids are selectors only.
2. Authorization = `guardian_student_access` via the port; CRM associations, shared contacts and URL/hidden fields never grant access.
3. No CRM/Votel write path exists in the new routes; `VOTEL_WRITES_ENABLED` is irrelevant to them; a tripwire client proves it.
4. Fail closed on adapter issues: a record with an unresolved/ambiguous relationship is hidden, not guessed.
5. Pinned `form_version`/`schema_hash`; hidden-by-condition answers stripped server-side; file handling (if any) out of scope for M2.
6. Idempotency + one-transaction state change; history append-only; completion computed server-side only.
7. Demo hard-off in production; synthetic school id allow-list; no real-school data.
8. The broad MCP credential is not used or deployed; M2 uses fixtures only.

## 6. Risks / blockers
- **Votel blockers unchanged** (structured output, scoped read-only credential) — M2 deliberately does not depend on them; it proves the portal side so that swapping `FixtureNativeAdapter` for a structured/REST adapter is the only change.
- Staging migrations: tables above require applying a migration to the staging DB (needs your approval + the pgEventStore staging role/branch decision). Until then S5/S6 run against the disposable local Postgres.
- Branch divergence with `master` (8 forms commits). Needed to avoid building the demo against stale forms code once merging is authorized.
- Strict-mode listing caveat: other pages still use legacy scoping; the demo page is the first port consumer — do not enable strict for live schools.
- Native form capabilities: no repeatable child groups, no verified prefill, contact writes before workflows — all handled by portal-rendered definitions per the forms architecture decision.

## 7. Acceptance (maps 1:1 to your 10 steps)
Automated: a single journey test (parent A signs in → sees only authorized children → selects child 1 → enrollment returned → requirements listed → form imported with ok report → prefilled with child 1's data and none of child 2's → submit → server validates → requirement `submitted` (or `complete` after review rule) with history) plus negative suites (parent B, restricted parent, tampered ids, duplicate submit, version change, CRM tripwire). Manual: staging script on the synthetic school.

## 8. Decisions needed from you
1. Approve applying the proposed tables to **staging only** (or keep S5/S6 local until the staging role/branch exists).
2. Should requirements be *derived* from the Enrollment's "Forms Required" list (assumed here) or defined portal-side per school/year?
3. Authorize reconciling our branch with `master` (merge or rebase) before S3, or keep building on our branch.
4. Completion rule for demo forms: `submitted → complete` automatically, or require staff review (`pending_review`)?
