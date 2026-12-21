-- PROPOSED migration (NOT applied to any hosted database). M2 S0-S2: portal-owned enrollment requirement model.
-- Native Students/Applications/Enrollments stay authoritative; these tables reference them ONLY by native UUID + permanent id
-- (no FK: they live in Growth Suite, not in this database). Applied so far only to a disposable local Postgres in tests.
-- Every table is school-scoped, RLS-enabled with no policies (service role only; the app always filters by school_id).

create table if not exists enrollment_packet (
  id            text primary key,
  school_id     uuid not null references schools(id) on delete cascade,
  academic_year text not null check (academic_year ~ '^\d{4}-\d{4}$'),
  version       integer not null check (version >= 1),
  status        text not null check (status in ('draft','published','retired')),
  items         jsonb not null check (jsonb_typeof(items) = 'array'),
  published_at  timestamptz,
  created_at    timestamptz not null default now(),
  unique (school_id, academic_year, version),
  check ((status = 'draft') = (published_at is null))
);
-- Published packets are immutable except published -> retired. Nothing may be deleted once published.
create or replace function enrollment_packet_guard() returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' then
    -- allowed only as part of deleting the whole school (cascade: the school row is already gone); never on its own
    if old.status <> 'draft' and exists (select 1 from schools where id = old.school_id) then raise exception 'published packets cannot be deleted'; end if;
    return old;
  end if;
  if old.status <> 'draft' then
    if new.status not in ('retired') and new.status <> old.status then raise exception 'published packet status can only move to retired'; end if;
    if new.items is distinct from old.items or new.version <> old.version or new.academic_year <> old.academic_year
       or new.school_id <> old.school_id or new.published_at is distinct from old.published_at then
      raise exception 'published packets are immutable (publish a new version instead)';
    end if;
  end if;
  return new;
end $$;
drop trigger if exists enrollment_packet_guard on enrollment_packet;
create trigger enrollment_packet_guard before update or delete on enrollment_packet for each row execute function enrollment_packet_guard();

create table if not exists enrollment_requirement (
  id                        uuid primary key default gen_random_uuid(),
  school_id                 uuid not null references schools(id) on delete cascade,
  student_object_id         text not null,          -- native Student UUID
  student_permanent_id      text not null,          -- permanent business id
  enrollment_object_id      text not null,          -- native Enrollment UUID
  enrollment_permanent_id   text not null,
  packet_id                 text not null references enrollment_packet(id),
  packet_version            integer not null,
  requirement_key           text not null check (requirement_key ~ '^[a-z][a-z0-9_]{0,63}$'),
  template                  jsonb not null,         -- frozen snapshot of the template at assignment time
  state                     text not null default 'not_started' check (state in ('not_started','in_progress','submitted','under_review','corrections_required','completed','waived','expired')),
  due_date                  date,
  origin                    text not null default 'packet' check (origin in ('packet','exception_include')),
  assigned_at               timestamptz not null default now(),
  completed_at              timestamptz,
  completed_by_kind         text check (completed_by_kind in ('guardian','staff','system')),
  waiver_reason             text,
  evidence                  jsonb not null default '[]'::jsonb,
  unique (school_id, enrollment_object_id, requirement_key),
  check (state <> 'waived' or coalesce(length(trim(waiver_reason)), 0) > 0),                 -- a waiver is never anonymous or reasonless
  check (state <> 'completed' or completed_at is not null)
);
create index if not exists enrollment_requirement_enrollment_idx on enrollment_requirement (school_id, enrollment_object_id);
-- Identity, packet, version and the template snapshot never change after assignment: a template edit cannot alter an assignment.
create or replace function enrollment_requirement_guard() returns trigger language plpgsql as $$
begin
  if new.school_id <> old.school_id or new.student_object_id <> old.student_object_id or new.enrollment_object_id <> old.enrollment_object_id
     or new.packet_id <> old.packet_id or new.packet_version <> old.packet_version or new.requirement_key <> old.requirement_key
     or new.template is distinct from old.template or new.assigned_at <> old.assigned_at then
    raise exception 'assignment identity, packet version and template snapshot are immutable';
  end if;
  return new;
end $$;
drop trigger if exists enrollment_requirement_guard on enrollment_requirement;
create trigger enrollment_requirement_guard before update on enrollment_requirement for each row execute function enrollment_requirement_guard();

