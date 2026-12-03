# Form schema compatibility (12 forms in sandbox account, adapter-checked)

Clean (7): Family Information Update Test · Open House Registration (draft) · Emergency Contacts · Consent Package · Enrollment Checklist (draft) · Admissions Application v4.1 · Admissions Inquiry (draft)

Rejected (5), one unsupported element each:
| Form | Reason |
|---|---|
| Tuition Agreement | `full_name` node |
| Health Form | `full_name` + `file_upload` |
| Parent Portal Welcome | `file_upload` |
| Tuition Setup | `payment` (out of scope: no billing) |
| Enrollment Documents Checklist | `file_upload` |

Adapter rules: rejects file_upload, payment, full_name, unknown types, invalid/duplicate contact mappings, non-submit buttons, consent mapped to identity fields. Consent→`custom_*` allowed with `consent_mapped` warning (business decision pending). Schema hash + version detect drift.
Unverified: conditional logic (not visible at node level; some nodes carry `callerId`), whether Votel bumps `version` on every edit (hash covers it).

## Staging sprint update (2026-12-03)
- 9 native forms remain compatible; unchanged rules: payment forms deferred (existing payment functionality untouched), `file_upload` stays portal-side (no Votel-native file storage claimed), `full_name` rejected.
- Conditional logic, signature and validation-rule schemas: **not representable/verified** against the real API (no sandbox form with them); unsupported types are shown in the dashboard with a plain-language reason and the form cannot be approved until resolved. Treat as open investigation (needs a Votel form built by the owner for that purpose).
- Field write support: see FIELD-SUPPORT-MATRIX.md.
