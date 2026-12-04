# Hosted staging — deployment status (2026-12-04)

## Created (staging only; nothing existing was modified)
| Resource | Identity | State |
|---|---|---|
| Supabase project **growth-suite-staging** | ref `anfyqupiwzoeemgmdxhd`, us-east-1, org `lhwlwbdkpnzucxywvbhk`, created by this session, quoted $0 (no cost form shown) | ACTIVE, **empty** (0 public tables, verified). Not either Growth Suite project. Role `gs_app` (LOGIN, owns `public`) created for the apps; Supabase's own `postgres` password is not changeable via the tooling. |
| Vercel `gs-portal-staging` | `prj_farYqZJblj7b3yJJYfwQ64bc1hoU`, team `clints-projects-2a091ff7`, repo `losched16/growth-suite-parent-portal` | Created. Vercel Authentication = **all deployments**. Env vars at **Preview scope only** (names in `.env.staging.example`; no Stripe/Resend/GHL/demo-bypass/CRON_SECRET). Build command runs `scripts/staging/provision.mjs` before `next build`. Node 22.x. |
| Vercel `gs-dashboards-staging` | `prj_8xjpJVM9o17SjA3fKIMHX6JoaiFc`, repo `losched16/growth-suite-dashboards` | Created, protected, Preview-scope env set. Not yet deployed (needs the database). |
Deployments are **Preview** (`VERCEL_ENV=preview`) from branch `claude/zen-archimedes-uy1uw4`; the existing boot guard is unchanged and passes. (An API-triggered deploy defaulted to target *production* in the new project; I cancelled it and use Git-triggered previews instead.)

## BLOCKED: database reachability from Vercel
Provisioning needs an IPv4 route to the new database. Observed from the Vercel build container (see build logs of `gs-portal-staging`):
- Direct host `db.anfyqupiwzoeemgmdxhd.supabase.co` resolves to **IPv6 only** → `ENETUNREACH` from Vercel.
- Supavisor pooler hosts `aws-0|1-<region>.pooler.supabase.com` (17 regions × 2 = 34) all answer `tenant/user not found` for this project **and for a second, unrelated active project** (control), so the pooler hostname for this organisation is not one of the standard `aws-N-<region>` names. The correct pooler host cannot be discovered through the Supabase/Vercel tooling available to me (no management-API token; MCP does not expose it).
**Owner action (30 seconds, not a secret):** Supabase dashboard → project *growth-suite-staging* → **Connect** → *Transaction pooler* → tell me the **host** (e.g. `aws-?-us-east-1.pooler.supabase.com`) and port. I then set `DATABASE_URL`/`STAGING_DB_HOST_ALLOWLIST`, redeploy, and the build provisions schema + seed + runs the pooler suite automatically.

## Ready and verified locally (REAL-DB, disposable Postgres)
- `scripts/staging/provision.mjs` end-to-end against a fresh DB: schema (113 tables) → synthetic seed (secret-derived passwords) → `votel_002` → `sync_mode='off'`, `require_staff_login=true` → RLS enabled on all tables → pooler probe P1–P8 all PASS (direct PG).
- Not yet run: hosted pooler probe, hosted browser tests.
