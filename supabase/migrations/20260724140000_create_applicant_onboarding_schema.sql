-- PowerPeople onboarding portal — initial schema
--
-- Creates the core applicant onboarding tables with UUID primary keys,
-- foreign keys, check constraints, indexes, updated_at triggers, and
-- Row Level Security enabled (no policies yet — access is service-role
-- only until Ticket 3.x adds policies).
--
-- Design note: applicant_profiles is filled in progressively across many
-- autosaved form steps (see the portal's "Automatic Progress Saving"
-- feature), so nearly all questionnaire columns are nullable by design —
-- a row is created early and completed over time, not all at once.
-- Fields explicitly called out as optional in the spec (emergency
-- contact) follow the same rule. Enum-style columns use native PostgreSQL
-- ENUM types instead of TEXT + CHECK; nullable enum columns permit NULL
-- until a value is set, same as before.

create extension if not exists pgcrypto;

-- ---------------------------------------------------------------------
-- Enum types
-- One type per fixed-vocabulary column. Free-text categorical fields
-- with no closed list in the spec (document_type, reminder_type) stay
-- TEXT, since a closed enum would need a migration every time a new
-- document/reminder type is introduced.
-- ---------------------------------------------------------------------
create type applicant_status_enum as enum (
  'in_progress', 'submitted', 'completed', 'archived'
);

create type current_status_enum as enum (
  'school_student', 'university_student', 'apprentice',
  'employed', 'job_seeking', 'other'
);

create type employment_type_enum as enum (
  'full_time', 'part_time', 'minijob'
);

create type employment_priority_enum as enum (
  'primary', 'secondary'
);

create type health_insurance_type_enum as enum (
  'statutory', 'private'
);

create type document_status_enum as enum (
  'uploaded', 'verified', 'rejected', 'superseded'
);

create type reminder_status_enum as enum (
  'scheduled', 'sent', 'cancelled', 'failed'
);

-- ---------------------------------------------------------------------
-- Shared trigger function: keeps updated_at current on every UPDATE.
-- ---------------------------------------------------------------------
create or replace function set_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

-- ---------------------------------------------------------------------
-- applicants
-- ---------------------------------------------------------------------
create table applicants (
  id uuid primary key default gen_random_uuid(),
  email text not null,
  phone text not null,
  resume_token_hash text not null,
  status applicant_status_enum not null default 'in_progress',
  current_step integer not null default 1
    check (current_step >= 1),
  last_saved_at timestamptz,
  submitted_at timestamptz,
  completed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint applicants_resume_token_hash_key unique (resume_token_hash)
);

-- Case/whitespace-insensitive uniqueness on email, without adding a
-- separate normalized column.
create unique index applicants_email_normalized_key
  on applicants (lower(btrim(email)));

create index idx_applicants_status on applicants (status);
create index idx_applicants_created_at on applicants (created_at);

create trigger set_applicants_updated_at
  before update on applicants
  for each row
  execute function set_updated_at();

alter table applicants enable row level security;

