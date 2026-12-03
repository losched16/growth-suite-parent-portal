# Votel contact write-back: contract resolved, GHL-sync cleanup blocker resolved

Labels: **LIVE** = real Votel sandbox (fictional Sarah Johnson only), **REAL-DB** = disposable PostgreSQL 16, **BROWSER** = Playwright vs both Next apps, **MOCK** = local mock/in-process fake.

## 1. Documented contract (official sources)
- Docs pages for `PUT /api/leads/:lead_id` and `PATCH /api/leads/:lead_id/view` render their request body client-side; the published request schema is in the docs site's own static chunk (`/assets/js/399e394e.5602256c.js`, the Docusaurus/OpenAPI page data). No separate OpenAPI file is published (`/openapi.json`, `llms.txt` are not provided by docs.votel.ai).
- **Official schema, PATCH `/api/leads/{lead_id}/view`:** body `LeadViewUpdateRequest = { "updates": object }`, **`updates` required**, `additionalProperties: true`, "Field updates to apply". Path param `lead_id`. Auth: `X-API-Key` header (also accepts `Authorization` or `?sk=`). Responses: 200 (schema unspecified) / 422 `HTTPValidationError {detail:[{loc,msg,type,input,ctx}]}`.
- **Authentication confirmed:** our client sends `X-API-Key` exactly as documented; reads and writes were authenticated (the 422 is a body-validation error, not 401/403). In the sandbox the key is injected by the egress proxy.
- `GET /leads/{id}/view` `field_specs["custom_student_1_allergies"]` = `{type:"textarea", label:"Student 1 Allergies", required:false, readonly:false}` → `updates` keys are the flat field keys listed in `field_specs`.

