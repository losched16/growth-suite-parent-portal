-- SYNTHETIC family-graph core for the browser e2e (those tables are not in either repo's migrations).
-- Columns are the superset the portal shell + dashboards loader read. Real migrations are layered on top by seed.mjs.
CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE TABLE schools (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text NOT NULL, slug text, ghl_location_id text UNIQUE, require_staff_login boolean DEFAULT false, settings jsonb NOT NULL DEFAULT '{}'::jsonb, custom_host text);
CREATE TABLE families (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), school_id uuid NOT NULL REFERENCES schools(id) ON DELETE CASCADE, display_name text, notes text, status text NOT NULL DEFAULT 'active', ghl_contact_id text);
CREATE TABLE parents (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), family_id uuid NOT NULL REFERENCES families(id) ON DELETE CASCADE, school_id uuid NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
  is_primary boolean NOT NULL DEFAULT false, status text NOT NULL DEFAULT 'active', role text DEFAULT 'parent', email text, first_name text, last_name text, phone text, ghl_contact_id text,
  created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE students (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), family_id uuid NOT NULL REFERENCES families(id) ON DELETE CASCADE, first_name text, last_name text, status text NOT NULL DEFAULT 'active',
  grade text, classroom text, metadata jsonb NOT NULL DEFAULT '{}'::jsonb, ghl_contact_id text, created_at timestamptz NOT NULL DEFAULT now());

-- synthetic stand-in for the legacy core table (status CHECK widened later by dashboards migrations)
CREATE TABLE IF NOT EXISTS enrollments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  student_id uuid NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  school_id uuid NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
  academic_year text NOT NULL,
  status text NOT NULL DEFAULT 'enrolled',
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb
);
ALTER TABLE students ADD COLUMN IF NOT EXISTS preferred_name text;
ALTER TABLE students ADD COLUMN IF NOT EXISTS school_id uuid, ADD COLUMN IF NOT EXISTS date_of_birth text, ADD COLUMN IF NOT EXISTS gender text;
ALTER TABLE enrollments ADD COLUMN IF NOT EXISTS classroom_id uuid, ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now(), ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now(), ADD COLUMN IF NOT EXISTS schedule text;
CREATE TABLE IF NOT EXISTS classrooms (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), school_id uuid NOT NULL REFERENCES schools(id) ON DELETE CASCADE, name text NOT NULL DEFAULT 'Room', lead_teacher_name text);

-- columns the legacy parent pages read that the first stand-in omitted (found by the legacy-page regression sweep)
ALTER TABLE parents ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE families ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE students ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();
