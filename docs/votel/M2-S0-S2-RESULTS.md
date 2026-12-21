# M2 · S0–S2 results (synthetic enrollment demo)

Scope delivered: **S0–S2 only**. S3–S7 are not started and will not be until this is reviewed.
Branch `claude/zen-archimedes-uy1uw4` (master merged in earlier; nothing merged to master; nothing deployed; no hosted DB touched).

## What exists
| Area | Files |
|---|---|
| Requirement model (pure) | `lib/enrollment-requirements/{types,packet,resolve,state,progress}.ts` |
| Persistence ports | `repo.ts` (ports + in-memory), `pg-repo.ts` (Postgres, **local-tested only**), `materialize.ts`, `transition.ts` (only write path) |
| Read path | `service.ts` (`loadChildren`, `loadEnrollmentView`) |
| Local-only migration | `docs/votel/proposed-migrations/m2_001_enrollment_requirements.sql` (**not applied to any hosted DB**) |
| Port extension (additive) | `lib/school-data/port.ts`: `'fixture'` adapter kind; optional `program`, `gradeAtEntry`, `enrollmentType` on `EnrollmentRecord`. `schoolDataFor()` untouched. |
| Synthetic data + adapter | `lib/school-data/fixtures/{synthetic-schools,seed-requirements}.ts`, `fixture-adapter.ts`, `fixture-guard.ts` |
| Demo UI | `app/enrollment-demo/**`, `app/api/enrollment-demo/{login,logout}`, `lib/enrollment-demo/*`; `proxy.ts` matcher exclusion for the two demo paths |
| Screenshots | `docs/votel/m2-screenshots/*.png` |

## Decisions implemented
* **Requirements live in portal extensions**, not in native multiselects. Assignments reference native Student/Enrollment by UUID + permanent id only; no second student database.
* **Versioned packets**: `publishPacket` yields immutable, frozen versions; assignments freeze a template snapshot + `packetVersion`; an enrollment is pinned to the version it was first assigned from (re-materializing from another version is refused). DB triggers enforce the same (published packet immutable, snapshot immutable).
* **Completion policies** (per requirement): auto on valid submission · submission + staff review · verified external evidence · staff manual. `ALLOWED_POLICIES` forbids e.g. a payment or contract completing from a browser claim or a staff click. Parents can only `start`/`submit`; an exhaustive test proves a guardian cannot complete/approve/waive/review/expire/reopen in any state × policy. Waivers/corrections/reopen need a reason + identified staff; every transition writes an audit entry (append-only table).
* States: not started, in progress, submitted, under review, corrections required, completed, waived, expired.
* Targeting: school × academic year × program × grade × new/returning, plus per-student exceptions (exclude / include; conflicts reported). A rule on a fact the enrollment lacks is **reported, never guessed**.
* **Authorization**: fixture adapter uses `decideAccess` in **strict default-deny**. Shared CRM contact / surname / family grants nothing. Not-found, unauthorized, other-school, unknown ids and invalid references are indistinguishable (`not_found`).
* **Fixture/demo unavailable to production**: requires `ENROLLMENT_DEMO=true` AND not `VERCEL_ENV`/`GS_ENVIRONMENT` = production AND (`GS_ENVIRONMENT=staging` or NODE_ENV development/test) AND a synthetic school id. Verified: a production build with the flag on returns 404 for the page and the login route. The demo uses its own signed cookie (never a portal session).

## Test results
| Suite | Result |
|---|---|
| `npm run test:m1` (now incl. 37 new tests) | **121 / 121 pass** |
| `npm run test:votel` | 85 / 85 pass |
| `npx tsc --noEmit` | clean |
| `next build` (dummy env) | succeeds; demo routes present |
| `npm run test:m2-pg` on disposable local Postgres 16 (migration applied twice = idempotent) | **4 / 4 pass**: PG repo ≡ in-memory repo through the real read path; school scoping; optimistic transitions; DB immutability / append-only / reasoned-waiver / staff-id checks; school delete cascades only its rows |
| Browser (Playwright, `next dev`) | all personas below confirmed over real HTTP |

