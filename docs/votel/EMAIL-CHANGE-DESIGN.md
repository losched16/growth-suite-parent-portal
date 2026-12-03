# Parent email change — design (NOT implemented; no behaviour change in this sprint)

## Intended identity behaviour
- **Portal login identity is the portal's own `parents.email` + password hash (scrypt).** It is *not* derived from the Votel contact's email at login time.
- A change to the Votel contact's email **never** changes `parents.email`, the password hash, sessions or magic-link addressing automatically.
  Reason: a mistaken or malicious CRM edit must not be able to hand an account to a different mailbox or lock a parent out.
- The portal **never writes** `email` to Votel (standard fields are locked/prefill-only; `email` is in `NEVER_WRITABLE_KEYS`; wire boundary refuses non-`custom_*` keys).
- Form prefill of an email field shows the live Votel value, read-only.

## Drift detection (proposed, small)
On prefill the server already reads the contact. Compare `normalize(votel.email)` with `parents.email`; when they differ, record a `votel_email_drift` row (parent_id, seen_at, votel_email_hash — hash, not the address) and show the school a "Email differs between Votel and portal login" flag on the Parent Portal Forms screen. No automatic action.

## Verified email-change process (proposed)
1. **Request** (either path): parent asks in the portal (Settings → "Change login email"), or the school starts it from the dashboard for that family.
2. **Authenticate the requester**: parent must be signed in AND re-enter their current password; school action requires an active staff session for that school.
3. **Two-sided verification**: send a one-time, single-use, 15-minute token to the **new** address (proof of control) AND a notice (no token) to the **old** address with a "this wasn't me" link that cancels the request.
4. **Confirm**: opening the new-address link sets `parents.email`, invalidates all existing parent sessions and pending magic links, keeps the password hash, writes an audit row (who/when/old-hash/new-hash/IP).
5. **CRM alignment** (separate, explicit, optional): only after step 4, the school may update the Votel contact email in Votel itself. The portal does not push it.
6. Rate limits and uniqueness: one pending change per parent; new email must not belong to another active parent in the school (same check as invitations).
7. Staging prerequisite: email is **not sent from staging** (no Resend key), so the staging rehearsal reads the token from the server log, exactly like the staff magic link.

## Open decisions for the product owner
- Should a school-initiated change skip the old-address notice? (Recommended: no.)
- Should drift auto-open a ticket, or stay a dashboard flag? (Recommended: flag.)
