-- PROPOSED migration (NOT applied to any hosted database). M2 S4: document-upload evidence for enrollment requirements.
-- Bytes are NEVER stored here (nor in any native Growth Suite field): only metadata, an opaque private-store key and a hash.
-- Applied so far only to a disposable local Postgres in tests. Depends on m2_001.

alter table enrollment_requirement add column if not exists satisfied_by_document_version_id uuid;

-- One row per uploaded file. A replacement is a NEW row (version n+1); rows are append-only and never deleted except with the school.
create table if not exists enrollment_document_version (
  id                      uuid primary key,
  school_id               uuid not null references schools(id) on delete cascade,
  assignment_id           uuid not null references enrollment_requirement(id) on delete cascade,
  enrollment_object_id    text not null,
  student_object_id       text not null,
  student_permanent_id    text not null,
  enrollment_permanent_id text not null,
  version                 integer not null check (version >= 1),
  uploaded_by             text not null,
  at                      timestamptz not null,
  idempotency_key         text not null check (length(idempotency_key) between 8 and 128),     -- single-use upload token nonce
  display_name            text not null check (display_name ~ '^[A-Za-z0-9._-]{1,70}$'),       -- safe name only
  storage_key             text not null unique check (storage_key ~ '^[0-9a-f]{32}$'),         -- opaque key into the PRIVATE store
  sha256                  text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  size_bytes              integer not null check (size_bytes > 0 and size_bytes <= 10485760),
  detected_type           text not null check (detected_type in ('pdf','png','jpeg')),         -- from content, not name/MIME
  declared_mime           text not null,
  unique (assignment_id, version),
  unique (assignment_id, idempotency_key)
);
create index if not exists enrollment_document_version_school_idx on enrollment_document_version (school_id, assignment_id, version);
create or replace function enrollment_document_version_append_only() returns trigger language plpgsql as $$
begin raise exception 'enrollment_document_version is append-only'; end $$;
drop trigger if exists enrollment_document_version_append_only on enrollment_document_version;
create trigger enrollment_document_version_append_only before update on enrollment_document_version for each row execute function enrollment_document_version_append_only();

-- Append-only audit/status log. A version's scan/review status is DERIVED from these rows, so history is never overwritten.
create table if not exists enrollment_document_event (
  seq           bigserial primary key,
  id            uuid not null unique,
  school_id     uuid not null references schools(id) on delete cascade,
  assignment_id uuid not null references enrollment_requirement(id) on delete cascade,
  version_id    uuid references enrollment_document_version(id) on delete cascade,
  at            timestamptz not null,
  type          text not null check (type in ('uploaded','scan_recorded','superseded','approved','correction_requested','security_rejected','url_issued','viewed')),
  actor_kind    text not null check (actor_kind in ('guardian','staff','system')),
  actor_id      text,
  detail        jsonb not null default '{}'::jsonb,
  check (actor_kind <> 'staff' or actor_id is not null),
  -- a guardian can never approve or request corrections, and approval needs an identified staff member
  check (type not in ('approved','correction_requested') or (actor_kind = 'staff' and actor_id is not null)),
  check (type not in ('scan_recorded','security_rejected') or actor_kind = 'system')
);
create index if not exists enrollment_document_event_idx on enrollment_document_event (school_id, assignment_id, seq);
create or replace function enrollment_document_event_append_only() returns trigger language plpgsql as $$
begin raise exception 'enrollment_document_event is append-only'; end $$;
drop trigger if exists enrollment_document_event_append_only on enrollment_document_event;
create trigger enrollment_document_event_append_only before update on enrollment_document_event for each row execute function enrollment_document_event_append_only();

alter table enrollment_document_version enable row level security;
alter table enrollment_document_event enable row level security;
