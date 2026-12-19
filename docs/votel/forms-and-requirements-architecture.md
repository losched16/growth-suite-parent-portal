# Forms, enrollment requirements and contracts — architecture decisions

Status: documentation only. No code, migrations or deployments accompany this note. Findings come from the Growth Suite form-editor / workflow investigation reported by the team; they were not independently re-verified by this repo.

## 1. Verified native form capabilities (inputs to our design)
Contact + contact-custom-field mapping; text, textarea, number, select, multi-select, checkbox, radio, date, address, email, phone, hidden, consent, signature, file upload; `show_when`/`hide_when`; validation rules; multi-page and conversational forms; independent submission records with UUIDs; historical responses; form version tracking; reporting/export.

## 2. Verified limitations (and what each forces)
| Limitation | Consequence for us |
|---|---|
| No mapping to Student/Application/Enrollment fields or Object Record relationships | The portal, not the native form, targets and writes object records. |
| No verified custom-object prefill | Prefill is computed server-side by the portal from authorized records. |
| Native contact writes happen BEFORE workflows and cannot be vetoed | Never submit confidential student forms to native public endpoints to trigger workflows. |
| No repeatable child groups | Per-student repetition is a portal concern (one submission per student/requirement). |
| Native prefill may rely on browser localStorage | Not an identity source; never trusted. |
| No externally executable validation/conditional engine | The portal re-implements `show_when`/`hide_when`/validation server-side from the imported definition. |

## 3. Decision
**Portal-rendered native form definitions.** Schools author forms in Growth Suite; the authenticated Parent Portal imports (existing `lib/votel/form-adapter.ts`, version-tracked) and renders them. Native workflows are optional, never required.

The portal independently enforces, server-side, on every request:
1. guardian authorization before rendering (`guardian_student_access` / `parentMayAccessStudent`; never CRM associations, never URL/hidden fields);
2. student- and enrollment-specific prefill from authorized `SchoolDataPort` reads;
3. validation, required fields and conditional visibility evaluated on the server against the *imported form version* (hidden-by-condition fields are ignored/stripped, not trusted from the client);
4. submission versioning (submission records pin `form_version`; a changed form version is detected, not silently applied);
5. secure file handling (private storage, type/size limits, signed short-lived URLs, no public links);
6. authorized object targeting (the target Student/Enrollment is derived from the session + authorization, never from a client field);
7. duplicate-submission prevention (idempotency key per requirement+student+form version; unique constraint);
8. requirement completion tracking (section 4).

Hidden URL fields are never trusted authorization context. Public inquiry/marketing forms may stay native Growth Suite forms, subject to runtime testing and safe student identity handling (they must not create or match confidential student records on their own).

**Writes**: if external MCP access is verified, authorized Student/Enrollment updates go through a narrowly scoped server-side adapter (field allowlist per form mapping, schema-validated, read-after-write verified, audit-logged). Out of scope until separately approved; Votel contact writes remain disabled.

## 4. Enrollment requirement model (design only)
A requirement is one row per (school, enrollment/student context, requirement definition) with a discriminated `kind` and a shared state machine:

`state: not_started | in_progress | submitted | pending_review | complete | rejected | waived | expired`

| kind | evidence reference | completes when |
|---|---|---|
| `form` | native form id + pinned form version → portal submission id | valid submission accepted (or approved, if review required) |
| `contract` | native contract/document id, signer roles → provider envelope id | all required signers have signed (signal from the native Contracts product; status read, never assumed) |
| `document_upload` | file ids in private storage | required files present and (optionally) staff-approved |
| `payment` | payment/invoice reference | provider-confirmed paid (never from client claim) |
| `staff_approval` | approver role | an authorized staff member approves (audited) |
| `manual` | free-text instruction | staff marks complete (audited) |
| `waived` (a state, valid for any kind) | waiver reason + staff user | staff waives with reason; reversible, audited |

Common fields: `requirement_key` (stable), `school_id`, `student_object_id`/`portal_student_id`, `enrollment_object_id` (nullable), `due_at`, `required` flag, `depends_on` (other requirement keys), `source_version`, `completed_at`, `completed_by_kind` (guardian|staff|system), full history table. Completion is computed server-side from evidence; guardians cannot set `complete`/`waived`.

Native Contracts: future integration, **not implemented**. Open questions: API/MCP access for contract status, signer-to-guardian identity binding, document storage/retention, webhook for signature events, whether a signed contract can be tied to a specific Student/Enrollment record, and cost. Until answered, the model only reserves the `contract` kind.

## 5. Not in scope now
The full enrollment packet UI; contract integration; any CRM/Student/Enrollment writes; any production change. Milestone 1 (port, default-deny guardian access, event inbox) and the read-only MCP PoC continue unchanged; live MCP verification still awaits credentials.

## 6. Related notes
`docs/votel/native-sync-design.md` (sync + native relationships), `docs/votel/M1-school-data-port-guardian-access-events.md`.
