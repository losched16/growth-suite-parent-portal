# Hosted staging — what is blocked and the exact owner actions (no credentials in this file)

## State
| Item | Status |
|---|---|
| Live field tests | Paused at a stop condition — decision needed (LIVE-FIELD-TEST-RESULTS.md) |
| Isolated staging DB | **Not available.** No dedicated Growth Suite staging project exists in the Supabase org. `familyos-staging` (`urifknwzvoypslpycgvk`) is another product's database (families/routines/media tables) — **not used, not modified**. Creating a project is a billable action I did not take unprompted. |
| Provision script | Ready + tested locally: `scripts/votel/e2e/seed.mjs` (hosted mode). Refuses unless host ∈ `STAGING_DB_HOST_ALLOWLIST`, host/user contains `STAGING_EXPECTED_PROJECT_REF`, `STAGING_PROVISION=ack-isolated-staging`, no non-synthetic schools, credentials file outside the repo. Generates random passwords (never committed). |
| Vercel projects | Not created (no staging DB yet). Team available: `clints-projects-2a091ff7`. |
| Pooler suite | Waiting on the staging DB. `scripts/votel/pooler-check.mjs` ready. |

## Owner actions (in order)
1. **Create a new Supabase project** "growth-suite-staging" (any region, same org). Give me the **project ref** and tell me to proceed (or add a connection string via the secure credential form — never paste into chat/GitHub). I will verify ref/host, confirm it is empty, then apply baseline → 056 → votel_001 → votel_002 → seed, run the pooler suite.
2. **Decide the live-test stop condition** (null ≡ absent?).
3. **Vercel access**: confirm I may create `gs-portal-staging` and `gs-dashboards-staging` in team `clints-projects-2a091ff7`, with Vercel Authentication (deployment protection) = "All deployments", linked to the GitHub repos on branch `claude/zen-archimedes-uy1uw4`.
4. **Votel sandbox API key** for the staging env vars (via the secure credential form on the Vercel project, Preview scope).

## VERCEL_ENV resolution (no weakening of the guard)
The boot guard keeps rejecting `VERCEL_ENV=production`. Supported way to satisfy it: in each dedicated staging project, **deploy as Preview only** (`vercel deploy`, never `--prod`; connect Git so the branch `claude/zen-archimedes-uy1uw4` builds as a Preview), set all env vars at **Preview** scope only, leave Production scope empty, and give the Preview branch a stable alias. `VERCEL_ENV` is then `preview`, and the guard still additionally requires `GS_ENVIRONMENT=staging`, an allow-listed DB host and no forbidden variables. Do not "promote to production" in those projects.
