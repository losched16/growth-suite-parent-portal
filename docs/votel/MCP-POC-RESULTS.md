# Read-only MCP PoC — live results (Growth Suite Sandbox, synthetic TEST data)

Run: one `node run.mjs discover` attempt, then read-only `call` of `list_custom_objects` / `get_custom_object` only. No write-like tool was called. Credential never seen; all output below is sanitized (UUIDs of synthetic records kept).
Note: the "Tests A–R" brief was not available in the session/repo, so tests below are labelled by name, not by the original letters.

## Auth / connection
- Transport: MCP Streamable HTTP to `GROWTH_SUITE_MCP_URL` (host `login.mygrowthsuite.com`); `Authorization: Bearer <key>` injected by the egress proxy. **Auth: PASS** (no 401/403).
- `serverInfo`: `mycrm-mcp` 2.0.0; capabilities `tools` only (`listChanged:false`); no `instructions`; session id issued (`Mcp-Session-Id`).

## Credential scope — **NOT read-only (finding)**
`tools/list` returned **472 tools** for this key; **0 have annotations** (no readOnlyHint/destructiveHint) and **0 have outputSchema**. About 179 are get/list/search/read-style; ~211 start with a write verb (create 52, update 51, delete 33, add 11, set 7, remove 7, send 6, cancel 5, move 4, publish 4, import 3 ...), plus others with side effects (`buy_phone_numbers`, `make_ai_phone_call`, `enter_customer_sub_account`, `purge_cache`, `patch_website_file`, `release_phone_number`). So the key is a broad-role key; "read-only" is enforced only by our client allowlist, not by Growth Suite. **Do not treat this key as least-privilege or deploy it.** Ask Votel for a role/key limited to custom-object read (and analytics read if wanted). No `contract*` tools exist in this catalog. Dashboard/analytics tools exist (`get_analytics_context`, `query_analytics`, `get_dashboard`, `get_dashboard_builder_context`) — NOT called (outside allowlist).

## Exact read tool schemas (authoritative, from tools/list)
- `get_custom_objects_context` — `{type:object, properties:{}}`.
- `list_custom_objects` — required `object` (string, plural name or slug). Optional: `conditions` (untyped: `{field:value}` pairs OR `{combinator:"and", children:[{field,operator,value}]}`), `stage`, `pipeline`, `assignee`, `tag`, `search` (strings), `limit` (integer, 1–100, default 25), `cursor` (string from the "More rows" line).
- `get_custom_object` — required `object`, `record` (name or id; ambiguous name is refused).
- Write siblings exist and were NOT called: `create_custom_objects`, `update_custom_objects`, `link_custom_object_contacts`, `move_custom_object_stage`, `delete_custom_objects`, `create_custom_object_type`, `update_custom_object_type`.

## Schema of the sandbox (context call)
Types: `test_students` (3 records), `test_applications` (3), `test_enrollments` (2). Built-in fields on every type include `created_at`/`updated_at` (DATETIME), `external_id`, `primary_lead_id`, `lead_ids`. Relationship fields are `FieldDataType.CUSTOM_OBJECT`, indexed: `custom_test_student_reference` (Application, Enrollment), `custom_test_application_reference`, `custom_test_prior_enrollment_reference` (Enrollment). Indexed text ids: `custom_student_id`, `custom_external_sis_id` (Student), `custom_application_id`, `custom_enrollment_id`, `custom_academic_year`.

## Sanitized example responses (all `content:[{type:"text"}]`; no structuredContent)
list: 
```
TEST - Enrollments: showing 1 of 2 that match.
  - TEST - Enrollment Jack 2027-2028 · TEST - Enrollments > Enrollment Confirmed · custom_enrollment_id: ENR-SYN-002 · custom_student_id: STU-SYN-002 · custom_academic_year: 2027-2028 · id: 5f336fb9-...
More rows: resend the SAME call adding "cursor": "<opaque base64>".
```
get (one record): header, `stage:`, `priority:`, `fields:` (`- Label (key): value`, incl. reference fields as raw UUIDs), `history (newest first):` with `<timestamp> UTC · <event>` lines, `id:`.

## Results (by name)
| Test | Result | Evidence |
|---|---|---|
| Connect + auth (Bearer via proxy) | PASS | handshake ok |
| tools/list | PASS | 472 tools, no annotations |
| Context call | PASS | text, 8.9 KB, not JSON |
| list ×3 types | PASS | counts 3/3/2 match context |
| get one record | PASS | formatted text |
| Response is JSON / structuredContent | **FAIL** | text only, `verify` aborts `FORMATTED_TEXT` |
| Raw `created_at`/`updated_at` in list output | **FAIL** | absent; list shows only some fields |
| Raw `updated_at` in `get` | **FAIL** | absent as a field; only history-line timestamps |
| `updated_at` server filter (`conditions` tree, `greater_than`) | PASS (qualitative) | 2020 date → all 3; 2030 date → "No ... match" (filter is applied, not ignored). Value-for-value parity vs raw `updated_at` NOT RUN (no raw values) |
| Cursor paging limit 1 and 2 | PASS (small N) | Enrollments 2 pages, Applications 3 pages (limit 1) and 2 pages (limit 2); no gaps/dupes in same order as unpaged. Cursor is opaque base64 (do not parse) |
| Repeat-read stability | PASS (by inspection) | identical ordering across repeated lists; automated `verify` NOT RUN to completion (needs JSON) |
| Native relationship filter by Student UUID | PASS | `conditions:{custom_test_student_reference:<Jack uuid>}` → Applications 2 of 2, Enrollments 2 of 2 (all Jack); Olivia UUID → 0 enrollments (negative control) |
| Write tools / contracts / dashboards | NOT RUN (by constraint) | — |
| `node run.mjs verify` | BLOCKED by text responses | fails fast with FORMATTED_TEXT as designed |

## Parsing requirements
Responses are human-oriented text: need a line parser (`- name · stage · key: value ... · id: <uuid>`); values containing ` · ` are ambiguous; list shows only a subset of fields (so N+1 `get_custom_object` for full fields); no machine-readable timestamps — only `history` lines. Mask/format may change with Votel releases; the error format is `Error:`/`Fix:` lines.

## Pagination
Opaque `cursor` from a "More rows" line; limit 1–100 (default 25); works; no total beyond "showing X of Y".

## Vercel compatibility
Plain HTTPS request/response with a session id; no long-lived stream needed; each call ~0.4–0.8 s observed locally from this sandbox. Not tested on Vercel. Adapter should connect lazily and avoid `tools/list` (472 tools) per invocation. Needs the key as a Vercel env secret, per school.

## Recommended NativeMcpSchoolDataAdapter
Server-only; per-school credential and `NativeSchemaMap`; hard allowlist of the 3 read tools (reject by name, no wildcard); text parser isolated in one module with fixture tests and a "format drift" health state that fails closed; list for enumeration + indexed filters (student UUID, `custom_student_id`), `get` for detail; incremental sync must not rely on `updated_at` fields (not exposed) — use `conditions` on `updated_at` as a cursor-less hint plus mandatory periodic full reconcile (design already says so); fall back to Votel webhooks (event inbox) for change signals. Strongly prefer asking Votel for JSON/structured output and a read-only key before building.

## Limitations / next
Sandbox only (8 records); unknown behavior at scale; whether association/stage/delete bump `updated_at` still unverified (no writes allowed); key scope too broad. Next: request read-only key + structuredContent; build parser with fixtures from this doc.
