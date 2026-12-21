# M2 S4 — Native form compatibility

Scope: how the portal renders and validates forms authored natively in Growth Suite (Votel), what it can and cannot honestly claim,
and how the new shared renderer relates to the legacy `FormRenderer`. Nothing here is a form builder: schools author forms natively and
assign them to requirements.

## 1. The evidence rule

No native field schema was invented. The only native evidence available is the redacted sandbox schema
(`scripts/votel/fixtures/redacted/12_all_forms_schema.json`: 111 nodes, 17 node types) plus `docs/votel/forms-and-requirements-architecture.md`.
Node keys actually observed: `id, type, label, style, placeholder, contactField, callerId, buttonOptions, required, selectOptions,
description, statementOptions, consentText, fileOptions, sectionOptions, paymentOptions`.

**Not observed anywhere:** conditional visibility (`show_when`/`hide_when` are "reported, not independently verified"), min/max, length,
pattern, defaults, a plain date node (only `dob`), a number node, a radio node, a typed-signature node.

Consequence: the rules engine is real and tested, but it is fed by a **portal-side rule overlay** (`NativeFormEntry.rules`, keyed by native
node id, versioned and hashed with the form pin — the same status as prefill bindings). It is **not** a claim that native forms carry these
rules. Mapping native rule metadata into the overlay is **BLOCKED** (`lib/native-forms/native-rules.ts` reports all nine capabilities
as `blocked_no_native_schema_evidence`; a test asserts it stays that way until evidence is added).

## 2. Compatibility matrix

| Capability | Engine (client + server) | Native schema evidence | Status |
|---|---|---|---|
| Conditional visibility (single condition) | Implemented, parity-tested against legacy `isBlockVisible` | None | Engine OK · **native mapping BLOCKED** |
| Nested conditions (all/any, depth ≤ 4, ≤ 20 nodes) | Implemented | None | Engine OK · **BLOCKED** |
| Match-all / match-any | Implemented | None | Engine OK · **BLOCKED** |
| Required-when-visible | Implemented; hidden ⇒ never required | `required` flag exists; conditionality none | Engine OK · conditional part **BLOCKED** |
| Min / max value (number, ISO date) | Implemented | None | Engine OK · **BLOCKED** |
| Min / max length | Implemented | None | Engine OK · **BLOCKED** |
| Pattern | Implemented with ReDoS guard (no backrefs/lookaround/nested or quantified alternation groups; input cap 1000) | None | Engine OK · **BLOCKED** |
| Default values | Initial value only; never injected on submit; invalid defaults rejected at compile | None | Engine OK · **BLOCKED** |
| Standard date field | `dob`-type nodes + real-calendar ISO check | `dob` only | Supported for `dob`; generic date **BLOCKED** |
| Existing field types (text, email, tel, textarea, select, checkbox, consent, section/paragraph/header) | Via the existing native adapter (unchanged) | Observed | **Supported** |
| Typed-name signature | Not built | None | **BLOCKED** (see §4) |
| Drawn signature | Refused | Observed (`signature`) | **Unsupported** (reject-never-drop) |
| `file_upload` node inside a form | Refused with `file_upload_use_document_requirement` | Observed | **Unsupported by design** — use a `document_upload` requirement |
| Payment node, tuition calculator | Refused | Observed (`paymentOptions`) | **Out of scope** |
| Unknown node type / unknown rule property / unknown target | Whole form refused | n/a | **Fail closed** |

## 3. Supported and unsupported components

Supported (render + server validation): `text`, `email`, `tel`, `textarea`, `select`, `checkbox`, `multi_checkbox`, `consent`, `dob`, section/paragraph/header text.
Engine-only (exists in the shared engine, no native evidence): `number`.
Refused: `signature`, `file_upload`, payment/tuition nodes, anything unrecognised, any rule referencing an unknown field, self-reference, a cycle, a
rule on a locked/bound field, or a type-inapplicable rule (e.g. `pattern` on a select).

## 4. Typed signature — investigation

* Native evidence: the only signature node is a **drawn** signature. No typed-signature node, no signer identity/IP/consent-record fields.
* A typed name plus a consent checkbox is an **acknowledgment**: the portal already records it (`manual_acknowledgment`: answers, content hash of the wording shown,
  form version, actor, time). It must be presented and described as an acknowledgment, never as an e-signature.
* A **legally significant** e-signature needs signer authentication, intent/consent disclosure, a tamper-evident signed document, and a certificate/audit trail.
  That belongs to native Contracts, which this slice does not replace, so typed-signature support is **BLOCKED** pending (a) native schema evidence and
  (b) a decision from the school's counsel on what Contracts must cover.

## 5. Server == client

`resolveVisibility` is one pure function in `lib/native-forms/rules.ts`, imported by the browser renderer and by the server evaluator.
On submit the server: rejects unknown keys → seeds locked prefill values → normalises → recomputes visibility in topological order → **strips** hidden values →
validates visible fields only. So a hidden field cannot block submission, and a forged "this field was hidden" claim cannot skip validation
(the visibility comes from the server's own computation; hidden-claim keys are `unknown_field`). A test sweeps the whole value matrix and asserts
client set == server set.

## 6. Legacy `FormRenderer` vs the new shared renderer

The legacy renderer (`app/(portal)/forms-v2/[slug]/FormRenderer.tsx`, 2,888 lines) and `lib/forms/prefill.ts` are **unchanged**; live schools keep that path.
The enrollment demo's block renderer was extracted to `components/native-form/NativeFormBlocks.tsx`; `form-client.tsx` is now a thin wrapper.
Rule-free forms use the legacy pin hash and the legacy validation path unchanged (tested).

Remaining differences (intentional):
1. New engine clears hidden **controller** values before evaluating dependents; legacy evaluates raw values.
2. Legacy supports `source: 'prefill'` / `fallback_prefill`; the new engine does not (prefill is handled by locked bindings).
3. Multi-select: new engine matches if **any** selected value matches; legacy compares a joined value.
4. New-only: ops `not_equals / empty / not_empty`, nesting to depth 4, min/max, length, pattern, defaults.
5. Legacy handles ~20 more block types, repeaters, uploads, payments, signatures, PDF output; the new renderer deliberately refuses them.
6. Merging the two is a later, separately approved step; the parity test (4×64 combinations) pins the shared semantics so they can't drift unnoticed.

## 7. What native evidence would unblock the BLOCKED rows

A sanitized native form export (no student data) that contains, for each capability, at least one node using it: a conditional node (with the exact property name
and operator shape), a node with min/max/length/pattern, a default value, a plain date node, a number node, a radio node, and — if wanted — a typed-signature node.
With that, `native-rules.ts` can map to the overlay and the BLOCKED rows can be re-tested.
