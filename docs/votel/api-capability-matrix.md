# Votel API capability matrix (sandbox account, read-only)

Base `https://app.votel.ai/api`, `X-API-Key`. Status = observed. Fixtures in `scripts/votel/fixtures/redacted/`.

| Capability | Endpoint | Status | Notes |
|---|---|---|---|
| List forms | GET /forms | VERIFIED 200 | Returns full nodes; `limit` ignored; no lightweight list; pagination unverified |
| Get form schema | GET /forms/{id} | VERIFIED 200 | `version` is a float; nodes lack `position`; `required` sometimes absent |
| Field config | GET /forms/{id}/field-configurations | VERIFIED 200 | A submission-columns catalog, NOT the node schema |
| Form responses | GET /forms/{id}/responses | VERIFIED 200 | Sandbox has 0 submissions → shape unproven |
| Get contact | GET /leads/{id}, /leads/{id}/view | VERIFIED 200 | custom_fields keyed `custom_*`; live prefill feasible |
| Submissions by contact | GET /forms/submissions/by-lead/{id} | VERIFIED 200 | empty in sandbox |
| Custom field defs | GET /lead-fields/configurations | VERIFIED 200 | |
| Reporting | GET …/columns, POST /form-submission-reporting/query | VERIFIED 200 | top-level `form_id` ignored; use `filters:[{field:'form_id'}]`; needs start/end date |
| Update contact | PATCH /leads/{id}/view body `{"updates":{"<field_key>":"value"}}` | **VERIFIED live 2026-12-03** | published schema LeadViewUpdateRequest (updates required); 200 `{success,updated_fields[],validation_errors[]}`; independent GET readback + restore passed; see WRITEBACK-CONTRACT-REPORT.md |
| Public form submit | (public endpoint) | NOT USED | matches leads by email/phone/name → unsafe for authenticated parent submissions |
| Rate limits | — | UNVERIFIED | 429 + Retry-After documented; client honours it |
| Auth in prod | — | UNVERIFIED | sandbox used proxy-injected credentials; key scope/permissions unknown |

No undocumented endpoints, cookies or scraped tokens were used.
