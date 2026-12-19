# Native custom-object sync — proposed design (read-only source, NOT implemented against live data)

Status: planning logic + tests only (`lib/native-sync/incremental.ts`). Live behaviour is unverified; the in-app assistant's findings (full enumeration, cursor paging, `updated_at >` filter) still need confirming through the external MCP client (`poc/mcp-readonly`, `node run.mjs verify`).

1. **Initial full enumeration** (`since=null`), paged to exhaustion; the run counts as complete only if every page succeeded.
2. **Incremental**: `since = watermark − overlap (default 10 min)`; the watermark is the *start* time of the last complete run, so writes landing mid-run and clock skew are re-read. Failed/partial runs never move it.
3. **Idempotent upsert** keyed `(tenant_id, native_object_uuid)`; stale copies (older `updated_at`) are ignored.
4. **Periodic full reconciliation** (at least daily) is mandatory, because `updated_at` is NOT assumed to change on association edits, stage moves or deactivation (each needs controlled verification).
5. **Missing records**: only from a complete full run, only after N (default 2) consecutive misses, flagged `missing` — never auto-deleted; reappearance clears the flag.
6. **Guardian associations**: diffed during reconciliation as a *review signal*. CRM associations never grant or revoke portal access; access stays in `guardian_student_access` (explicit, default-deny).
7. **Health**: `never_synced | stale_incremental | reconcile_overdue | ok`; plus the event-inbox health already built.
8. **Retries**: bounded exponential backoff with jitter on transport/5xx/429; no retry on 401/403; circuit-break and surface health; per-school credentials, strict tool allowlist, schema-validated responses, timeouts, per-tenant concurrency of 1.

Open verification (needs live key): raw `created_at/updated_at` in list output; filter parity via MCP client; paging without gaps/dupes; structured vs text responses; whether association/stage/deactivation bump `updated_at`.
