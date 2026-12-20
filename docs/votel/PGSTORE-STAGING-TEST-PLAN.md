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
