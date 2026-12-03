# Proposed live field-type test plan — FOR APPROVAL ONLY (nothing here has been executed)

Status: **PROPOSED.** No live write, contact, field or form has been created or changed in this sprint. The only live activity was
read-only `GET /api/leads/{id}/view` on the two existing fictional contacts (to read field specs and current values).

Contacts (existing, tagged `sandbox-test`, no other contact is touched):
- **Sarah Johnson** `8369e2c4-4f66-41c4-8f0f-98684d69815f` (account `30e29ef3-ec18-4f86-a520-1658744681bb`)
- **Michael Smith** `60877106-693a-4e8e-873f-0f67d3a6db62`

All requests: `PATCH https://app.votel.ai/api/leads/{id}/view`, body `{"updates":{<key>:<value>}}`, one field per request.
Each step is the existing guarded script (`scripts/votel/live-write-test.mjs`, to be generalised to take `--field/--value`), which already enforces:
tag `sandbox-test`, exact contact id, snapshot of the whole contact outside the repo, independent read-back, "only the target key changed",
restore, whole-contact equality after restore, `total_leads` unchanged, workflow-run count unchanged, and exit non-zero on anything else.

## Pre-flight gate (read-only, before ANY write)
For each field below: read the workflow triggers of the account (read-only) and confirm none is a *field-changed* trigger on that key.
Earlier evidence: 2 enabled `form` triggers + 1 disabled `pipeline` trigger; the allergies write produced **0** workflow runs.
If a field-change trigger exists for a key, that step is dropped and reported. "Potential side effects" below are therefore *expected none, verified before each step*.

## Observed (read-only) field specs and original values
| Type (Votel `field_specs`) | Field key | Contact | Original value | Notes |
|---|---|---|---|---|
| textarea | `custom_student_2_allergies` | Sarah | `"None"` | (textarea is the one type already verified live, on `custom_student_1_allergies`) |
| text | `custom_emergency_contact_name` | Sarah | `"John Johnson"` | |
| phone | `custom_emergency_contact_phone` | Sarah | `"215-555-0101"` | |
| date | `custom_open_house_date` | Sarah | `null` | |
| dropdown | `custom_how_did_you_hear_about_us` | Sarah | `null` | options e.g. `referral`, `google_search` (values ≠ labels) |
| dropdown (consent pattern) | `custom_consent` | Michael | `null` | options `"true"`=Checked / `"false"`=Unchecked |
| multiselect | `custom_interested_features` | Sarah | `null` | options e.g. `automations`, `ring_all_transfers` |
| number | `custom_number_of_guests` | Sarah | `null` | |
| checkbox | — | — | — | **No contact field of type `checkbox` exists.** Cannot be tested without creating a field (not permitted). Consent is stored as a true/false *dropdown*, covered by T6. |

Avoided on purpose (operational, could drive enrolment/billing automations): `custom_grade`, `custom_classroom`, `custom_student_status`, `custom_school_year`, tuition/auto-pay fields, `file` fields.

## Steps
Format: **request body** → expected response → read-back expectation → restoration.
Expected response for every accepted write: `200 {"success":true,"updated_fields":["<key>"],"validation_errors":[]}`.