### Guardian authorization results
| Guardian | Sees | Result |
|---|---|---|
| Ana | Mateo, Sofia (Ghost excluded: malformed permanent id even though she has an active row) | ✔ |
| Ben | Mateo only (Sofia revoked → direct URL = not found) | ✔ |
| Carla / Dev | Noah (Dev **view-only**: no submit_forms; banner shown) | ✔ |
| Uma (shares CRM contact links with Mateo & Noah, pending row) | nothing; empty state; direct URLs = not found | ✔ |
| Omar (other school) | Priya only; Maple students = not found; Ana in Harbor context = empty | ✔ |
Also tested: revoked/pending/expired/not-yet-effective rows, missing row, wrong-school forged row, unknown parent, permission granularity, native UUID not accepted as a lookup key, forged/unsigned demo cookie.

Synthetic cases covered: siblings with different requirements · one student with two academic-year enrollments · returning (Sofia) and new (Mateo) · unauthorized guardian · guardian from another school · enrollment with a dangling Student reference (never returned) · student with invalid id · enrollment with completed + outstanding requirements · packet v1→v2 with Noah pinned to v1 + an individual exception.

## Screenshots (`docs/votel/m2-screenshots/`)
00 picker · 01 Ana's children · 02 Mateo checklist (new) · 03 Sofia checklist (returning) · 04 Sofia 2025-26 · 05 Dev view-only on Noah (v1) · 06 Uma empty · 07 unauthorized direct URL · 08 Omar · 09 Ben · 10 loading · 11 error. (Round "N" badge is the Next dev indicator.)

## Known limitations / blockers
* Next returns HTTP 200 (not 404) for `notFound()` once streaming starts; the body is the identical not-found UI for every miss, so no oracle, but a real 404 status needs a route-level check when this is productionized.
* No forms/contract/payment actions yet (S3+); "Start form" is a disabled placeholder. Evidence verification is modeled but only fed by seed data.
* Fixture "native" data is hand-shaped to the documented Student/Enrollment fields, not yet read through the sandbox text parser; the two Votel blockers (formatted-text MCP; broad credential) are unchanged and still gate any live native adapter.
* PG repo and migration are proven on local Postgres only. `proposed-migrations/` is intentionally not in the dashboards repo (unchanged, read-only).

## Enabling staging DB tests safely (you run these; Claude has no staging password)
Verify the project **before** running anything:
1. Open the Supabase dashboard → select the project → **Project Settings → General**. Confirm *Reference ID* is exactly `anfyqupiwzoeemgmdxhd` and the name is `growth-suite-staging`. The URL should be `supabase.com/dashboard/project/anfyqupiwzoeemgmdxhd`. If it is either of `qrvmigltjtbpgwwlqfwk` or `yontbegixkdyjypkdntk` (refused refs), **stop**.
2. In that project's SQL editor run `select current_database(), (select count(*) from schools) as schools;` — expect a tiny count (≈2). A large count means wrong project: stop.
3. Run `scripts/pgstore-it/staging-role.sql` there, replacing `:'pgit_password'` with a new throwaway password typed only in the editor.
4. On your computer: `scripts/pgstore-it/run-staging.sh` (hidden prompt for the `pgit_role` URL). The guard re-verifies the ref and DB identity and refuses otherwise.
5. Share pass/fail output, then run `scripts/pgstore-it/staging-role-drop.sql`.
**Do not apply `m2_001_enrollment_requirements.sql` to staging yet**; that needs its own review once the role path is proven (the existing role is scoped to the event tables and `pgit-%` schools only).

## Recommended next slice (S3, after your review)
Form requirement end-to-end on the fixture adapter: server-validated submission → `submit` transition (auto vs staff-review policy), correction/resubmit loop, staff-side review actions with audit, evidence-verification intake interface (system actor) — still synthetic, still no hosted writes.
