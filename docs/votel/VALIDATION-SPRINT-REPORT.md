# Validation Sprint Report (supersedes stale sections of the earlier docs)

Every result below is labelled by what actually ran: **LIVE** (real Votel sandbox), **REAL-DB** (real local PostgreSQL 16, real SQL), **BROWSER** (Playwright against both Next apps), **MOCK** (in-process fakes or the local mock Votel). Nothing touched a production database, production credential, real contact, GHL, or any communication/payment path.

## 1. Live write test — **FAILED, no data changed**
- Target: Sarah Johnson `8369e2c4-…815f`, field `custom_student_1_allergies`, sandbox credentials only. All preflight guards passed (tag `sandbox-test`, exact IDs, trigger tenant check, 0 workflow runs, non-empty original retained).
- Executed once (`--execute`): `PATCH /api/leads/{id}/view` with body `{"custom_fields":{…}}` → **HTTP 422** (`{detail:[{type,loc,msg,input}]}`), two attempts recorded in `live-write-evidence.json`.
- Post-check: contact, Michael, Lucas and total lead count unchanged; no workflow runs; nothing to restore. Exit status non-zero; no success claimed.
- **The real Votel update contract is still UNKNOWN.** A replay to read the 422 `loc`/`msg` was blocked by the permission classifier; I did not work around it. Further live attempts require explicit user approval. **Everything below that depends on the update call used the repo's ASSUMED contract against a MOCK.**

## 2. Database layer — REAL-DB (disposable Postgres 16, 127.0.0.1:55432)
- `votel_001_foundation.sql` applied (additive, zero ALTERs; all FKs into GHL-rebuilt tables are DEFERRABLE INITIALLY DEFERRED).
- Portal `npm run test:votel:db`: 34/34. Dashboards: 10/10. Covers mappings, import versioning, assignments, submissions, CAS transitions, idempotency (unique index), concurrency, failed sync + retry/backoff, cross-school and cross-family isolation, rollback SQL, GHL-rebuild simulation + cleanup SQL, file storage/authorisation.
- Real bug found and fixed: impossible dates (e.g. 2026-02-30) were accepted (JS Date rollover) → `isRealDate`.

## 3. Native form compatibility (12 sandbox forms) — see `form-compatibility-report.md` + `compat.test.ts` (MOCK/unit)
- 9 of 12 adapt cleanly; 3 are rejected with explicit reasons (payment/tuition forms ×2 and one with an unsupported element). Payment forms are deferred and rejected as instructed.
- Nothing is silently dropped: every node is either rendered, consumed (submit button) or rejected with a code; unknown node properties, validation patterns and conditional-visibility are **rejected**, not ignored.
- `full_name` supported only where unambiguous; file_upload supported portal-side (type/size/count validation, sanitised names, SHA-256, DB storage, owner-only download). **Votel has no verified file API**, so files are kept in the portal and are not synced to Votel.
- Not observed in any sandbox form (so unverified): conditional logic, regex/min-max validation, signatures with real Votel payloads, multi-select/radio group variants beyond those present.

## 4. Browser end-to-end — BROWSER + REAL-DB + **MOCK Votel** (`scripts/votel/e2e/`)
Fictional fixtures (2 schools, 3 families, real scrypt hashes). Writes go to the local mock only.
12-step flow, all PASS: discover → approve (explicit writable fields) → assign/publish → existing-hash login (hash and parent UUID unchanged) → list → native-schema render → Votel-prefill → permitted-field edit → update service (exactly one field written, status `synced`) → dashboard shows 1/2 completed → legacy history still open → completed form not re-offered.
Failure scenarios, all PASS: Votel down at prefill (graceful notice); Votel down at submit (persisted, `failed`, retry-able, contact untouched); repeated submit (1 row, 1 write); concurrent contact change (unrelated field not clobbered); 500-but-applied (reconciled by read-after-write); 200-but-ignored (**not** reported synced); other-school parent 404; cross-family isolation; tampered ids refused (400, no write); unauthenticated refused.
**Real defects found by the browser run and fixed:** (a) read-only/locked fields were posted back by the browser and the server correctly rejected the whole submission as tampering — the renderer now keeps locks and does not post locked fields for Votel forms (`keepLocks`); verified by step 7b/8. Screenshots: `docs/votel/screenshots/` (admin publishing, parent prefilled form, dashboard completion, history, failure state).

## 5. Login preservation — BROWSER + REAL-DB (synthetic accounts only)
Existing password hash logs in with no reset; parent UUID/family/school unchanged after the full run; family-student relationships and the co-parent per-student restriction intact; wrong password rejected; per-school branding correct for both schools; historical submission and signed document intact. No real parent record accessed.

## 6. Test totals
Portal unit 60/60; portal REAL-DB 34/34; dashboards unit 5/5 (+1); dashboards REAL-DB 10/10; `tsc` clean (portal); browser 12-step 14/14 assertions, failures/login 21/21.

## 7. Remaining blockers (by severity)
**Critical (block staging write-back)**
1. Votel update contract unknown (PATCH `/leads/{id}/view` → 422). All write behaviour is validated only against an assumed contract.
2. GHL sync rebuild: the dashboards sync deletes/reinserts families/parents/students under the same IDs. Mitigated by deferrable FKs and a separate contact table, but `votel_001_rebuild_cleanup.sql` is **not yet wired** into `run-ghl-sync.ts`.
**High**
3. Production DB target unconfirmed (two Growth Suite Supabase projects); migration not applied anywhere real.
4. Production uses the Supabase transaction pooler (pgbouncer): the multi-statement file-insert transaction and any prepared statements need a pooler-mode test.
5. Dashboard SSO is still a GHL JWT (documented only; out of scope).
**Medium**
6. Files are not synced to Votel (no verified API); conditional logic/validation rules unverified against real forms.
7. Reconcile cron route exists but is not in `vercel.json` (intentionally off).
8. Legacy `/forms-v2` reports a 2025-26 submission as "complete for 2026-27" (pre-existing behaviour, not changed).
**Low**
9. E2E uses a synthetic core schema (`scripts/votel/e2e/core-schema.sql`) because the base legacy migrations are not in the repos; behaviour of untouched legacy pages is not proven by it.

## 8. Staging-readiness recommendation
**Not ready for write-back staging. Ready for read-only/prefill staging behind flags.** Gate to write-back: (1) obtain the real update contract — with your approval, either re-read the 422 detail or use Votel's own UI/network trace — then re-run `live-write-test.mjs` to a full PASS; (2) wire the rebuild-cleanup SQL into the GHL sync and re-run the REAL-DB suite; (3) confirm the target Supabase project and test under the pooler. Production flags remain OFF; no PR, merge, deploy or GHL change was made.
