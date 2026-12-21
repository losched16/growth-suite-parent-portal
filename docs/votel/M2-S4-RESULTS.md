# M2 S4 — Results

Branch `claude/zen-archimedes-uy1uw4` of `growth-suite-parent-portal`. Synthetic data only; nothing deployed; no hosted DB/storage/CRM/MCP/contract/payment access.
`growth-suite-dashboards` was not modified (only read: migration 125 DDL for the local PG harness). Proposed migration `m2_002_enrollment_documents.sql` is **not applied anywhere** except disposable local Postgres.

## Test results

| Command | Result |
|---|---|
| `npx tsc --noEmit` | clean |
| `npm run test:m1` (all S0–S3 + S4) | **225 pass, 0 fail, 1 skipped** (226; baseline was 141 → 85 new) |
| `npm run test:votel` | 85 / 85 |
| `npm run test:m2-pg` (disposable local PG 16; S3 8 + S4 7) | **15 / 15** (m2_001 + m2_002 each applied twice: idempotent) |
| `npm run test:pgstore-it` | 12 / 12 |
| `next build` | **Not verified here**: fails only on `next/font/google` (no network in this sandbox) in the root layout, unrelated to S4. Needs a run with network. |
| Browser run (Playwright, dev server, `ENROLLMENT_DEMO=true`) | 22 scripted checks pass, screenshots below |

New suites: rules 10, conditional-submission 16, file-validate 10, documents 31, queue 7, progress-integrity 9, route-guard 2, pg-documents 7.

## Document upload security results

Private store outside the web root (0600, opaque 32-hex keys, refuses `public/`/app dir); no public URL for bytes; bytes never in native fields.

| Control | Result |
|---|---|
| Content validation (not MIME/extension): PDF/PNG/JPEG structure, trailing data, dimensions; PDF active content (`/JavaScript /Launch /EmbeddedFile …`) rejected; renamed `.exe` rejected | pass (unit + browser) |
| Size: per-requirement cap, hard cap 10 MB, `Content-Length` pre-check on the route | pass |
| Safe names (`../x<script>.png` → `xscript.png`), DB check constraint too | pass |
| Duplicate bytes refused; token replay returns the original result | pass |
| 6 concurrent uploads → exactly 1 version, 0 orphan blobs (in-memory **and** real PG connections) | pass |
| Authorization: view-only, revoked (also mid-session), cross-student, cross-school, forged ids, token swapping/expiry/purpose mixing | pass (uniform 404/not_found) |
| Short-lived download URLs: 120 s default, 300 s max, re-authorized on redemption, `viewed` audit written before bytes, no audit ⇒ no bytes; attachment + nosniff + no-store + sandbox CSP | pass |
| Sensitive (health) documents need `view_medical` | pass |
| Atomicity: commit failure ⇒ no version/state/events and blob removed; storage outage commits nothing; crash between store and commit leaves an orphan the reconciler finds | pass |
| Append-only versions/events and actor rules enforced in the DB (guardian can't approve; scan results system-only) | pass (PG) |

**Malware scanning: no real scanner exists.** The interface and states are implemented (`pending / clean / infected / failed / not_configured`) with a clearly labelled test double
(“NOT a real malware scanner”, recognises EICAR). The demo uses `NotConfiguredScanner`: files are shown as **“Not malware-scanned”**, never as scanned, and release to staff is allowed only under the explicit synthetic `allow_staff_review` policy (default `hold`).

## Progress integrity (Task 5) — all verified
Upload ≠ satisfied · rejected/corrections ≠ satisfied · quarantined never enters review · unverified/staff-asserted/wrong-type/replayed external evidence ≠ satisfied ·
approval of the *latest version id* satisfies · earlier versions and bytes kept · parents cannot approve/correct/waive/reopen · all required items needed for `confirmationEligibility` ·
eligibility is read-only: no native Enrollment/Student status is changed.

## Screenshots (`docs/votel/m2-screenshots/s4/`)
Conditional forms 01–05 · upload/reject/received 10–12 · staff review/corrections 20–25 · parent correction + replacement + approved 30–32 · view-only 33 · quarantine 40–42 · staff queue views 50–54 and filters 55.

## Staff queue
Views: awaiting review, corrections required, completed, outstanding, waived (+ all). Filters: academic year, enrollment type, grade, program, student name, requirement type, requirement, status, submission date range — whitelisted and applied server-side; each row carries school, student (native + permanent id), enrollment and requirement identity; other-school and non-directory staff get nothing. **Assigned reviewer: not supported** (no reviewer model; shown disabled).

## Fixes found while building
* The parent checklist had no entry point to document requirements — added “Upload document / View uploads”.
* Demo singletons were duplicated between pages and route handlers in Next dev — pinned on `globalThis`.
* The S3 PG test now also applies m2_002 (the repo writes `satisfied_by_document_version_id`).

## Known limitations
* A guardian cannot replace a document while it is `submitted`/`under_review` (the state machine has no such transition); replacement works from not-started/in-progress/corrections-required, or after staff reopen.
* Download of a `viewed` event is recorded when the link is redeemed, not when the page renders.
* In-memory demo state resets on server restart.

## Remaining blockers
1. Native rule/validation/default/date/number/radio/typed-signature schema evidence (see FORM-COMPATIBILITY §7) — mapping **BLOCKED**.
2. Real malware scanner and real private object storage (needs a decision + hosted setup; not touched).
3. Reviewer assignment model + permission design.
4. Hosted application of m2_001/m2_002 (not approved).
5. `next build` verification in a networked environment.
6. Legally significant e-signature ⇒ native Contracts.

## Recommended next slice (needs separate approval)
S5-prep: (a) obtain a sanitized native export covering the BLOCKED capabilities and wire `native-rules.ts`; (b) choose and integrate a real scanner behind the existing interface with an async result webhook calling `recordScanResult`; (c) reviewer-assignment model; (d) staging-only application of m2_001/m2_002 with the existing PG guard, then run `test:m2-pg` there.
