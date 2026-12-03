-- PROPOSED — NOT APPLIED to any database, including staging.
-- Purely additive: only CREATE TABLE/INDEX IF NOT EXISTS. NO existing table is altered.
-- No existing column is altered, dropped, renamed or updated; no existing row is touched.
--
-- REBUILD SAFETY (found by the real-DB test): the GHL sync (dashboards lib/sync/run-ghl-sync.ts)
-- deletes and re-inserts a school's families/parents/students under their OLD ids inside one
-- transaction. Therefore:
--   * the parent->contact mapping is its own table, not a parents column (a column would be NULLed
--     when the parents row is re-inserted);
--   * every FK to families/parents/students is DEFERRABLE INITIALLY DEFERRED + NO ACTION (the
--     migration-110 "keep in place" pattern), so the rebuild neither cascades into nor loses these rows.
--   * a family that genuinely LEAVES the CRM would make the deferred FK fail at COMMIT; the sync must
--     run votel_001_rebuild_cleanup.sql-style cleanup first (documented + tested; NOT wired into the sync).
-- Existing UUIDs, parents.password_hash, parent_sessions, portal_form_* history are NOT modified.
-- A static test (lib/votel/__tests__/migration-safety.test.ts) enforces these rules.
--
-- Apply order: staging first, then production only after the blockers in
-- docs/votel/BLOCKERS.md are cleared.

-- 1. School -> Votel account. Never stores a secret: api_key_ref names an env var.
CREATE TABLE IF NOT EXISTS votel_school_accounts (
  school_id        uuid PRIMARY KEY REFERENCES schools(id) ON DELETE CASCADE,
  votel_account_id uuid NOT NULL,
  api_key_ref      text NOT NULL DEFAULT 'VOTEL_API_KEY',
  writes_enabled   boolean NOT NULL DEFAULT false,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);

