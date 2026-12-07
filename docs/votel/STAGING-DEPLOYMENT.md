# Hosted staging — status (2026-12-07)

No credentials, tokens, passwords or magic links appear in this document.

## What is deployed
| Piece | Where | Notes |
|---|---|---|
| Database | Supabase project `growth-suite-staging` (ref `anfyqupiwzoeemgmdxhd`, us-east-1) | Isolated; neither existing Growth Suite DB is touched. |
| Parent portal | Vercel `gs-portal-staging`, branch `claude/zen-archimedes-uy1uw4` | Preview deployment, Vercel Authentication on. |
| Dashboards | Vercel `gs-dashboards-staging`, same branch name in the dashboards repo | Preview deployment, Vercel Authentication on. |

Both apps run with `GS_ENVIRONMENT=staging`; the boot guard refuses production env,
non-allow-listed DB hosts and forbidden vars (Stripe/Resend/GHL/demo bypass/cron).
Votel writes are disabled (`VOTEL_WRITES_ENABLED` unset).

## Database access
* Session pooler `aws-2-us-east-1.pooler.supabase.com:5432`, user `gs_app.<ref>`: connectivity, schema apply
  and seeding verified (provisioner in the portal build).
* Transaction pooler, same host, port 6543: verified. Probes P1–P8 PASS (parameterised statements,
  rollback/commit, concurrent idempotent inserts, CAS winner, tx-scoped advisory lock, mid-tx kill, school-scoped read).
* App `DATABASE_URL` still points at port 5432; switching to 6543 is optional and safe per the probes.
* Seeded: 2 synthetic schools (Maple Grove, Harbor Light; `sync_mode=off`, `require_staff_login=true`),
  4 parents, 4 students, staff per school, one historical form submission, one signed document.
  RLS enabled on every public table.

## Hosted browser checks (passed)
* Unauthenticated requests to both apps are redirected to Vercel login.
* Parent password sign-in (two-step) works; wrong password is refused; cookie set only on success.
* Parents see only their own family; the second Maple family and the Harbor parent see none of it.
* Staff magic-link sign-in works without GHL/Resend (link read from dashboards runtime logs);
  the link is single use (replay -> `/staff?err=expired`).
* A Maple staff session requesting the Harbor school is bounced to staff sign-in.
* Forms admin loads with the legacy historical form and its submission count.

## Not yet done (needs `VOTEL_API_KEY` on both Vercel projects, Preview scope)
Form discovery from Votel, publish/assign of a Votel-native form, prefill from the sandbox contact,
pending-submission behaviour with writes disabled, dashboard sync status for a live contact.

## Known notes
* Every push to the branch also builds a preview on the pre-existing production Vercel project
  `growth-suite-parent-portal`; that project was not modified.
* Production remediation plans (RLS, location-id session minting) remain plan-only.
