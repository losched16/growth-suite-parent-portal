# Security and data preservation plan

## Controls (tested with mocks)
- Identity only from verified session claims + DB; browser may send assignment id, optional student id, idempotency key. Unknown answer keys (`contact_id`, `account_id`, unmapped) are rejected.
- Writes only to the family primary's contact, only approved `custom_*` fields, only in-scope student slots; standard fields prefill-only; blanks never clear.
- Persist first in our DB, then sync; `synced` only after read-back confirms the patch and sibling fields unchanged; ambiguous outcomes → `unverified`, reconciled; conflict guard never overwrites newer values.
- Idempotent via unique index (parent, assignment, student, key); duplicate retry causes no second write.
- Client: key from `VOTEL_API_KEY` only, never logged/serialised; writes never retried in-client; writes disabled unless `VOTEL_WRITES_ENABLED` and contact allowlisted.
- Flags hard-off in production: `VOTEL_PORTAL_POC`, `VOTEL_FORMS_ADMIN_ENABLED`, `VOTEL_WRITES_ENABLED`, `VOTEL_WRITE_ALLOWLIST`. Reconcile cron needs `CRON_SECRET` and is not in `vercel.json`.

## Data preservation
Migration is additive: new tables + one nullable column `parents.votel_contact_id`. No changes to UUIDs, password hashes, families/students, enrollment or historical submissions (test R7 asserts no DROP/DELETE/UPDATE of existing tables). Rollback = drop new objects.

## Not yet covered
Real-DB integration tests; RLS review of new tables; encryption/key rotation for the Votel key; audit log of writes beyond `votel_submissions`.