-- 2. Parent -> Votel contact. Separate table so parents is untouched and the mapping survives a rebuild.
-- Deliberately NOT unique on votel_contact_id: co-parents may legitimately share the family contact.
CREATE TABLE IF NOT EXISTS votel_parent_contacts (
  parent_id        uuid PRIMARY KEY REFERENCES parents(id) DEFERRABLE INITIALLY DEFERRED,
  votel_contact_id uuid NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_votel_parent_contacts_contact ON votel_parent_contacts (votel_contact_id);

-- 3. Student -> custom_student_<slot>_* slot on the family contact.
CREATE TABLE IF NOT EXISTS votel_student_slots (
  student_id uuid PRIMARY KEY REFERENCES students(id) DEFERRABLE INITIALLY DEFERRED,
  slot       smallint NOT NULL CHECK (slot BETWEEN 1 AND 12),
  created_at timestamptz NOT NULL DEFAULT now()
);
-- Proposed backfill (run separately, reviewed, from students.metadata->>'slot' / 'ghl_slot'):
--   INSERT INTO votel_student_slots (student_id, slot)
--   SELECT id, COALESCE(metadata->>'slot', metadata->>'ghl_slot')::smallint FROM students
--   WHERE COALESCE(metadata->>'slot', metadata->>'ghl_slot') ~ '^[0-9]+$' ON CONFLICT DO NOTHING;

-- 4. Registry of native Votel forms a school has registered.
CREATE TABLE IF NOT EXISTS votel_forms (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id     uuid NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
  votel_form_id uuid NOT NULL,
  name          text NOT NULL,
  slug          text,
  state         text NOT NULL DEFAULT 'registered' CHECK (state IN ('registered','archived')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (school_id, votel_form_id)
);

-- 5. Versioned, reviewable imports. A version match alone is not trusted: schema_hash pins content.
CREATE TABLE IF NOT EXISTS votel_form_imports (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id               uuid NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
  votel_form_id           uuid NOT NULL,
  version                 text NOT NULL,
  schema_hash             text NOT NULL,
  status                  text NOT NULL DEFAULT 'pending_review' CHECK (status IN ('pending_review','approved','rejected')),
  nodes                   jsonb NOT NULL,
  compat_report           jsonb NOT NULL,
  writable_contact_fields text[] NOT NULL DEFAULT '{}',
  imported_at             timestamptz NOT NULL DEFAULT now(),
  approved_by             text,
  approved_at             timestamptz,
  UNIQUE (school_id, votel_form_id, version, schema_hash)
);
CREATE INDEX IF NOT EXISTS idx_votel_imports_lookup ON votel_form_imports (school_id, votel_form_id, version) WHERE status = 'approved';

-- 6. Publication + assignment in the parent portal.
CREATE TABLE IF NOT EXISTS votel_form_assignments (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id     uuid NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
  votel_form_id uuid NOT NULL,
  version       text NOT NULL,
  status        text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','published','unpublished','closed')),
  family_id     uuid REFERENCES families(id) DEFERRABLE INITIALLY DEFERRED,   -- null = all eligible families
  student_id    uuid REFERENCES students(id) DEFERRABLE INITIALLY DEFERRED,   -- null = family-level
  academic_year text NOT NULL,
  due_date      date,
  required      boolean NOT NULL DEFAULT false,   -- shown to parents as Required, counted by completion tracking
  eligibility   jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_votel_assign_school ON votel_form_assignments (school_id, status);
CREATE INDEX IF NOT EXISTS idx_votel_assign_family ON votel_form_assignments (family_id) WHERE family_id IS NOT NULL;

-- 7. Submissions + sync ledger (own table: historical portal_form_submissions is untouched).
CREATE TABLE IF NOT EXISTS votel_submissions (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id       uuid NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
  family_id       uuid NOT NULL REFERENCES families(id) DEFERRABLE INITIALLY DEFERRED,
  parent_id       uuid NOT NULL REFERENCES parents(id) DEFERRABLE INITIALLY DEFERRED,
  student_id      uuid REFERENCES students(id) DEFERRABLE INITIALLY DEFERRED,
  assignment_id   uuid NOT NULL REFERENCES votel_form_assignments(id),
  votel_form_id   uuid NOT NULL,
  form_version    text NOT NULL,
  idempotency_key text NOT NULL,
  answers         jsonb NOT NULL,
  patch           jsonb,
  sync_status     text NOT NULL DEFAULT 'pending'
                  CHECK (sync_status IN ('pending','in_flight','synced','failed','unverified','failed_permanent','no_changes','conflict')),
  attempts        int  NOT NULL DEFAULT 0,
  next_attempt_at timestamptz,
  last_error      text,
  verified_at     timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
-- Idempotency: one row per (parent, assignment, student-or-none, client key).
CREATE UNIQUE INDEX IF NOT EXISTS uq_votel_submissions_idem
  ON votel_submissions (parent_id, assignment_id, COALESCE(student_id, '00000000-0000-0000-0000-000000000000'::uuid), idempotency_key);
CREATE INDEX IF NOT EXISTS idx_votel_submissions_due ON votel_submissions (next_attempt_at) WHERE sync_status IN ('pending','failed');
CREATE INDEX IF NOT EXISTS idx_votel_submissions_status ON votel_submissions (school_id, sync_status);

-- 8. Files uploaded through imported Votel forms. Stored in OUR database only (bytea, like parent_uploads);
-- never sent to Votel. Access is always joined through votel_submissions (school + family) — see pg-repo.ts.
CREATE TABLE IF NOT EXISTS votel_submission_files (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  submission_id         uuid NOT NULL REFERENCES votel_submissions(id) ON DELETE CASCADE,
  school_id             uuid NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
  field_key             text NOT NULL,
  original_filename     text NOT NULL,
  mime_type             text NOT NULL,
  size_bytes            integer NOT NULL CHECK (size_bytes > 0 AND size_bytes <= 10485760),
  sha256                text NOT NULL,
  contents              bytea NOT NULL,
  uploaded_by_parent_id uuid REFERENCES parents(id) DEFERRABLE INITIALLY DEFERRED,
  uploaded_at           timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_votel_sub_files_sub ON votel_submission_files (submission_id);
