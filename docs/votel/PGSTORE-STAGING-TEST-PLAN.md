# pgEventStore end-to-end test against staging — PROPOSAL (not run)

Target: Supabase project `anfyqupiwzoeemgmdxhd` (staging only; migration 125 already applied). No secrets are read or written by this plan; the connection string is supplied by the operator at run time.

## Safety design
1. **Opt-in harness, off by default**: `lib/votel-events/__tests__/pg-store.integration.test.ts`, skipped unless `PG_STORE_IT=1` AND `DATABASE_URL` host matches the staging project ref AND `GS_ENVIRONMENT=staging`. The test refuses (exit non-zero) if the host contains the production ref or any ref other than `anfyqupiwzoeemgmdxhd`. Not part of `test:m1`.
2. **Isolated synthetic tenant**: a fresh random `school_id` (uuid v4) and event ids prefixed `it-<runid>-`; never touches real school rows. Needs one `votel_event_endpoint` row for that school (insert + clean up), `secret_ref` = a dummy env-var *name*; no secret value exists.
3. **Everything inside one rolled-back outer transaction where possible**: run the suite on a single client inside `BEGIN ... ROLLBACK` by injecting a test `query/withTransaction` (the store only imports `@/lib/db`, so tests swap it through a small `setDbForTests` seam, or via `SAVEPOINT`s). Where real commits are required (concurrency test), use the synthetic school and a `finally` cleanup `delete ... where school_id = $synthetic` on `votel_event_inbox`, `votel_object_state`, `votel_event_endpoint` (scoped, verified by a count before and after).
4. **Least privilege**: use a dedicated staging role limited to those 3 tables (select/insert/update/delete on them only), or a Supabase *branch* of staging (preferred if branching is enabled: create branch, run, delete branch) so even a bug cannot touch staging data. The pooler (port 6543, transaction mode) must be tested too, since the app uses `FOR UPDATE` and transactions.
5. **Read-only first**: step 0 asserts the three tables/columns exist (`information_schema`) and the dry-run view is queryable; no writes.

## Test cases (each asserts DB rows, not just return values)
- `getEndpoint`: valid, disabled, unknown, malformed id (no SQL reached), previous secret ordering.
- `record`: applied (inbox `applied`, state row, `processed_at` set); duplicate (same event_id → `duplicate`, no second row); stale (lower and equal version → `stale`); newer version applies; `version_kind_mismatch` leaves state unchanged and marks inbox `rejected`; deactivate keeps prior `data`; reappear after deactivate.
- **Atomicity**: force a failure mid-transaction (bad JSON / constraint) → no inbox row and no state row remain.
- **Concurrency**: 20 parallel `record` calls for the same object with shuffled versions → final state = max version; exactly one `applied` per accepted version; no deadlock; and parallel duplicates of the same event_id → one inserted.
- `reject`: with and without eventId; repeated eventId is idempotent.
- `health`: counts and timestamps match what was inserted.
- Parity: replay the same event fixtures through `memory-store` and `pgEventStore` and diff outcomes.
- Route-level (optional, local only): run the Next route handler locally with `VOTEL_EVENTS_ENABLED=true`, `GS_ENVIRONMENT=staging`, a locally generated throwaway HMAC secret in memory, and POST signed synthetic events — never against the deployed staging URL until the harness passes.

## Gates before running
Owner confirms: staging DB only, branch or restricted role chosen, cleanup SQL reviewed. After the run: report row counts before/after (must be equal), and delete the branch/role.

---
## Implementation status (2026-12-20)
Implemented (no change to the SQL's intent): `lib/votel-events/pg-store-impl.ts` (`createPgEventStore(db)`, db injected), `pg-store.ts` now just binds it to the app pool; harness `__tests__/pg-store.integration.ts` (`npm run test:pgstore-it`, skipped unless `PG_STORE_IT=1`); fail-closed guard `__tests__/pg-it-guard.ts` with unit tests in `test:m1`; `scripts/pgstore-it/local-pg.sh` (disposable loopback Postgres with the REAL migration-125 DDL for the three event tables).

**Identity verification (read-only, Supabase connector):** project `anfyqupiwzoeemgmdxhd` = `growth-suite-staging`, us-east-1, Postgres 17, created 2026-12-04, ACTIVE_HEALTHY, no branches; 2 schools; `votel_event_*` tables present and empty. Only counts were read; no existing school row was read or written.

**Guard policy:** positive identification only. Local: loopback host and database named `pgstore_it_*`. Hosted: exact ref `anfyqupiwzoeemgmdxhd` read from the host and/or pooler user, plus `PG_STORE_IT_TARGET=staging`, `PG_STORE_IT_STAGING_REF`, `GS_ENVIRONMENT=staging`; the two unconfirmed candidate refs from `SUPABASE-IDENTITY-FINDINGS.md` and any other project ref are refused; post-connect probe requires the three event tables, local db name match, pooler role carrying the ref, and ≤25 schools. Production is never "ruled out by absence": anything unrecognised is refused.

**Executed:** against a disposable local Postgres 16 (not Supabase): 12/12 pass (3 consecutive runs after the fix). **Staging run: BLOCKED** — a staging connection string is a secret I must not read, no branch exists (branching not enabled/created; creating one has a cost and needs your go-ahead), and a restricted role was not provisioned. To run on staging: provide `PG_STORE_IT_URL` for a role limited to `schools` insert/delete (own synthetic ids) and the three event tables, in your shell only, with the three acknowledgement variables above. Staging also exercises what local cannot: the Supabase pooler (transaction mode, port 6543) and Postgres 17.

**Defect found and fixed by the harness:** for a brand-new object, `select … for update` locks nothing, so concurrent first events could let an older version overwrite a newer one (observed: final version 7 instead of 9). The state upsert is now guarded (`where version_kind = excluded.version_kind and version_num < excluded.version_num … returning`), and a lost race is classified `stale` or `version_kind_mismatch`. `MemoryStore` was aligned (mismatch is kept as `rejected`, like Postgres).

## Staging run — operator runbook (the only remaining step)
Claude cannot read or receive the staging DB password, and no Supabase branch exists (creating one is a paid action and still needs a password only you can see). The role path is ready and was verified locally with RLS enabled (12/12 as the restricted role; it cannot read other tables or school names, cannot update schools, and can only insert/delete `schools` rows named `pgit-%`).
1. In the Supabase SQL editor for project `anfyqupiwzoeemgmdxhd` (growth-suite-staging), run `scripts/pgstore-it/staging-role.sql` with `pgit_password` set to a new throwaway password (psql: `-v pgit_password=...`; SQL editor: replace `:'pgit_password'` with a quoted literal in the editor only, never in chat or git). The script was not run against staging by Claude and is untested on hosted Supabase specifically (check that `create policy` on `schools` succeeds; the `schools` policies are skipped automatically if RLS is off there).
2. On your computer: `scripts/pgstore-it/run-staging.sh` — paste the pooler/direct URL for `pgit_role` when prompted (hidden). The guard requires the exact staging ref in the host or `pgit_role.<ref>` user, `GS_ENVIRONMENT=staging`, and re-verifies identity before any write.
3. Share the pass/fail output (URLs are redacted by the script). Then run `scripts/pgstore-it/staging-role-drop.sql` to remove the role.
Expected additions over the local run: pooler (transaction mode) behaviour and Postgres 17.
