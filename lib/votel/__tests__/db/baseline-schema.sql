-- SYNTHETIC stand-in for the existing shared schema (the family-graph tables are not in either
-- repo's migrations). Column names/types follow what the apps actually query; it is NOT a dump of
-- production. Used only against a disposable database.
CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE TABLE schools (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text NOT NULL, slug text, ghl_location_id text, sync_mode text NOT NULL DEFAULT 'snapshot' CHECK (sync_mode IN ('snapshot','attributes_only','off')));
CREATE TABLE families (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), school_id uuid NOT NULL REFERENCES schools(id) ON DELETE CASCADE, display_name text);
CREATE TABLE parents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  family_id uuid NOT NULL REFERENCES families(id) ON DELETE CASCADE,
  school_id uuid NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
  is_primary boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'active',
  email text, first_name text, last_name text,
  ghl_contact_id text,
  password_hash text, password_set_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE students (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  family_id uuid NOT NULL REFERENCES families(id) ON DELETE CASCADE,
  first_name text, last_name text, metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE parent_student_assignments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
  parent_id uuid NOT NULL REFERENCES parents(id) ON DELETE CASCADE,
  student_id uuid NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  UNIQUE (parent_id, student_id)
);
CREATE TABLE school_branding (school_id uuid PRIMARY KEY REFERENCES schools(id) ON DELETE CASCADE, display_name text, logo_url text, primary_color text);
CREATE TABLE parent_sessions (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), parent_id uuid NOT NULL REFERENCES parents(id) ON DELETE CASCADE, school_id uuid NOT NULL REFERENCES schools(id) ON DELETE CASCADE, issued_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL);
CREATE TABLE portal_form_definitions (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), school_id uuid NOT NULL REFERENCES schools(id) ON DELETE CASCADE, slug text NOT NULL, display_name text NOT NULL, field_schema jsonb NOT NULL DEFAULT '[]'::jsonb, UNIQUE (school_id, slug));
CREATE TABLE portal_form_submissions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
  form_definition_id uuid NOT NULL REFERENCES portal_form_definitions(id) ON DELETE CASCADE,
  family_id uuid NOT NULL REFERENCES families(id) ON DELETE CASCADE,
  parent_id uuid REFERENCES parents(id) ON DELETE SET NULL,
  student_id uuid REFERENCES students(id) ON DELETE SET NULL,
  academic_year text NOT NULL DEFAULT '2025-26', responses jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL DEFAULT 'submitted', submitted_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE parent_uploads (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id uuid NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
  -- mirrors dashboards migration 110: deferred NO ACTION so the sync rebuild keeps file bytes in place
  family_id uuid NOT NULL REFERENCES families(id) DEFERRABLE INITIALLY DEFERRED,
  parent_id uuid REFERENCES parents(id) DEFERRABLE INITIALLY DEFERRED, student_id uuid REFERENCES students(id) DEFERRABLE INITIALLY DEFERRED,
  display_name text NOT NULL, original_filename text NOT NULL, mime_type text NOT NULL, size_bytes integer NOT NULL, contents bytea NOT NULL,
  uploaded_at timestamptz NOT NULL DEFAULT now()
);