-- Append-only audit trail.
create table if not exists enrollment_requirement_history (
  id            bigserial primary key,
  school_id     uuid not null references schools(id) on delete cascade,
  assignment_id uuid not null references enrollment_requirement(id) on delete cascade,
  at            timestamptz not null,
  event         text not null,
  from_state    text not null,
  to_state      text not null,
  actor_kind    text not null check (actor_kind in ('guardian','staff','system')),
  actor_id      text,
  reason        text,
  check (actor_kind <> 'staff' or actor_id is not null)
);
create index if not exists enrollment_requirement_history_idx on enrollment_requirement_history (school_id, assignment_id, id);
create or replace function enrollment_history_append_only() returns trigger language plpgsql as $$
begin raise exception 'enrollment_requirement_history is append-only'; end $$;
drop trigger if exists enrollment_history_append_only on enrollment_requirement_history;
create trigger enrollment_history_append_only before update on enrollment_requirement_history for each row execute function enrollment_history_append_only();

create table if not exists enrollment_requirement_exception (
  id                    bigserial primary key,
  school_id             uuid not null references schools(id) on delete cascade,
  student_object_id     text not null,
  enrollment_object_id  text,                       -- null = all of the student's enrollments
  requirement_key       text not null,
  effect                text not null check (effect in ('exclude','include')),
  reason                text not null check (length(trim(reason)) > 0),
  created_by            text not null,
  created_at            timestamptz not null default now()
);
create index if not exists enrollment_requirement_exception_idx on enrollment_requirement_exception (school_id, student_object_id);

-- Guardian form submissions (S3). Append-only evidence: a correction loop creates a NEW attempt, never edits an old one.
create table if not exists enrollment_requirement_submission (
  id                      uuid primary key default gen_random_uuid(),
  school_id               uuid not null references schools(id) on delete cascade,
  assignment_id           uuid not null references enrollment_requirement(id) on delete cascade,
  enrollment_object_id    text not null,
  student_object_id       text not null,
  student_permanent_id    text not null,
  enrollment_permanent_id text not null,
  submitted_by            text not null,
  at                      timestamptz not null,
  attempt                 integer not null check (attempt >= 1),
  idempotency_key         text not null check (length(idempotency_key) between 8 and 128),   -- single-use form token nonce: replay-safe
  form_ref                text not null,
  form_version            text not null,             -- exact native form version the guardian saw
  schema_hash             text not null,
  content_hash            text not null,             -- hash of the static text shown (e.g. handbook statement)
  answers                 jsonb not null,
  locked_keys             jsonb not null default '[]'::jsonb,
  proposed_changes        jsonb not null default '[]'::jsonb,   -- proposals only; never applied to native Student records
  unique (assignment_id, attempt),
  unique (assignment_id, idempotency_key)
);
create or replace function enrollment_submission_append_only() returns trigger language plpgsql as $$
begin raise exception 'enrollment_requirement_submission is append-only'; end $$;
drop trigger if exists enrollment_submission_append_only on enrollment_requirement_submission;
create trigger enrollment_submission_append_only before update on enrollment_requirement_submission for each row execute function enrollment_submission_append_only();

-- The one submission whose approval satisfies the requirement (set atomically with the state change).
alter table enrollment_requirement add column if not exists satisfied_by_submission_id uuid;

-- Partial answers saved by the guardian ("finish later"). Mutable by design; never counts as evidence.
create table if not exists enrollment_requirement_draft (
  school_id     uuid not null references schools(id) on delete cascade,
  assignment_id uuid not null references enrollment_requirement(id) on delete cascade,
  answers       jsonb not null,
  saved_by      text not null,
  at            timestamptz not null,
  primary key (assignment_id)
);

-- Internal staff notes: SEPARATE table, staff-only API; guardian code paths never read it. Append-only.
create table if not exists enrollment_requirement_staff_note (
  id            uuid primary key,
  school_id     uuid not null references schools(id) on delete cascade,
  assignment_id uuid not null references enrollment_requirement(id) on delete cascade,
  staff_id      text not null,
  at            timestamptz not null,
  event         text not null,
  note          text not null check (length(trim(note)) > 0)
);
create or replace function enrollment_staff_note_append_only() returns trigger language plpgsql as $$
begin raise exception 'enrollment_requirement_staff_note is append-only'; end $$;
drop trigger if exists enrollment_staff_note_append_only on enrollment_requirement_staff_note;
create trigger enrollment_staff_note_append_only before update on enrollment_requirement_staff_note for each row execute function enrollment_staff_note_append_only();

alter table enrollment_requirement_draft enable row level security;
alter table enrollment_requirement_staff_note enable row level security;
alter table enrollment_requirement_submission enable row level security;
alter table enrollment_packet enable row level security;
alter table enrollment_requirement enable row level security;
alter table enrollment_requirement_history enable row level security;
alter table enrollment_requirement_exception enable row level security;
