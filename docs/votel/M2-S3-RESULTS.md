# M2 · S3 results — native-form requirements, staff review, correction/resubmission lifecycle

Branch `claude/zen-archimedes-uy1uw4`. **Everything is synthetic and isolated.** No hosted DB migration, no production access, no deployment, no live CRM/MCP write, no master merge, no change to `growth-suite-dashboards`, no second authoritative student database. S4–S7 not started.

## What was built
| Area | Files |
|---|---|
| Native form reuse | `lib/enrollment-requirements/native-forms.ts` (uses existing `lib/votel/form-adapter.ts` — `adaptVotelForm`, `validateAnswer`, schema hash; reject-never-drop). Prefill bindings live portal-side (native nodes cannot express them). Three required demo forms + agreement, media release, Harbor enrollment. |
| Server actions | `actions.ts`: `openForm`, `saveDraft`, `submitRequirement`, `startRequirement`, `staffAct`, `staffReviewData`, `ingestEvidence`. |
| Anti-forgery | `form-token.ts`: HMAC token binds assignment + guardian + pinned form ref/version/schemaHash + attempt baseline + nonce (idempotency key) + expiry. |
| Atomic persistence | `repo.ts` `commit()` (optimistic state change + history + submission + staff note + draft clear in ONE unit); `pg-repo.ts` runs it in a DB transaction. |
| Evidence | Immutable `SubmissionRecord` per attempt (answers, locked keys, proposed changes, form version, schema hash, content hash, identity snapshot). `satisfiedBySubmissionId` = latest approved/auto-accepted attempt only. |
| Parent UI | `app/enrollment-demo/children/[studentKey]/requirements/[assignmentId]/` (server page + thin client renderer over `AdaptedBlock[]`), checklist shows Start/Continue/Fix and resubmit/View submission, “Resubmitted · attempt N”. |
| Staff UI (isolated) | `app/enrollment-demo/staff/` queue + review page: all attempts, identity snapshot, proposed changes, audit history, internal notes, begin review / approve / request corrections (parent-visible explanation required) / waive. Separate signed cookie; server-side `staffDirectory` school check. |
| 404 fix | `loading.tsx` moved into route group `(home)` so authorization `notFound()` runs before streaming. |
| SQL (LOCAL ONLY) | `docs/votel/proposed-migrations/m2_001_enrollment_requirements.sql`: submissions (append-only, unique `(assignment, attempt)` and `(assignment, idempotency_key)`), drafts, staff notes (append-only), RLS on. |

## Test results (all re-run on this commit)
| Suite | Result |
|---|---|
| `npx tsc --noEmit` | clean |
| `npm run test:m1` (incl. 20 new `actions.test.ts`, 12 service, model, fixtures) | **141 / 141** |
| `npm run test:votel` | **85 / 85** |
| `npm run test:m2-pg` on disposable local Postgres 16 | **8 / 8** |
| `npm run test:pgstore-it` on the same local PG | **12 / 12** |
| `next build` | OK |
| Production build, flag on, no staging env | `/enrollment-demo`, `/staff`, both login routes, child routes → **404** |
| Production build, `GS_ENVIRONMENT=staging` + dummy allowlist, flag on | authorized → 200; unauthorized guardian child page → **404**; unauthorized requirement → **404** (real status, not 200) |
| Playwright UI run (`docs/votel/m2-screenshots/s3/ui-run-log.txt`) | 24/24 PASS |

### Security / isolation coverage (in `actions.test.ts` unless noted)
Unauthorized guardian opening a form; unauthorized direct submit; view-only guardian; access revoked/downgraded/expired mid-session (re-checked at submit); cross-school; forged Student ID / Enrollment ID / Requirement ID; native UUID ≠ permanent business ID (both sides); forged form ref/version/schemaHash; forged/expired/other-guardian/other-assignment token; stale form (attempt changed); native form drift (`form_changed`) and unsupported form (`form_unavailable`); duplicate, replayed, concurrent (same token ×4, two tabs); invalid values; required fields; unknown fields; forged locked identity fields (also driven through the real browser form); unsupported components (payment, tuition calculator, `visibleIf`, `pattern`, unknown props, signature+contact mapping); conditional `visible_when` validation; staff approval only by staff of the same school; parent cannot approve/waive/complete; audit history append-only. Evidence intake rejects wrong type, staff-asserted, wrong-school, and replayed proofs.

### Local database results (disposable `pgstore_it_*` loopback DB, guard refuses anything else)
PG-seeded model equals in-memory read path; school scoping; optimistic commit conflict; DB rules (packet/snapshot immutability, append-only history/submissions/notes, reasoned waivers, RLS enabled on all 7 tables); full lifecycle through the action layer on PG with internal notes isolated from parent-visible history; **failing commit (duplicate idempotency key) rolls back state + history**; **true concurrency on separate connections (8 simultaneous submits → exactly 1 submission, 1 history row)**; evidence replay; school delete cascades only its own rows.

## Lifecycle evidence
Not Started → In Progress (draft saved, restored on reopen) → Submitted → Under Review → Corrections Required (parent sees the explanation, never the internal note) → Resubmitted (attempt 2; attempt 1 preserved, marked superseded) → Under Review → Completed (`satisfiedBySubmissionId` = attempt 2). Screenshots `01`–`18` in `docs/votel/m2-screenshots/s3/`:
parent: `01` checklist, `02` prefilled emergency form (identity locked “set by school”), `03` required errors, `04` auto-completed, `05` forged identity rejected, `06` handbook acknowledgment evidence (version 2.1 + content fingerprint), `07` draft saved, `08` health submitted/awaiting review, `12` correction note, `13` resubmitted, `16` progress after approval.
staff: `09` queue, `10` review attempt 1, `11` corrections requested, `14` review of resubmission with both attempts, `15` approved + audit history.
security: `17` unauthorized guardian (real 404), `18` view-only guardian.

## Unsupported native form capabilities (adapter rejects, never degrades)
Conditional visibility/branching on native nodes; validation rules (min/max/pattern/length); `payment` and `tuition_calculator` nodes; default values; typed signature (only drawn); a plain `date` node (only `dob`); multi-contact mappings / Student 1–4 slots; SchoolDataPort prefill bindings (kept in a portal-side binding map, so schools cannot yet configure them in the native builder).

## Remaining blockers / limitations
1. Votel MCP responses are formatted text, not JSON, and the tested credential exposes 472 tools (~211 write-capable) — unchanged; both still gate any live integration.
2. No real native submission endpoint is used: submissions are stored in the portal's own (synthetic, in-memory/PG-local) repo. Writing completed submissions back to native Votel forms/objects needs an approved, narrowly scoped write path.
3. The legacy 2,888-line `FormRenderer` was not reused (coupled to Student 1–4 slots and `/api/portal-forms/submit`); a thin presentational renderer was written over the existing adapter output. Recommend extracting a shared presentational block renderer in S4.
4. Evidence intake is an interface + synthetic tests only; no payment/contract/FA/tuition provider is connected.
5. Demo state is in-memory and resets on server restart; hosted staging DB run is still blocked on an operator (instructions in `M2-S0-S2-RESULTS.md`). The requirements migration must not be applied to hosted staging yet.
6. Staging guard correctly refuses to start a staging-flagged build without its DB allowlist (observed while testing).

## Recommended next slice (needs approval)
S4: extract a shared presentational native-block renderer, add file upload for document requirements (immunization records) through the same evidence/commit path, and add staff bulk queue filters; keep everything synthetic.
