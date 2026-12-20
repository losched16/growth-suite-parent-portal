# Native data transport alternatives (replaceable; formatted-text parsing is NOT the production direction)

Status: design + experimental code. `lib/native-mcp/` implements the boundary and the sandbox-only text transport. Nothing here is wired into `schoolDataFor()`, any route, or any deployment.

## The boundary (what stays fixed)
```
SchoolDataPort (guardian-scoped, unchanged)
   └─ NativeMcpSchoolDataAdapter (future)            ← authorization via guardian_student_access, never CRM links
        └─ NativeSchoolDataSource  (lib/native-mcp/source.ts)   ← enumerate, detail cross-check, validate, relationship filter
             ├─ validateNative()   (validate.ts)               ← UUIDs, permanent ids, types, refs, duplicates; exclude+report, never infer
             └─ NativeRecordTransport (types.ts)               ← list(q) / get(objectKey, uuid) returning RawNativeRecord / RawPage
                  ├─ 1. StructuredMcpTransport      (not built; needs Votel structuredContent/JSON)
                  ├─ 2. RestTransport               (not built; needs a supported custom-object API)
                  └─ 3. FormattedTextMcpTransport   (built; SANDBOX ONLY; productionApproved = false)
```
`SchoolDataPort` knows nothing of MCP, text or REST. Swapping transport changes one constructor. Proven by tests: the same `NativeSchoolDataSource` tests run over the text transport and a structured fake (`StructuredFakeTransport`) with identical results.

## Comparison
| | 1. Structured MCP | 2. Supported custom-object REST API | 3. Formatted-text MCP parser |
|---|---|---|---|
| Availability today | **Not offered** (no `structuredContent`, no `outputSchema`) | **Not documented/verified** (we assume none exists) | Works (sandbox verified) |
| Production suitability | Good, once Votel adds it | Best (versioned contract, scoped keys, rate limits, pagination, timestamps) | **No** |
| Injection risk | Low (typed JSON) | Low | **Inherent**: record names/values are inlined into a delimiter-based format |
| Format stability | Schema-versioned | Versioned | Unversioned prose; already quirky (see below) |
| Timestamps / sync | If fields exposed | Expected | `created_at/updated_at` not exposed |
| Credential scope | Needs read-only role | Needs read-only role | Current key is broad (472 tools, ~211 write-capable) |
| Cost to adopt | Add `structuredContent` handling (`list`/`get` mapping) | New adapter + auth | Done (experimental) |
| Decision | Preferred first target | Preferred long-term if Votel supports it | Sandbox validation only; never the production architecture |

## Sandbox transport: what is enforced
- Constructor refuses unless `environment: 'sandbox'` and the process is not production-like (`NODE_ENV`/`VERCEL_ENV` = production, or `GS_ENVIRONMENT` other than staging/sandbox).
- Two tool names only (`list_custom_objects`, `get_custom_object`), enforced at runtime as well as in types; no generic "call tool" surface is exported. `get` requires a UUID (never a name).
- Request validation: filters only on schema field keys with UUID/simple values; cursor shape checked; limit clamped 1–100.
- Any `structuredContent` is rejected (use a structured transport); exactly one text block required.
- `Error:` responses become `remote_error`; the server's "Fix:" advice is never followed or retried.

## Parser fail-closed rules (all tested, `lib/native-mcp/__tests__`)
Control/bidi/line-separator characters; header label ≠ expected object type; header count vs lines; `More rows` without/with unexpected cursor; duplicate ids on a page; `name · pipeline > stage` shape and padding; unexpected, duplicate or out-of-order field keys; segments that are not `key: value` (a delimiter inside a name or value shifts segments and is refused); multiple candidate keys on a detail line; multiline values / unknown lines inside `fields`; id in detail ≠ requested id; empty values never inferred; contact names dropped (UUIDs only).
Validation layer: native UUID format, permanent id present + format, required fields, wrong object type, summary-vs-detail, duplicate native id / permanent id (both copies dropped), Student/Application/Enrollment references (UUID, dangling, permanent-id agreement, same-Student application and prior enrollment, cycles). Records that fail are excluded and reported — never linked to a different Student.
Source layer: list is only used to enumerate; every record is re-read with `get` by UUID and must agree with the list view; relationship filter results are re-verified (a server ignoring the filter cannot attach others' records); incomplete runs (cursor loop, repeated ids, total mismatch) throw rather than return a partial snapshot.

## Observed format quirks (sandbox, 2026-12-20) to report to Votel
1. Continuation pages (cursor supplied) are headed `This account has no <Type> yet.` while still listing records and no `showing X of Y` count.
2. `get` omits empty fields, so "missing" and "empty" are indistinguishable.
3. List lines show an arbitrary field subset (no relationship fields), forcing N+1 detail reads.
4. `history` is truncated (`and 38 older`); timestamps only appear inside history.
5. Responses embed copy-ready write-tool invocations ("Next steps"); the parser ignores them by design.

## Residual risk of transport 3 (why it stays sandbox-only)
Record text can contain newlines and delimiters. We detect most forgeries (count, order, duplicates, unknown keys, list-vs-detail disagreement), but a value containing a newline followed by a well-formed, schema-valid field line for a key that is absent from the real record cannot be distinguished from genuine output in the detail view. Only a structured transport removes that class.

## Next steps (not started)
Ask Votel for structured output and a read-only key; implement `StructuredMcpTransport` against the same `NativeRecordTransport` interface; keep `FormattedTextMcpTransport` under `lib/native-mcp/` flagged experimental and excluded from any production bundle path.
