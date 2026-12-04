# Live field-type test results (REAL Votel API, fictional contacts Sarah/Michael only)
Approved plan: LIVE-FIELD-TEST-PLAN-PROPOSED.md. Runner: `scripts/votel/live-field-tests.mjs` (one step per run). Raw evidence: `live-field-test-evidence.json` (originals redacted; test values only).
Per request the runner independently re-reads both contacts, requires only the target key to change, checks total leads (624) and workflow runs (0/0) unchanged, restores, and diffs the whole contact against the original snapshot.
Pre-flight each step: both contacts tagged `sandbox-test`; account's only enabled triggers are 2 `form` triggers (no field-change/communication/payment trigger); both contacts have 0 workflow runs throughout.

| Step | Request body | HTTP / response | Read-back | Restore |
|---|---|---|---|---|
| C1a clear text with `""` | `{"updates":{"custom_emergency_contact_name":""}}` | 200 `success:true, updated_fields:[key], validation_errors:[]` | `""` (string) | original string; whole contact identical |
| C1b clear text with `null` | `{"updates":{…:null}}` | 200, same shape | `null` | identical |
| T1 text | `"LIVE-TEST text 2026-12-03"` | 200 | exact | identical |
| T2 phone | `"215-555-0199"` | 200 | exact, no normalisation | identical |
| T3 long text | `"…line1\nline2"`; 3,900 chars | 200 both | newline preserved; 3,900 chars intact | identical |
| T4 date `"2026-12-31"` (null original) | `{"updates":{"custom_open_house_date":"2026-12-31"}}` | 200 | `"2026-12-31"` (string) | clear with `null` → value `null`; **STOP** (see below) |

## Stop condition (per your rule: stop if restoration is unsuccessful)
Restoring the previously-null date field with `null` returns the **value** to `null` and the entire contact is otherwise identical to the original snapshot. The one difference: the key `custom_open_house_date` was *absent* from the contact's `custom_fields` originally and is now *present with value `null`*. The API offers no way to delete a key, so exact structural restoration is impossible for any never-set field. Reads (`/view`, `/leads/{id}`) treat both as empty.
**I stopped.** Not run: T4b, T5, T5b, T6, T7a, T7b, T8, C2 (all target never-set fields, so each would leave the same residue). Nothing else changed; counts and workflow runs unchanged.
**Decision needed:** approve treating "absent ≡ null" as restored (then I continue, restoring with `null`), or say stop. Fields touched so far are otherwise exactly original.

## Findings so far
- Clearing: both `""` and `null` accepted; they read back differently (`""` vs `null`). A cleared field restored from `null` is empty either way.
- Accepted types verified write + read-back + restore: **textarea, text, phone**. Enabled by default in code (`LIVE_VERIFIED_WRITE_TYPES`).
- date: write verified (200, string stored as given) but **not enabled** until T4b (invalid-date handling) and the null≡absent decision. dropdown/multiselect/number/consent: **not tested**, remain disabled.
- No server-side type validation observed yet (invalid formats untested because T4b/T5b were not reached).

---
## Update 2026-12-04 — all approved tests completed (owner approved null ≡ absent)
All remaining steps ran to completion; after every step both contacts were identical to the original snapshot (null ≡ absent), lead count 624, workflow runs 0/0.
| Step | Request | Actual result |
|---|---|---|
| T4b impossible date `"2026-02-30"` | `{"updates":{"custom_open_house_date":"2026-02-30"}}` | **Accepted (200)** and stored verbatim → Votel does NOT validate dates; the portal must (it does: real-calendar check) |
| T5 dropdown `"referral"` | 200 | stored `"referral"`; restore `null` OK |
| T5b dropdown `"not_an_option"` | **HTTP 200 with `success:false`, `updated_fields:[]`, `validation_errors:["Invalid value 'not_an_option' for field …"]`**; nothing changed | Votel validates dropdown options; client must treat `success:false`/non-empty `validation_errors` as failure on a 200 |
| T6 consent `"true"` (Michael) | 200 | stored `"true"` (string); restore OK |
| T7a multiselect as string `"automations"` | 200 | stored as string `"automations"` |
| T7b multiselect as array | 200 | stored as array `["automations","ring_all_transfers"]` (array is the real multi-value form) |
| T8 number `"4"` / `4` | 200 / 200 | stored `"4"` (string) / `4` (number): type follows the wire type |
| C2 `{"updates":{}}` and same-value no-op | 200, `updated_fields` empty/same | no field changed |
**Enabled by default (live-verified):** textarea, text, phone, date, dropdown, number. Clearing from the portal is limited to text/textarea/phone (`""` verified); date/dropdown/number were cleared with `null` in tests only, so the portal refuses to clear them (`clear_not_verified`).
**Still disabled:** multiselect (needs array wire support; comma-string would be stored wrongly), checkbox (no such field exists), email/standard fields (never).
