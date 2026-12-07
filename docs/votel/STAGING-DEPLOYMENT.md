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

## Votel-backed checks (passed once `VOTEL_API_KEY` was added to both projects, Preview scope)
* Form discovery (read-only) lists the account's 11 Votel forms with compatibility verdicts (8 compatible, 3 need fixes).
* Register -> review -> approve (with an allow-list of writable fields) -> assign to one family -> publish, all from the dashboards UI.
* The assigned form appears for that family's parent under `/forms-votel`; fields prefill from the real sandbox Votel contact;
  identity fields are locked.
* Submitting a changed answer lands as `pending / writes_disabled` in the staging DB and appears in the family's history;
  an independent read of the Votel contact confirms nothing was written.
* The staff sign-in link request is rate-limited per email (10 min); repeated test requests can hit it.

Still off by design: Votel writes (`VOTEL_WRITES_ENABLED` unset). Enabling them needs `VOTEL_WRITE_ALLOWLIST` and
`VOTEL_SANDBOX_ACK=sandbox-only` per the boot guard.

## Known notes
* Every push to the branch also builds a preview on the pre-existing production Vercel project
  `growth-suite-parent-portal`; that project was not modified.
* Production remediation plans (RLS, location-id session minting) remain plan-only.

## Final hosted validation (2026-12-07)

- Writes enabled in staging only (`VOTEL_WRITES_ENABLED`, `VOTEL_WRITE_ALLOWLIST` = the two sandbox contact IDs, `VOTEL_SANDBOX_ACK=sandbox-only`); boot guard passed.
- Both apps now use the Supabase transaction pooler (port 6543). Build probes P1–P8 (parameterised statements, rollback/commit, concurrent idempotent inserts → 1 row, concurrent CAS → 1 winner, tx-scoped lock, mid-tx kill, school-scoped reads) all PASS.
- The earlier pending test submission was quarantined (never synced; history kept, marked `no_changes` so the dashboard does not show a stale failure).
- Hosted browser test (dashboard login → published assignment → parent login → prefill from live Votel contact → edit Emma's allergy → submit) passed. Independent Votel read-back: only `custom_student_1_allergies` changed; the other student's fields and the second sandbox contact were identical; contact count and workflow runs unchanged (624 / 0 / 0). Dashboard showed 1/1 completed, "Synced to Votel (verified)". Original allergy restored and re-verified.
- Temporary automation bypass secrets revoked; Vercel Authentication remains on.
