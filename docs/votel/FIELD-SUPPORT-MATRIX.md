# Contact field support matrix (updated 2026-12-03)

Legend — **LIVE** = verified against the real Votel API; **MOCK** = covered by mocked/unit tests only; **DB** = real-Postgres test; **PROPOSED** = needs the live plan (LIVE-FIELD-TEST-PLAN-PROPOSED.md).

## Authorization layers for a write (all required; code: `lib/votel/{authz,submit,contact-fields,client,sync}.ts`)
1. Authorized school/parent/family (session claims, DB-derived — LIVE-independent, MOCK+DB tests)
2. Authorized student slot (`custom_student_<n>_*` only for the student in scope) (MOCK+DB)
3. Assigned, published, approved form version pinned by schema hash (MOCK+DB)
4. Field is mapped by a node of that form AND approved writable by the school at import (MOCK+DB)
5. Votel's own `field_specs` list the key, `readonly` is false, type is in the enabled set (default: textarea only) (MOCK)
6. Value validates for the type (options / calendar date / phone / number / length) (MOCK)
7. Wire boundary re-check: key `^custom_[a-z0-9_]+$`, string value, same type validation, contact on allowlist, writes enabled (MOCK)
8. Independent read-back + sibling-field diff before `synced` (MOCK+DB; LIVE for textarea)
The browser never names a contact id, account id or field key; unknown/locked posted keys are rejected as tampering.

| Votel type | Prefill (read) | Portal validation | Write enabled by default | Write evidence | Clear | Notes |
|---|---|---|---|---|---|---|
| textarea (long text) | yes | ≤4000 chars | **yes** | **LIVE** (allergies + T3: newline and 3,900 chars round-trip) | `""` or `null` — **LIVE** (C1) | |
| text | yes | ≤500 chars | **yes** | **LIVE** (T1) | **LIVE** (`""` and `null`, C1) | |
| phone | yes | `[+()-. 0-9]{7,25}` | **yes** | **LIVE** (T2; stored exactly, no normalisation) | not tested | |
| date | yes | real calendar date, `allow_future_dates` honoured | no | write LIVE (T4, `YYYY-MM-DD` string); restore left key present as `null` → **paused awaiting decision**; invalid-date behaviour untested | `null` accepted | see LIVE-FIELD-TEST-RESULTS.md |
| dropdown | yes | value must be in `options[].value` | no | MOCK | PROPOSED | T5/T5b; consent dropdowns are `"true"`/`"false"` (T6) |
| multiselect | yes (array→comma string) | every value in options | no | MOCK | PROPOSED | wire format (string vs array) unknown — T7; stays off if arrays required |
| checkbox | yes | `true`/`false` | no | MOCK | — | **no contact field of this type exists in the sandbox** → cannot be live-tested; consents are dropdowns |
| number | yes | numeric | no | MOCK | PROPOSED | T8 |
| email, url, time, file, user, tags, others | read-only/prefill if mapped | — | **never** | — | — | `type_unsupported` at write time |
| Standard: first_name, last_name, phone | prefill, rendered **locked** | n/a | **never** | — | — | identity; writing needs separate approval |
| Standard: email | prefill, locked | n/a | **never** | — | — | see EMAIL-CHANGE-DESIGN.md |

## Omitted vs cleared (implemented, MOCK+DB)
- key not posted → untouched; posted and equal to what the parent was shown → untouched (never re-asserted)
- posted non-blank and different → write
- posted blank, a value was shown, field optional → **clear** (patch value `""`, verified by read-back)
- posted blank, nothing was shown or field required → untouched / rejected
- Stale protection: baseline = values the parent saw; if Votel's live value differs when syncing → status `conflict`, no write; reconciler never auto-resolves; dashboard offers *Keep Votel value* / *Apply parent answer*.
