# Staging runbook — NOT deployed. Instructions only; env var NAMES only.

## 1. Isolation model
- Two **new, separate** Vercel projects (e.g. `gs-portal-staging`, `gs-dashboards-staging`), each with its own env set. Do **not** use Preview environments of the production projects: those inherit production Stripe/Resend/GHL tokens and `*_DEMO_BYPASS` vars (observed read-only via Vercel MCP metadata).
- New isolated Postgres (SUPABASE-IDENTITY-FINDINGS.md). Synthetic data only. Sandbox Votel account only.
- Deploy with the cron-free config: `vercel deploy --local-config vercel.staging.json` (both repos ship it). Leave `CRON_SECRET` unset so any cron route fails closed.
- Env names: `.env.staging.example` in each repo. Set `GS_ENVIRONMENT=staging`; the app then **refuses to boot** if the DB host is not in `STAGING_DB_HOST_ALLOWLIST`, a forbidden variable (Resend, Stripe, GHL, demo/dev bypass, CRON_SECRET) is set, `VERCEL_ENV=production`, writes are enabled without `VOTEL_WRITE_ALLOWLIST` + `VOTEL_SANDBOX_ACK=sandbox-only`, or `VOTEL_API_BASE` isn't Votel/local mock.
- Effect: no email/SMS, no payments, no GHL sync, no production DB, no scheduled jobs.

## 2. Database
Apply to the staging DB only: baseline → 056 staff login → `votel_001_foundation.sql` → `votel_002_ghl_sync_backstop.sql`. Seed synthetic school(s) with `require_staff_login=true`, `sync_mode='off'`, a `votel_school_accounts` row, parents with `votel_contact_id` pointing at the two sandbox contacts only.

## 3. Writes (default OFF)
Unset `VOTEL_WRITES_ENABLED` → submissions are recorded and show **pending**, nothing leaves the system. To allow sandbox writes later: `VOTEL_WRITES_ENABLED=true`, `VOTEL_WRITE_ALLOWLIST=<sandbox contact ids>`, `VOTEL_SANDBOX_ACK=sandbox-only`. Only `textarea` is enabled until the live plan is approved (`VOTEL_WRITE_TYPES` unset).

## 4. Staff login (no SSO dependency, no bypass)
Dashboard `/staff` → enter staff email → with no `RESEND_API_KEY` the single-use 15-minute link is printed in the **server log**; open it → `gsd_school_session`. Staging schools must have `require_staff_login=true`; otherwise `/school/{locationId}` auto-mints a session from the location id (legacy GHL-embed behaviour, unchanged in production).

## 5. Reconciliation (manual)
`POST /api/cron/votel-reconcile` with header `Authorization: Bearer $VOTEL_RECONCILE_SECRET` when you choose. No schedule.

## 6. Rollback
Delete the staging Vercel projects; drop the staging DB; `votel_002_rollback.sql` / `votel_001_rollback.sql` if you want to keep the DB.
