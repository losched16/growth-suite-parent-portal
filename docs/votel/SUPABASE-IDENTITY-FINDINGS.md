# Supabase project identity — read-only findings (no migration applied to either project)

Method: Supabase MCP `list_projects`, `list_tables`, `list_migrations`, read-only `SELECT` counts; Vercel MCP `filter_project_envs` (names/metadata only). No credentials read or printed. No DDL/DML executed.

| Project ref | Observation | Conclusion |
|---|---|---|
| `qrvmigltjtbpgwwlqfwk` | populated schema, real row counts across schools/families/parents/students | **Likely the live database** — NOT confirmed |
| `yontbegixkdyjypkdntk` | schema copy, effectively empty | Candidate for staging **only after** the confirmation below; not used |

**Production identity is UNCONFIRMED.** The production `DATABASE_URL` in Vercel is a sensitive variable and cannot be read back, so neither project was matched to it. I did not guess.

## Confirmation procedure (owner, ~2 minutes, no credential disclosure)
1. Vercel → each project (portal, dashboards) → Settings → Environment Variables → `DATABASE_URL` (Production) → note the **host** only (`db.<ref>.supabase.co` or `aws-*-<region>.pooler.supabase.com` with user `postgres.<ref>`). The ref is the project ref.
2. Supabase dashboard → the matching project → Settings → Database → confirm the same ref.
3. Record the result here; every migration/staging step must then use a *different* ref (or a branch).

## Staging database requirements
- A database that is **not** the production ref. Preferred: a new Supabase project dedicated to staging (empty), or a Supabase **branch** of a project with data-less schema. Do not reuse the "empty copy" unless step 1–3 prove it is not production-linked to anything (it has no data, but it may be referenced by an env var).
- Apply in order: baseline schema → `…/056` staff-login migration (already in dash repo) → `votel_001_foundation.sql` → `votel_002_ghl_sync_backstop.sql` (staging only). Rollbacks: `votel_002_rollback.sql`, `votel_001_rollback.sql`.
- Staging app refuses to boot unless the DB host is in `STAGING_DB_HOST_ALLOWLIST` (see STAGING-RUNBOOK.md).
- Seed only with `scripts/votel/e2e/seed.mjs`-style synthetic data (no production data copies).

## Advisory (CRITICAL — reported, NOT remediated)
`get_advisors` on `qrvmigltjtbpgwwlqfwk`: **Row Level Security disabled on 139 public tables** (rls_disabled_in_public). If PostgREST exposes the `public` schema to the anon key, those tables are readable/writable by anyone holding that key. I made no change. Recommended (owner decision, separate change window): confirm whether the Data API is exposed; if not needed, disable it for `public` or enable RLS with deny-all policies on all tables (the app uses a server-side Postgres connection and bypasses RLS via the owner role). This should be reviewed **before production cutover**, independent of Votel.