| # | Contact | Field | Original | Proposed test value | Request body | Expected read-back | Restoration |
|---|---|---|---|---|---|---|---|
| T1 text | Sarah | `custom_emergency_contact_name` | `John Johnson` | `LIVE-TEST text 2026-12-03` | `{"updates":{"custom_emergency_contact_name":"LIVE-TEST text 2026-12-03"}}` | exact string | `{"updates":{"custom_emergency_contact_name":"John Johnson"}}` |
| T2 phone | Sarah | `custom_emergency_contact_phone` | `215-555-0101` | `215-555-0199` | `{"updates":{"custom_emergency_contact_phone":"215-555-0199"}}` | exact string (note any normalisation Votel applies) | original string |
| T3 long text | Sarah | `custom_student_2_allergies` | `None` | `LIVE-TEST line1\nline2` (+ one 3,900-char value) | `{"updates":{"custom_student_2_allergies":"LIVE-TEST line1\nline2"}}` | newline preserved; long value not truncated | `"None"` |
| T4 date | Sarah | `custom_open_house_date` | `null` | `2026-12-31` | `{"updates":{"custom_open_house_date":"2026-12-31"}}` | date format returned (ISO vs timestamp) | clear using the method fixed by C1 |
| T4b invalid date (expect REJECT) | Sarah | same | `null` | `2026-02-30` | same shape | `success:false` or `validation_errors` non-empty and **no change** | none needed |
| T5 dropdown | Sarah | `custom_how_did_you_hear_about_us` | `null` | `referral` | `{"updates":{"custom_how_did_you_hear_about_us":"referral"}}` | value stored (not the label) | clear (C1 method) |
| T5b invalid option (expect REJECT) | Sarah | same | `null` | `not_an_option` | same shape | rejected, **no change** | none |
| T6 consent dropdown | Michael | `custom_consent` | `null` | `"true"` | `{"updates":{"custom_consent":"true"}}` | `"true"` | clear (C1 method) |
| T7a multiselect as string | Sarah | `custom_interested_features` | `null` | `"automations"` | `{"updates":{"custom_interested_features":"automations"}}` | shape stored (string vs array) | clear |
| T7b multiselect as array | Sarah | same | (after T7a restore) | `["automations","ring_all_transfers"]` | `{"updates":{"custom_interested_features":["automations","ring_all_transfers"]}}` | shape + order | clear |
| T8 number | Sarah | `custom_number_of_guests` | `null` | `"4"` then `4` | `{"updates":{"custom_number_of_guests":"4"}}` | string vs number stored | clear |
| **C1 clearing (run FIRST)** | Sarah | `custom_emergency_contact_name` | `John Johnson` | `""` then (separately) `null` | `{"updates":{"custom_emergency_contact_name":""}}` then `{"updates":{"custom_emergency_contact_name":null}}` | **which of `""` / `null` / absent Votel returns**; whether `updated_fields` lists the key; whether other keys are untouched | `"John Johnson"` |
| C2 omission | Sarah | any T-field | — | — | `{"updates":{}}` (empty) and a body with *only* an unrelated key | confirms an omitted key is untouched (portal never sends untouched keys) | none |
| S (standard fields) | — | `first_name`, `last_name`, `phone`, `email` | — | — | **not proposed** | — | Standard/identity fields stay prefill-only and locked. Writing them needs a separate approval. |

Counts: 14 write requests + 11 restores/clears ≈ 25 requests, all on the two existing contacts, all with snapshot + restore.
Order: C1 → T1 → T2 → T3 → T4/T4b → T5/T5b → T6 → T7a/b → T8 → C2.
Abort rules: any unexpected changed key, contact count change, or workflow run ⇒ stop, restore from snapshot, report.

## Unknowns this plan resolves (each gates enabling that type in the portal)
1. Clearing: `""` vs `null` (decides `CLEAR_WIRE_VALUE`; currently `""`, UNVERIFIED).
2. Whether Votel validates types/options server-side and how it reports it (`validation_errors` shape).
3. Multiselect wire format (string vs array) — the portal currently sends a comma string for multiselect; **if arrays are required, multiselect stays disabled** until the encoder is changed.
4. Date and number storage format.
5. Whether restoring a never-set field to "cleared" is distinguishable from its original `null` (affects "whole contact equals before" strictness).

## What each approved type unlocks
After a type passes, add it to `VOTEL_WRITE_TYPES` (e.g. `text,phone,date,dropdown`) in the staging environment. Until then only `textarea` is writable; a form field of another type fails closed and visibly (`field_validation:<key>=type_not_enabled:<type>`).
