> **See `VALIDATION-SPRINT-REPORT.md` first — it supersedes stale sections below.**

# Remaining blockers / open items
1. Production `VOTEL_API_KEY` server env var + key scope/permissions unknown (sandbox used proxy-injected auth).
2. Update request body unverified; needs explicit approval for the sandbox live write test.
3. Two "Growth Suite" Supabase projects exist — confirm the production DB before any migration.
4. `votel_001_foundation.sql` not applied; pg repos never run against a DB.
5. Dashboard school auth is a GHL-signed JWT.
6. Votel contact deep-link URL unknown ("Open in GHL" equivalent).
7. Submission recording/reporting path unproven (sandbox has 0 submissions); native recording needs separate investigation without email-matched writes.
8. Parity unverified for GHL tags, pipelines/opportunities, conversations, media, email.
9. Eligibility grade levels recorded but not enforced.
10. No lightweight forms list; pagination and rate limits unverified.
11. Does Votel bump `version` on every edit? (schema hash mitigates)
12. Business decision: consent fields writing back to contacts.
13. Conditional logic in forms not representable/verified; 5 of 12 forms rejected (file_upload, payment, full_name).
14. PoC renderer may post unknown hidden fields (server rejects them; UX to confirm).
