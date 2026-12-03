# Pooler behaviour and votel_002 backstop — results

Labels: **REAL-DB** = executed against a disposable local PostgreSQL 16 (127.0.0.1:55432). **NOT RUN** = needs infrastructure unavailable here.

## A. Supabase transaction pooler
- Code audit (REAL read of `lib/votel/pg-repo.ts`): unnamed parameterized statements only (no `prepare` names), every multi-statement unit uses one checked-out client inside `BEGIN…COMMIT`, **no** session advisory locks, `SET`, temp tables, `LISTEN/NOTIFY`, or cursors. Idempotency is a unique index + compare-and-set `UPDATE … WHERE status=…`, which is transaction-safe.
- `scripts/votel/pooler-check.mjs` probes: P1 connect, P2 unnamed prepared params, P3 same-client tx commit/rollback, P4 unique-index idempotency under concurrency, P5 compare-and-set under concurrency, P6 tx-scoped advisory lock, P7 no session state carried across checkouts.
- **REAL-DB (direct Postgres control run): probe passes.** pgbouncer could not be installed in the sandbox, so **the pooler run itself is NOT RUN**.
- Exact steps for the owner (staging only):
  ```bash
  export STAGING_DB_HOST_ALLOWLIST="<staging pooler host>"
  export POOLER_PROBE_ACK=staging-only
  export POOLER_PROBE_URL="<staging transaction-pooler URL, port 6543>"
  node scripts/votel/pooler-check.mjs
  ```
  Expected: all probes `PASS`. The script refuses unlisted hosts and only creates/drops `votel_pooler_probe`. Any FAIL → use the direct/session connection string for `DATABASE_URL` in staging and report.

## B. votel_002_ghl_sync_backstop.sql (REAL-DB, disposable DBs only; approved scope)
Test file: `lib/votel/__tests__/db/db.test.ts` (run: `npm run -s test:votel:db`; 36/36 pass).
Verified: Votel schools cannot be set to GHL sync (INSERT/UPDATE rejected); legacy GHL schools unaffected; existing rows, hashes and relationships unchanged after both migrations; unrelated school settings still updatable; `votel_002_rollback.sql` fully removes the triggers/functions and restores prior behaviour; re-apply is idempotent; app-level `school-guard` (dashboards) works independently of the DB triggers.

### Exact conditions before applying votel_002 to production (NOT approved, NOT applied)
1. Production DB identity confirmed (SUPABASE-IDENTITY-FINDINGS.md).
2. `votel_001` applied and verified first; recent backup/PITR point recorded.
3. Pre-check query returns **0 rows**: `SELECT id FROM schools WHERE <votel-enabled> AND sync_mode <> 'off'` (no school already violates the rule).
4. Applied inside a transaction in a low-traffic window; post-check: triggers present, legacy school update still succeeds, Votel school sync_mode change rejected.
5. Rollback script rehearsed on staging, same version.
6. Explicit written approval from the owner.
