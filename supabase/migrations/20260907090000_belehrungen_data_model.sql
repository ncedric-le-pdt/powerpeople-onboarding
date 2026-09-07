-- Belehrungen / Rücklauf — foundational data model (Ticket 1). Schema
-- only: no PDF generation, no email, no return portal, no Office UI,
-- and deliberately no new RPCs (every constraint this ticket requires
-- is directly testable via a raw Postgres connection and the service-
-- role/anon clients; writing a create/send/return RPC now, before the
-- features that would call it exist, means guessing its shape).
--
-- Four purpose-built tables (matches applicant_export_history /
-- applicant_document_reminders' precedent, not applicant_documents,
-- which models a different concept — applicant-*uploaded* proof of
-- external training, no generated-by-Office/validity/expiry semantics):
--   applicant_belehrungen    — one row per issuance; current state.
--   belehrung_returns        — append-only upload attempts. A rejected
--                              row is never overwritten; a correction
--                              is a new row.
--   belehrung_send_attempts  — append-only send log, independent of
--                              applicant_belehrungen.delivery_status.
--   belehrung_return_tokens  — one token per issuance. Not a reuse of
--                              applicant_recovery_tokens, whose
--                              session-cookie semantics don't match
--                              "authorize view+upload, no login."
--
-- All status/type columns use `text` + CHECK, not a Postgres ENUM —
-- ENUMs here are reserved for core domain concepts (applicant_status_
-- enum, document_status_enum); `alter type ... add value` can't be
-- used in the same transaction as code referencing the new value,
-- which has already forced a drop-and-recreate of
-- office_workflow_status_enum once. CHECK constraints avoid that for a
-- single feature's own narrower states (matches applicant_document_
-- reminders.reminder_type/status) and stay easy to extend for a future
-- third Belehrung type.
--
-- sent_by / reviewed_by are audit-only (who did this), never branch
-- authorization. No applicant_branch_id or any branch column exists
-- here — the Niederlassung model doesn't exist yet, and a column for
-- it now would be a premature second source of truth. Future branch
-- authorization needs the applicant's branch AND the Office user's
-- authorized branch(es), enforced at the same layer every Office
-- authorization check already goes through.
--
-- FK: applicant_id is ON DELETE RESTRICT, not this repo's usual
-- CASCADE-from-applicants. Investigated first (read-only): no RPC,
-- service, or UI action anywhere deletes an applicant today — grepped
-- exhaustively, zero hits; 'archived' exists on applicant_status_enum
-- but nothing ever sets it outside one test-only SQL UPDATE; export
-- never touches status. Applicant deletion is therefore only
-- theoretically supported by this schema's FK graph, never exercised.
-- A Belehrung is plausibly a standalone compliance record an employer
-- may need to produce regardless of whether the applicant record still
-- exists — this repo has no stated retention position on that, and
-- CASCADE would risk silently losing it. RESTRICT is the safe default:
-- zero effect on any current behavior, never silently loses a record,
-- one line to revert to CASCADE once PowerPeople confirms retention is
-- meant to follow the applicant. auth.users FKs (sent_by, reviewed_by)
-- keep this repo's normal `on delete set null` — unaffected by the
-- above. The three child tables cascade from applicant_belehrungen
-- (id), not from applicants — true, exclusive children of one
-- issuance, only ever removed by a future deliberate action on that
-- issuance, never as a side effect of an applicant deletion.
--
-- valid_until is a stored GENERATED column
-- ((instruction_date + interval '1 year')::date) rather than app-
-- computed-with-defensive-validation (the applicant_recovery_tokens.
-- expires_at pattern, which exists there for genuine clock-skew
-- tolerance valid_until doesn't need) — a pure function of one column,
-- impossible to insert mismatched, self-documenting in the schema.
-- Verified directly against local PostgreSQL 17.6 — a TECHNICAL
-- finding, not a business conclusion:
--   2026-09-07 + 1 year -> 2027-09-07 (normal)
--   2027-12-31 + 1 year -> 2028-12-31 (year boundary)
--   2028-02-29 + 1 year -> 2029-02-28 (leap day — Postgres clamps to
--     the target month's last valid day, 365 days, never rolls to
--     March 1st)
-- That is only what Postgres does, not PowerPeople's confirmed
-- intent for a Belehrung issued on Feb 29th — a real, open, low-stakes
-- (once every four years, one day) business question, reported as such
-- rather than silently treated as decided. Changing it later needs
-- DROP+ADD COLUMN (no in-place ALTER for a generated expression) — the
-- same bounded cost this repo already accepts for ENUM changes, and
-- why the generated column is kept rather than trading away its
-- correctness guarantee just to make a hypothetical future change
-- marginally cheaper.
--
-- Every table here does `revoke all ... from anon, authenticated,
-- service_role` before granting anything back — not redundant, and
-- stricter than every existing table in this schema (confirmed live,
-- including applicant_document_reminders and the original applicants
-- table): new `public` tables get full CRUD by default for all three
-- roles. RLS masks this for anon/authenticated, but service_role has
-- the BYPASSRLS attribute (confirmed via `\du service_role`), so RLS
-- gives it zero protection — only an explicit REVOKE narrows what it
-- can do. Without it, service_role would have full ungated writes here
-- purely via the schema default. Confirmed directly (a temporary,
-- dropped-afterward proof function) that this REVOKE does not affect a
-- future SECURITY DEFINER RPC: such a function runs as its owner, not
-- its caller, and inserted successfully via the real service-role
-- REST/RPC path despite service_role having zero direct table
-- privilege. So: direct service-role table writes are permanently
-- blocked; a future RPC will still work exactly as this repo's
-- existing RPCs do.
--
-- return_status on applicant_belehrungen is a denormalized current-
-- state field (mirrors this repo's applicant_office_workflow
-- current-state-vs-event-log split), not derived from belehrung_
-- returns by any trigger or constraint — Postgres CHECK constraints
-- can't reference another table, and a trigger would mean encoding
-- workflow semantics ("what counts as current") before that workflow
-- is designed. The contract instead is enforced structurally: since
-- service_role has no direct write grant on either table (above), the
-- only thing that will ever be able to write return_status or a
-- belehrung_returns row is a future RPC — and that RPC's own
-- transaction MUST update both atomically. Any future implementation
-- that writes one without the other breaks this contract; there is
-- deliberately no DB mechanism enforcing it beyond that RPC boundary.

create table public.applicant_belehrungen (
  id uuid primary key default gen_random_uuid(),
  applicant_id uuid not null
    references public.applicants (id) on delete restrict,
  belehrung_type text not null
    check (belehrung_type in ('sicherheitsbelehrung', 'folgebelehrung')),
  template_version text not null,
  instruction_date date not null,
  valid_until date generated always as
    ((instruction_date + interval '1 year')::date) stored,
  generated_at timestamptz not null default now(),
  generated_storage_path text not null,
  generated_file_sha256 text,
  delivery_status text not null default 'pending'
    check (delivery_status in ('pending', 'sent', 'failed')),
  recipient_email text not null,
  sent_at timestamptz,
  sent_by uuid
    references auth.users (id) on delete set null,
  return_status text not null default 'awaiting'
    check (return_status in ('awaiting', 'returned', 'rejected', 'verified')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  -- sent_by is excluded here for the same reason reviewed_by is
  -- excluded from belehrung_returns' own consistency check below: it
  -- references auth.users with `on delete set null` and must stay
  -- settable to null regardless of delivery_status.
  constraint applicant_belehrungen_delivery_status_consistency check (
    (delivery_status = 'pending' and sent_at is null)
    or (delivery_status = 'sent' and sent_at is not null)
    or (delivery_status = 'failed' and sent_at is null)
  )
);

create index idx_applicant_belehrungen_applicant_id_created_at
  on public.applicant_belehrungen (applicant_id, created_at);

-- Supports the (not-yet-implemented) "does this applicant already have
-- a currently valid Belehrung of this type" duplicate-detection lookup
-- the approved architecture calls for, without deciding the business
-- policy (warn/confirm/block) that lookup will feed — that decision
-- remains open, per the architecture report.
create index idx_applicant_belehrungen_applicant_id_type
  on public.applicant_belehrungen (applicant_id, belehrung_type);

alter table public.applicant_belehrungen enable row level security;

create trigger set_applicant_belehrungen_updated_at
  before update on public.applicant_belehrungen
  for each row
  execute function set_updated_at();

-- No INSERT/UPDATE/DELETE grant anywhere in this migration — see the
-- file header for why no RPC (and therefore no write path at all yet)
-- is created here, and for why the revoke below is necessary (not
-- redundant) despite RLS already being enabled.
revoke all on public.applicant_belehrungen from anon, authenticated, service_role;

grant select (
  id, applicant_id, belehrung_type, template_version, instruction_date,
  valid_until, generated_at, generated_storage_path, generated_file_sha256,
  delivery_status, recipient_email, sent_at, sent_by, return_status,
  created_at, updated_at
)
on public.applicant_belehrungen to service_role;

create table public.belehrung_returns (
  id uuid primary key default gen_random_uuid(),
  applicant_belehrung_id uuid not null
    references public.applicant_belehrungen (id) on delete cascade,
  storage_path text not null,
  mime_type text not null
    check (mime_type = 'application/pdf'),
  file_size bigint
    check (file_size is null or file_size > 0),
  file_sha256 text,
  uploaded_at timestamptz not null default now(),
  status text not null default 'pending_review'
    check (status in ('pending_review', 'verified', 'rejected')),
  reviewed_at timestamptz,
  reviewed_by uuid
    references auth.users (id) on delete set null,
  rejection_reason text,
  -- reviewed_by is deliberately excluded from this consistency check
  -- (unlike reviewed_at) — it references auth.users with `on delete set
  -- null`, so a reviewer's account being removed later must remain able
  -- to null this column out on an already-verified/rejected row without
  -- ever violating a CHECK constraint (exactly why sent_by is never
  -- required non-null elsewhere in this repo either).
  constraint belehrung_returns_review_metadata_consistency check (
    (status = 'pending_review' and reviewed_at is null and rejection_reason is null)
    or (status = 'verified' and reviewed_at is not null and rejection_reason is null)
    or (status = 'rejected' and reviewed_at is not null and rejection_reason is not null)
  )
);

create index idx_belehrung_returns_applicant_belehrung_id_uploaded_at
  on public.belehrung_returns (applicant_belehrung_id, uploaded_at);

alter table public.belehrung_returns enable row level security;

revoke all on public.belehrung_returns from anon, authenticated, service_role;

grant select (
  id, applicant_belehrung_id, storage_path, mime_type, file_size,
  file_sha256, uploaded_at, status, reviewed_at, reviewed_by, rejection_reason
)
on public.belehrung_returns to service_role;

create table public.belehrung_send_attempts (
  id uuid primary key default gen_random_uuid(),
  applicant_belehrung_id uuid not null
    references public.applicant_belehrungen (id) on delete cascade,
  attempted_at timestamptz not null default now(),
  status text not null
    check (status in ('sent', 'failed')),
  sent_by uuid
    references auth.users (id) on delete set null,
  recipient_email text not null,
  provider_message_id text,
  failure_code text
);

create index idx_belehrung_send_attempts_applicant_belehrung_id_attempted_at
  on public.belehrung_send_attempts (applicant_belehrung_id, attempted_at);

alter table public.belehrung_send_attempts enable row level security;

revoke all on public.belehrung_send_attempts from anon, authenticated, service_role;

grant select (
  id, applicant_belehrung_id, attempted_at, status, sent_by,
  recipient_email, provider_message_id, failure_code
)
on public.belehrung_send_attempts to service_role;

create table public.belehrung_return_tokens (
  id uuid primary key default gen_random_uuid(),
  applicant_belehrung_id uuid not null
    references public.applicant_belehrungen (id) on delete cascade,
  token_hash text not null unique,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  revoked_at timestamptz,
  first_viewed_at timestamptz,
  last_uploaded_at timestamptz,
  constraint belehrung_return_tokens_expires_after_created
    check (expires_at > created_at)
);

create index idx_belehrung_return_tokens_applicant_belehrung_id
  on public.belehrung_return_tokens (applicant_belehrung_id);

alter table public.belehrung_return_tokens enable row level security;

revoke all on public.belehrung_return_tokens from anon, authenticated, service_role;

grant select (
  id, applicant_belehrung_id, token_hash, created_at, expires_at,
  revoked_at, first_viewed_at, last_uploaded_at
)
on public.belehrung_return_tokens to service_role;
