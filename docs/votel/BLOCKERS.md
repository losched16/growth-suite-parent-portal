> Supersedes earlier lists. See VALIDATION-SPRINT-REPORT.md for history.

# Prevents STAGING (owner actions)
1. Create/confirm an isolated staging Postgres (not production) and give its host for `STAGING_DB_HOST_ALLOWLIST` — SUPABASE-IDENTITY-FINDINGS.md.
2. Create two separate Vercel staging projects with the env names in `.env.staging.example`; deploy with `vercel.staging.json` (no crons).
3. Sandbox Votel API key for the staging env.
4. (Optional) approve the live plan to enable non-textarea types: LIVE-FIELD-TEST-PLAN-PROPOSED.md.
Not blockers: Votel SSO question; pooler run (fallback: direct connection string).

# Prevents PRODUCTION
1. Production DB identity unconfirmed; RLS disabled on 139 tables (CRITICAL advisory) in the likely-live project.
2. votel_001 / votel_002 never applied outside disposable DBs; conditions in POOLER-AND-BACKSTOP-RESULTS.md.
3. Live write semantics unverified except textarea: clearing (`""` vs `null`), multiselect format, date/number/phone/dropdown behaviour.
4. Production `VOTEL_API_KEY` scope/permissions; rate limits/pagination unknown.
5. Dashboard `/school/{locationId}` auto-mint trust model (pre-existing) vs `require_staff_login`; SSO decision.
6. Verified email-change process not built (EMAIL-CHANGE-DESIGN.md).
7. Conditional logic, signatures, validation rules not supported/verified; payments forms deferred; files stay portal-side (no Votel-native file storage claimed).
8. Votel contact deep-link URL unknown; parity for tags/pipelines/conversations/email unverified.
9. Pooler run on real Supabase pooler not done.
