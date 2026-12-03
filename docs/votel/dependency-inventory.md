# GHL dependency inventory (greps of both repos, excluding `lib/votel`)

Counts are from grep and indicate breadth, not exact call sites.

## Footprint
- Portal: ~100 files mention GHL/LeadConnector; 27 refs to `services.leadconnectorhq.com`.
- Dashboards: ~359 files; 42 refs to the API host.

## Env vars (dashboards): `GHL_PIT`, `GHL_LOCATION_ID`, `GHL_KIT_PIT`, `GHL_KIT_LOCATION`, `GHL_WEBHOOK_SECRET` (+`_PREVIOUS`), `GHL_ENROLL_TOKEN`, `GHL_LOGIN_SECRET`, `CRM_APP_BASE`. Per-school PITs are stored encrypted (`ghl_pit_encrypted/iv/tag`).

## Database columns/tables (reference count)
`ghl_contact_id` (714), `ghl_location_id` (272), `ghl_pit_*` (~194), `ghl_slot` (57), `ghl_field_key` (48), `ghl_contact_tags` (47), `ghl_field_id` (46), `ghl_sync_error` (34), `ghl_writeback` (30), `ghl_opportunities` (25), `ghl_contact_field_values` (25), `ghl_webhook_log`, `ghl_conflicts`, `ghl_media_url`, `ghl_documents_sync`, `ghl_receipt_webhook_url`.

## Functional areas
- **Portal:** `lib/ghl/{client,contacts,conversations,media,writes,product-writeback}.ts`; forms pipeline (`lib/forms/*`: prefill, contact-fields, submit-tags, completion-tag, post-submit-effects, applicant-pipeline, advance-on-completion, reminders); auth provisioning/password-set writeback; email via GHL (`lib/email-ghl.ts`); uploads/documents sync; family-data; kiosk/attendance pickup visibility; billing receipts (`lib/billing/ghl-receipt.ts`); apply flow; Stripe webhook; payment-method backfill cron.
- **Dashboards:** widgets, school admin/settings, data-migration, onboarding/provisioning (custom field provisioning, `sync-from-ghl`, `contact-search`), payments (invoices, receipts webhook), form builder/submissions, `GHL_WEBHOOK_SECRET` inbound webhooks, GHL-signed JWT school login.
- **GHL concepts relied on:** contacts + custom fields, tags, opportunities/pipelines, conversations, media, webhooks, deep links (`lib/ghl/contact-url.ts`).

## Provider-seam proposal (not implemented beyond the Votel module)
1. Per-school `crm_provider` flag (default `ghl`) so cutover is per school and reversible.
2. Additive Votel tables only (see migration); existing `ghl_*` columns untouched.
3. Introduce a provider interface in front of `lib/ghl/*` call sites; Votel implementation limited to what is proven (contact read, custom-field write).
4. Tags/pipelines/opportunities/conversations/media/email have NO verified Votel equivalent — each needs its own assessment before a school can leave GHL.
5. Dashboard auth (GHL-signed JWT) must be replaced before GHL removal.