-- ---------------------------------------------------------------------
-- applicant_profiles
-- applicant_id is both the primary key and the foreign key to
-- applicants — a strict one-to-one relationship.
-- ---------------------------------------------------------------------
create table applicant_profiles (
  applicant_id uuid primary key
    references applicants (id) on delete cascade,

  -- Personal data
  first_name text,
  last_name text,
  date_of_birth date,
  place_of_birth text,
  country_of_birth text,
  nationality text,
  gender text,
  marital_status text,

  -- Address
  street text,
  house_number text,
  address_addition text,
  postal_code text,
  city text,
  country text,

  -- Current status
  current_status current_status_enum,
  other_current_status text,

  -- Employment preferences
  preferred_employment_type employment_type_enum,
  desired_start_date date,
  weekly_hours numeric(4, 1)
    check (weekly_hours is null or weekly_hours between 1 and 80),

  -- Tax / employment classification
  tax_id text,
  employment_priority employment_priority_enum,

  -- Bank details
  account_holder text,
  iban text,

  -- Health insurance
  health_insurance_type health_insurance_type_enum,
  health_insurance_provider_name text,

  -- Emergency contact
  emergency_first_name text,
  emergency_last_name text,
  emergency_relationship text,
  emergency_phone text,

  -- Residence/work permission
  is_eu_citizen boolean,
  has_residence_permit boolean,
  has_work_permit boolean,
  permit_valid_until date,

  -- Declarations and confirmation metadata
  information_correct boolean not null default false,
  privacy_notice_acknowledged boolean not null default false,
  document_authenticity_confirmed boolean not null default false,
  required_consent_given boolean,
  privacy_notice_version text,
  declarations_confirmed_at timestamptz,

  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index idx_applicant_profiles_current_status
  on applicant_profiles (current_status);

create trigger set_applicant_profiles_updated_at
  before update on applicant_profiles
  for each row
  execute function set_updated_at();

alter table applicant_profiles enable row level security;

-- ---------------------------------------------------------------------
-- applicant_document_requirements
-- ---------------------------------------------------------------------
create table applicant_document_requirements (
  id uuid primary key default gen_random_uuid(),
  applicant_id uuid not null
    references applicants (id) on delete cascade,
  document_type text not null,
  is_required boolean not null default true,
  reason text,
  due_at timestamptz,
  satisfied_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint applicant_document_requirements_unique
    unique (applicant_id, document_type)
);

create index idx_applicant_document_requirements_applicant_id
  on applicant_document_requirements (applicant_id);
create index idx_applicant_document_requirements_document_type
  on applicant_document_requirements (document_type);
create index idx_applicant_document_requirements_due_at
  on applicant_document_requirements (due_at);

create trigger set_applicant_document_requirements_updated_at
  before update on applicant_document_requirements
  for each row
  execute function set_updated_at();

alter table applicant_document_requirements enable row level security;

-- ---------------------------------------------------------------------
-- applicant_documents
-- requirement_id uses ON DELETE SET NULL (not CASCADE): an uploaded
-- document is evidence that should survive a requirement being removed
-- or redefined.
-- ---------------------------------------------------------------------
create table applicant_documents (
  id uuid primary key default gen_random_uuid(),
  applicant_id uuid not null
    references applicants (id) on delete cascade,
  requirement_id uuid
    references applicant_document_requirements (id) on delete set null,
  document_type text not null,
  storage_path text not null,
  original_filename text not null,
  mime_type text not null,
  file_size bigint not null check (file_size >= 0),
  status document_status_enum not null default 'uploaded',
  uploaded_at timestamptz not null default now(),
  verified_at timestamptz,
  rejected_at timestamptz,
  rejection_reason text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint applicant_documents_storage_path_key unique (storage_path)
);

create index idx_applicant_documents_applicant_id
  on applicant_documents (applicant_id);
create index idx_applicant_documents_requirement_id
  on applicant_documents (requirement_id);
create index idx_applicant_documents_status
  on applicant_documents (status);
create index idx_applicant_documents_document_type
  on applicant_documents (document_type);

create trigger set_applicant_documents_updated_at
  before update on applicant_documents
  for each row
  execute function set_updated_at();

alter table applicant_documents enable row level security;

-- ---------------------------------------------------------------------
-- document_reminders
-- requirement_id uses ON DELETE CASCADE here (unlike applicant_documents):
-- a scheduled reminder is an ephemeral scheduling record with no purpose
-- once its requirement is gone.
-- ---------------------------------------------------------------------
create table document_reminders (
  id uuid primary key default gen_random_uuid(),
  applicant_id uuid not null
    references applicants (id) on delete cascade,
  requirement_id uuid
    references applicant_document_requirements (id) on delete cascade,
  reminder_type text not null,
  scheduled_for timestamptz not null,
  sent_at timestamptz,
  status reminder_status_enum not null default 'scheduled',
  error_message text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint document_reminders_unique
    unique (applicant_id, requirement_id, reminder_type, scheduled_for)
);

create index idx_document_reminders_applicant_id
  on document_reminders (applicant_id);
create index idx_document_reminders_requirement_id
  on document_reminders (requirement_id);
create index idx_document_reminders_status
  on document_reminders (status);
create index idx_document_reminders_scheduled_for
  on document_reminders (scheduled_for);

create trigger set_document_reminders_updated_at
  before update on document_reminders
  for each row
  execute function set_updated_at();

alter table document_reminders enable row level security;

-- ---------------------------------------------------------------------
-- office_notes
-- author_user_id references auth.users and is nullable with ON DELETE
-- SET NULL, so an internal note survives as an audit trail even if the
-- authoring staff account is later removed.
-- ---------------------------------------------------------------------
create table office_notes (
  id uuid primary key default gen_random_uuid(),
  applicant_id uuid not null
    references applicants (id) on delete cascade,
  author_user_id uuid
    references auth.users (id) on delete set null,
  note text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index idx_office_notes_applicant_id
  on office_notes (applicant_id);
create index idx_office_notes_author_user_id
  on office_notes (author_user_id);
create index idx_office_notes_created_at
  on office_notes (created_at);

create trigger set_office_notes_updated_at
  before update on office_notes
  for each row
  execute function set_updated_at();

alter table office_notes enable row level security;