## 2. The actual 422 (LIVE, sanitized, one deliberate reproduction with a no-op value; `live-422-evidence.json`)
Request body (value = the field's current value, so a no-op even if accepted): `{"custom_fields":{"custom_student_1_allergies":"<original:7ch>"}}`
```json
HTTP 422
{"detail":[{"type":"missing","loc":["body","updates"],"msg":"Field required","input":{"custom_fields":{"custom_student_1_allergies":"<original:7ch>"}}}]}
```
Cause: our earlier body used `custom_fields`; the endpoint requires `updates`. Contact, Michael and lead count verified unchanged after the reproduction. (The first sprint's two 422s are retained in `live-write-evidence-attempt1-422.json`; they only recorded the response schema, which is why the values were reproduced once.)

## 3. Verified live update + restore (LIVE; `live-write-evidence.json`; script `scripts/votel/live-write-test.mjs`)
Preflight: contact id exact, tag `sandbox-test`, account `30e29ef3-…` via workflow-trigger tenant, enabled triggers are form-only (no contact-change workflow; 0 workflow runs for the contact), snapshots of Sarah and Michael taken (outside the repo, mode 600), original value (7 chars) captured.
- `PATCH /api/leads/{sarah}/view` body `{"updates":{"custom_student_1_allergies":"LIVE-TEST <timestamp>"}}` → **200** `{"success":true,"updated_fields":["…"],"validation_errors":[]}`.
- Independent `GET /leads/{id}` (separate code path, not the client): field changed ✔; **only** `custom_fields.custom_student_1_allergies` differs ✔; contact id unchanged ✔; Student 2 (Lucas) fields unchanged ✔; Michael unchanged ✔; total leads 624 → 624 ✔; workflow runs for the contact 0 ✔.
- Restore `PATCH` with `{"updates":{"custom_student_1_allergies":"<original>"}}` → 200. Independent GET: field equals original ✔; **whole contact equals the pre-write snapshot** (excluding `updated_at`) ✔; Michael unchanged ✔; lead count 624 ✔.
- Script exit 0 only on all of the above (never on HTTP 200 alone). **Restoration: verified.** Total live writes this task: 2 (update + restore) plus 1 deliberate no-op 422 reproduction; nothing else was written anywhere.

## 4. Integration changes
- `lib/votel/client.ts`: `buildLeadWrite` → `{updates:{…}}`; wire-boundary guard: only `custom_[a-z0-9_]+` string-valued keys can ever be sent (email/phone/names/tags refused); a 200 with `success:false` or non-empty `validation_errors` is treated as a **rejection** (422, non-retryable); read-after-write remains what decides `synced`.
- Mocks/fixtures: e2e mock Votel now enforces the real contract and returns the real 422 body.
- Regression tests (`client.test.ts`): wire-level emulation of Votel's validation reproduces the original 422 for `{custom_fields}`, proves `{updates}` applies, pins the exact wire body, rejects non-custom keys before any request, and rejects `success:false`/`validation_errors` on 200.
- Failure/reconciliation behaviour re-verified: unit (64/64), REAL-DB (portal 34/34), BROWSER 12-step + 18 failure/isolation/login checks all PASS against the corrected contract (MOCK Votel).

## 5. GHL roster-sync blocker: resolved by prevention
Root hazard: `runGhlSync` DELETEs and re-INSERTs families/parents/students (preserving only what `DATA_PRESERVE` snapshots); the GHL contact webhook also overwrites parent fields. For a Votel school either would destroy or overwrite Votel-authoritative data. Instead of wiring cleanup SQL into that rebuild, a Votel school now **never enters** it:
- `growth-suite-dashboards/lib/votel/school-guard.ts` (`isVotelSchool` = row in `votel_school_accounts`; **fail closed** on DB error; returns false when the Votel tables don't exist, so legacy schools are unaffected before migration). Real bug found by the REAL-DB test and fixed: a single query naming the table errors at parse time when the migration is absent.
- Guard applied at **every** GHL entry point: `runGhlSync` (incl. dry-run), `createFamilyFromContact`, `createMissingEnrolledFamilies`, `createApplicantFamily`, `syncEnrolledFamilies`, `promoteParent2sForSchool`, `preEnrollProspects`, `backfillStudentIds`, `mirrorP2Tags`, `importGhlDocuments`, `syncGhlAttributes`; the 5-minute cron skips and logs Votel schools before any step; the four GHL webhooks (contact, applicant-invite, deposit, enroll) return 200 `skipped: votel school` (the contact webhook applies nothing). A static test fails if any listed entry point loses the guard.
- Optional DB backstop `votel_002_ghl_sync_backstop.sql` (**not applied anywhere**): two read-only CHECK triggers — a school can't be configured for Votel unless `schools.sync_mode='off'`, and sync can't be re-enabled while configured. No data writes; reversible (`votel_002_rollback.sql`). It attaches a trigger to the legacy `schools` table, so it is separate from the purely additive `votel_001` and needs your explicit decision.
- REAL-DB tests (dashboards 18/18): all 12 entry points refuse a Votel school with family graph, parent UUIDs, **password hashes** and Votel mappings byte-identical; a legacy school is not over-blocked; the real cron route skips a (mis)configured Votel school; backstop behaviour and rollback. Mutation check: removing the guard from `runGhlSync` makes the suite fail.
- Preservation of parent UUIDs, password hashes, student relationships, historical documents and form submissions is therefore by construction (no rebuild runs); the deferrable FKs and `votel_001_rebuild_cleanup.sql` remain as defence in depth for a school that is later moved back to GHL.
- Not guarded (by design, out of scope): operator scripts `scripts/setup-*.mjs` call lib functions that are now guarded; GHL-JWT dashboard SSO and non-roster GHL integrations (documented only).

## 6. Remaining blockers
**High**
1. Production database target unconfirmed (two Growth Suite Supabase projects); nothing applied anywhere real. 
2. Supabase transaction pooler (pgbouncer): the file-insert transaction and `to_regclass` guard queries are untested under pooler mode.
3. Decide whether to apply `votel_002` (touches a legacy table with triggers).
**Medium**
4. Votel file API unverified (files stay portal-side); conditional logic / validation rules not seen in any sandbox form.
5. `updated_fields` response is logged only; Votel validation semantics for per-field `field_specs` rules (e.g. required/readonly/type) beyond textarea are untested live. Only the one field was exercised live.
6. Reconcile cron route exists but is not scheduled in `vercel.json`.
7. Dashboard SSO still a GHL JWT; GHL attribute/other integrations remain for non-Votel schools.
**Low**
8. E2E uses a synthetic core schema; pre-existing `/forms-v2` "complete for 2026-27" display of a 2025-26 submission is unchanged legacy behaviour.

## 7. Recommendation
Write-back contract is now verified for custom fields; staging can proceed for **read + prefill + write-back of custom_* fields behind the existing flags (still OFF)** on a staging database once blockers 1–2 are confirmed. Next supported steps: one live test per additional field *type* the first school will actually use (dropdown, checkbox, date) on the same fictional contact, with the same script; then pooler-mode DB test on a staging Supabase branch.
