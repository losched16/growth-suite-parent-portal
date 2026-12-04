> **See `VALIDATION-SPRINT-REPORT.md` first — it supersedes stale sections below.**

# Votel migration: status, tested vs proposed

Branch `claude/zen-archimedes-uy1uw4` in both repos. Nothing deployed, no production migration, no live write executed.

## Tested (automated, mocks/synthetic fixtures + read-only live GETs)
- Phase 1 read-only API verification: `scripts/votel/verify-api.mjs` → redacted fixtures in `scripts/votel/fixtures/redacted/` (11 calls, all 200). See `api-capability-matrix.md`.
- `lib/votel/*` domain logic: client, schema adapter, authz, prefill, submit, sync/reconcile. `npm run test:votel` → 44/44 (portal), 5/5 (dashboards admin helpers). tsc + build clean in both.
- Security properties R1–R7 (other family inaccessible, sibling/unmapped fields, browser contact-id ignored, failed CRM update never `synced`, duplicate retry, history/credentials untouched by migration).

## Proposed / NOT verified
- `lib/votel/pg-repo.ts`, `dashboards lib/votel/admin-queries.ts`: SQL never run against a database.
- `proposed-migrations/votel_001_foundation.sql`: additive; NOT applied anywhere.
- Votel update request body (`PATCH /leads/{id}/view`, body `{custom_fields}`) is a guess. Only `scripts/votel/live-write-test.mjs` can verify it.
- PoC portal route + staging admin screen: flag-gated, hard-off on `VERCEL_ENV=production`; rendered only by build/tests, not exercised against live Votel.
- Native Votel submission recording: unproven.

## Live write test: NOT EXECUTED — awaiting explicit approval
Dry run only. To execute (sandbox contact Sarah Johnson, Student 1 allergies only, restores original):
`VOTEL_LIVE_WRITE_APPROVED=8369e2c4-4f66-41c4-8f0f-98684d69815f node scripts/votel/live-write-test.mjs --execute`
Requires `sandbox-test` tag and a one-contact allowlist; writes a probe, reads back, restores.

## Docs
`api-capability-matrix.md` · `dependency-inventory.md` · `form-compatibility-report.md` · `security-and-data-preservation.md` · `BLOCKERS.md`

## Hosted staging
See docs/votel/STAGING-DEPLOYMENT.md (written after deployment).
