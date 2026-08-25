-- Reminder & Missing Documents Workflow (Mannheim pilot).
--
-- This migration is intentionally one file covering one coherent
-- feature, matching this project's own established convention for a
-- ticket-sized migration (e.g. 20260818090000_permit_document_redesign.sql).
--
-- Investigation before writing this: `document_reminders` already
-- exists in the very first schema migration (reminder_status_enum,
-- scheduled_for/sent_at/status) but has zero grants, zero RPCs, zero
-- application references anywhere — it is dormant, and a later
-- migration's own comment calls it "internal/ops, untouched". Its shape
-- (one row per single requirement_id) does not fit what this ticket
-- needs either: one reminder email covers a *list* of missing document
-- types, and needs sender/recipient/email-type columns that table never
-- had. This migration follows the codebase's own more recent, actually
-- used precedent for exactly this kind of feature instead
-- (applicant_export_history: a small, purpose-built, append-only log
-- with its own recording RPC) rather than retrofitting the abandoned
-- stub. document_reminders/reminder_status_enum are left completely
-- untouched — not reused, not dropped.
--
-- Sections:
--   1) applicant_recovery_tokens: add redirect_target (nullable,
--      additive — existing self-service recovery behavior unchanged)
--   2) create_applicant_reminder_recovery_token (new) — issues a
--      recovery token directly for a known applicant_id, no email
--      lookup, longer (3-day) lifetime, always redirect_target='documents'
--   3) consume_applicant_recovery_token (create or replace, same
--      signature) — additionally returns redirect_target
--   4) applicant_document_reminders (new table) — the reminder history
--      log this ticket's "Kommunikationsverlauf" reads from
--   5) office_record_document_reminder (new) — atomic, idempotent
--      recording; a partial unique index enforces "at most one
--      automatic reminder ever" at the database level, not just in
--      application code, so concurrent runs cannot double-send
--   6) office_get_applicant_document_reminders (new) — history read,
--      resolving sent_by -> office_users.full_name exactly like
--      office_get_applicant_export_history already does
--   7) applicant_has_open_document_request (new, internal helper) —
--      true when a document type was explicitly requested via a
--      'office_missing_documents_request' reminder and does not yet
--      have a verified document. This is the sole authorization
--      condition for the scoped post-submission re-upload exception
--      below; it is never used for anything else.
--   8) applicant_open_document_request_requirement_ids (new) — the
--      set-returning counterpart to applicant_has_open_document_request,
--      used by the applicant-facing Documents page
--      (lib/applicants/document-service.ts) to decide, once per page
--      load, which specific requirement rows to render with an upload
--      control for a submitted applicant — without either duplicating
--      applicant_has_open_document_request's predicate in TypeScript or
--      calling it once per requirement.
--   9) prepare_document_upload / confirm_document_upload /
--      supersede_document / confirm_document_replacement (create or
--      replace, same signatures) — the guard on each changes from
--      "in_progress, full stop" to "in_progress, OR submitted with an
--      open request for this exact requirement_id". Every other status
--      (completed/archived) and every other requirement/document type
--      for a submitted applicant remains exactly as locked as before
--      this migration. This is a deliberate, explicitly-approved,
--      narrowly-scoped exception to the "document mutations require
--      in_progress" rule that every other RPC in this file continues
--      to enforce unconditionally.
--  10) internal_list_automatic_reminder_candidates (new) — read-only;
--      returns exactly the in_progress applicants eligible for the
--      48-hour automatic reminder (created >= 48h ago, no automatic
--      reminder ever recorded). Applicability/missing-document
--      computation itself stays in the application layer
--      (lib/onboarding/document-requirements.ts's
--      deriveApplicableDocumentRequirements, already the single source
--      of truth the applicant-facing app and the Office cleanup ticket
--      both reuse) — this RPC only narrows the candidate set with plain
--      column filters, no business logic duplicated here.

-- ---------------------------------------------------------------------
-- 1) applicant_recovery_tokens.redirect_target
-- ---------------------------------------------------------------------
-- Nullable, no default change to existing rows' meaning: null (the only
-- value any row has had until now) keeps app/onboarding/recover/[token]/
-- route.ts's existing "min(current_step + 1, 8)" behavior exactly as it
-- is today for the self-service "I lost my link" flow. Only reminder-
-- issued tokens ever set this to 'documents'. A check constraint keeps
-- this an explicit allowlist (mirrors this project's existing
-- eligible-status allowlist convention) rather than accepting arbitrary
-- text that might silently mismatch a real step id.
alter table public.applicant_recovery_tokens
  add column redirect_target text
    check (redirect_target is null or redirect_target in ('documents'));

-- ---------------------------------------------------------------------
-- 2) create_applicant_reminder_recovery_token
-- ---------------------------------------------------------------------
-- The reminder-issued counterpart to create_applicant_recovery_token
-- (Ticket 5.10.1): that function resolves an applicant by *email*
-- because a self-service "I lost my link" request only ever has the
-- email to go on. Here the caller (the automatic 48h job or the manual
-- Office action) already knows the exact applicant_id — this is not a
-- second resume mechanism, it is a second, more direct entry point into
-- the exact same table/consumption RPC/cookie-setting route.
--
-- Same "only one unconsumed token per applicant at a time" invariant as
-- the email-based function, deliberately kept identical: issuing a
-- fresh reminder link invalidates any prior unconsumed token for that
-- applicant, self-service or reminder-issued alike, since both live in
-- the same table and only one raw token can be "the current one" the
-- applicant should use.
--
-- Same eligible-status allowlist as create_applicant_recovery_token
-- (all four applicant_status_enum values) — recovery never changes
-- status or current_step, so this alone grants no editing capability;
-- that is exactly what the scoped applicant_has_open_document_request
-- exception (section 7 below) separately, narrowly governs.
create function public.create_applicant_reminder_recovery_token(
  p_applicant_id uuid,
  p_token_hash text,
  p_expires_at timestamptz
)
returns table (
  recovery_token_id uuid
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_status public.applicant_status_enum;
  v_new_token_id uuid;
begin
  if p_token_hash is null or btrim(p_token_hash) = '' then
    raise exception 'invalid token hash'
      using errcode = 'P0004';
  end if;

  if p_expires_at <= now() then
    raise exception 'invalid expiry'
      using errcode = 'P0004';
  end if;

  select status into v_status
  from public.applicants
  where id = p_applicant_id;

  if not found then
    raise exception 'applicant not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  if v_status not in ('in_progress', 'submitted', 'completed', 'archived') then
    raise exception 'applicant is not eligible for a recovery token'
      using errcode = 'P0003';
  end if;

  update public.applicant_recovery_tokens
  set consumed_at = now()
  where applicant_recovery_tokens.applicant_id = p_applicant_id
    and applicant_recovery_tokens.consumed_at is null;

  insert into public.applicant_recovery_tokens (
    applicant_id, token_hash, expires_at, redirect_target
  )
  values (
    p_applicant_id, p_token_hash, p_expires_at, 'documents'
  )
  returning id into v_new_token_id;

  recovery_token_id := v_new_token_id;
  return next;
end;
$$;

revoke all on function public.create_applicant_reminder_recovery_token(uuid, text, timestamptz) from public;
revoke all on function public.create_applicant_reminder_recovery_token(uuid, text, timestamptz) from anon;
revoke all on function public.create_applicant_reminder_recovery_token(uuid, text, timestamptz) from authenticated;
grant execute on function public.create_applicant_reminder_recovery_token(uuid, text, timestamptz) to service_role;

-- ---------------------------------------------------------------------
-- 3) consume_applicant_recovery_token — additionally returns redirect_target
-- ---------------------------------------------------------------------
-- Same input signature, same locking/atomicity, same every other
-- behavior as Ticket 5.10.1's original — the only change is one
-- additional returned column so the consuming route can honor a
-- reminder-issued token's redirect target instead of always falling
-- back to current_step + 1. Postgres does not allow `create or replace`
-- to change a function's RETURNS TABLE column list, so the existing
-- three-column overload is explicitly dropped first, same pattern
-- 20260803134617_fix_document_replacement_prepare.sql already
-- established for prepare_document_upload's own signature change.
revoke all on function public.consume_applicant_recovery_token(text, uuid, text) from public;
revoke all on function public.consume_applicant_recovery_token(text, uuid, text) from anon;
revoke all on function public.consume_applicant_recovery_token(text, uuid, text) from authenticated;
revoke all on function public.consume_applicant_recovery_token(text, uuid, text) from service_role;

drop function public.consume_applicant_recovery_token(text, uuid, text);

create function public.consume_applicant_recovery_token(
  p_token_hash text,
  p_new_resume_token_id uuid,
  p_new_resume_token_hash text
)
returns table (
  resume_token_id uuid,
  status public.applicant_status_enum,
  current_step integer,
  redirect_target text
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_applicant_id uuid;
  v_redirect_target text;
begin
  if p_token_hash is null or btrim(p_token_hash) = '' then
    raise exception 'invalid token hash'
      using errcode = 'P0004';
  end if;

  if p_new_resume_token_id is null then
    raise exception 'invalid resume token id'
      using errcode = 'P0004';
  end if;

  if p_new_resume_token_hash is null or btrim(p_new_resume_token_hash) = '' then
    raise exception 'invalid resume token hash'
      using errcode = 'P0004';
  end if;

  update public.applicant_recovery_tokens
  set consumed_at = now()
  where applicant_recovery_tokens.token_hash = p_token_hash
    and applicant_recovery_tokens.consumed_at is null
    and applicant_recovery_tokens.expires_at > now()
  returning applicant_recovery_tokens.applicant_id, applicant_recovery_tokens.redirect_target
  into v_applicant_id, v_redirect_target;

  if not found then
    raise exception 'recovery token not found or expired'
      using errcode = 'P0002';
  end if;

  update public.applicants
  set
    resume_token_id = p_new_resume_token_id,
    resume_token_hash = p_new_resume_token_hash,
    last_activity_at = now()
  where public.applicants.id = v_applicant_id
  returning
    public.applicants.resume_token_id,
    public.applicants.status,
    public.applicants.current_step
  into resume_token_id, status, current_step;

  if not found then
    raise exception 'applicant not found for %', v_applicant_id
      using errcode = 'P0002';
  end if;

  redirect_target := v_redirect_target;
  return next;
end;
$$;

revoke all on function public.consume_applicant_recovery_token(text, uuid, text) from public;
revoke all on function public.consume_applicant_recovery_token(text, uuid, text) from anon;
revoke all on function public.consume_applicant_recovery_token(text, uuid, text) from authenticated;
grant execute on function public.consume_applicant_recovery_token(text, uuid, text) to service_role;

-- ---------------------------------------------------------------------
-- 4) applicant_document_reminders
-- ---------------------------------------------------------------------
-- sent_by references auth.users (not office_users directly), same
-- pattern as applicant_export_history.generated_by and
-- office_notes.author_user_id: null means automatic/system-sent, a real
-- id means a specific Office user sent it manually. missing_document_types
-- stores document_type strings (the same values
-- DOCUMENT_REQUIREMENT_DEFINITIONS keys off), not requirement ids —
-- display labels are already a pure lookup from that value everywhere
-- else in this codebase (formatDocumentTypeLabel), and it is also what
-- applicant_has_open_document_request (section 7) joins against, since
-- document_type is stable and unique per (applicant_id, document_type)
-- in applicant_document_requirements.
create table public.applicant_document_reminders (
  id uuid primary key default gen_random_uuid(),
  applicant_id uuid not null
    references public.applicants (id) on delete cascade,
  reminder_type text not null
    check (reminder_type in ('automatic_reminder', 'office_missing_documents_request')),
  sent_by uuid
    references auth.users (id) on delete set null,
  recipient_email text not null,
  missing_document_types text[] not null
    check (array_length(missing_document_types, 1) > 0),
  recovery_token_id uuid
    references public.applicant_recovery_tokens (id) on delete set null,
  sent_at timestamptz not null default now()
);

-- The database-level half of duplicate protection: at most one
-- automatic_reminder row may ever exist per applicant. A partial unique
-- index (not a plain unique constraint on (applicant_id, reminder_type),
-- which would also wrongly cap manual reminders at one) — manual
-- 'office_missing_documents_request' rows are deliberately unlimited,
-- per this ticket's own "manual: allowed multiple times" requirement.
-- This is what actually makes concurrent automatic-reminder runs safe:
-- two simultaneous INSERTs for the same applicant can never both
-- succeed, regardless of what any application-level check already saw.
create unique index applicant_document_reminders_one_automatic
  on public.applicant_document_reminders (applicant_id)
  where reminder_type = 'automatic_reminder';

create index idx_applicant_document_reminders_applicant_id_sent_at
  on public.applicant_document_reminders (applicant_id, sent_at);

alter table public.applicant_document_reminders enable row level security;

-- Append-only: no UPDATE/DELETE grant anywhere in this migration, same
-- posture as applicant_export_history. This SELECT grant exists only
-- for service_role's own direct reads (integration tests, any future
-- diagnostic read) — the Office UI reads through
-- office_get_applicant_document_reminders below, not this grant.
grant select (
  id, applicant_id, reminder_type, sent_by, recipient_email,
  missing_document_types, recovery_token_id, sent_at
)
on public.applicant_document_reminders to service_role;

-- ---------------------------------------------------------------------
-- 5) office_record_document_reminder
-- ---------------------------------------------------------------------
-- Called only *after* the email has already been sent successfully
-- (Resend confirmed) — same ordering principle as
-- office_record_applicant_export ("never record a history row for
-- something that doesn't exist"): a failed send never creates a row,
-- so the next automatic-reminder run naturally retries that applicant
-- with no separate retry bookkeeping needed, and a failed manual send
-- lets Office simply click the button again.
--
-- p_sent_by null means automatic (called by the internal cron route
-- under service_role, no Office session); a real id means manual — the
-- caller decides which, this function does not infer it.
--
-- The unique index above is the actual race-safety guarantee for the
-- automatic case; the explicit exception handler here turns that into
-- a specific, callable P0003 "already sent" outcome instead of a raw,
-- generic unique_violation reaching the client.
create function public.office_record_document_reminder(
  p_applicant_id uuid,
  p_sent_by uuid,
  p_reminder_type text,
  p_recipient_email text,
  p_missing_document_types text[],
  p_recovery_token_id uuid
)
returns table (
  reminder_id uuid,
  sent_at timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_trimmed_email text;
  v_new_id uuid;
  v_sent_at timestamptz;
begin
  if p_reminder_type not in ('automatic_reminder', 'office_missing_documents_request') then
    raise exception 'invalid reminder type'
      using errcode = 'P0004';
  end if;

  v_trimmed_email := lower(btrim(p_recipient_email));
  if v_trimmed_email is null or v_trimmed_email = '' then
    raise exception 'recipient email is required'
      using errcode = 'P0004';
  end if;

  if p_missing_document_types is null or array_length(p_missing_document_types, 1) is null then
    raise exception 'missing document types are required'
      using errcode = 'P0004';
  end if;

  if not exists (select 1 from public.applicants where id = p_applicant_id) then
    raise exception 'applicant not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  begin
    insert into public.applicant_document_reminders (
      applicant_id, sent_by, reminder_type, recipient_email,
      missing_document_types, recovery_token_id
    )
    values (
      p_applicant_id, p_sent_by, p_reminder_type, v_trimmed_email,
      p_missing_document_types, p_recovery_token_id
    )
    returning id, applicant_document_reminders.sent_at into v_new_id, v_sent_at;
  exception
    when unique_violation then
      raise exception 'an automatic reminder was already sent for this applicant'
        using errcode = 'P0003';
  end;

  reminder_id := v_new_id;
  sent_at := v_sent_at;
  return next;
end;
$$;

revoke all on function public.office_record_document_reminder(uuid, uuid, text, text, text[], uuid) from public;
revoke all on function public.office_record_document_reminder(uuid, uuid, text, text, text[], uuid) from anon;
revoke all on function public.office_record_document_reminder(uuid, uuid, text, text, text[], uuid) from authenticated;
grant execute on function public.office_record_document_reminder(uuid, uuid, text, text, text[], uuid) to service_role;

-- ---------------------------------------------------------------------
-- 6) office_get_applicant_document_reminders
-- ---------------------------------------------------------------------
-- "Kommunikationsverlauf" read, newest first. Resolves sent_by ->
-- office_users.full_name exactly like office_get_applicant_export_history
-- resolves generated_by -> generated_by_name, so the caller never sees a
-- raw office user id; null both for a genuinely automatic reminder and
-- for a manual one whose office account no longer resolves to a name —
-- the application layer distinguishes those two cases via reminder_type,
-- not via this column.
create function public.office_get_applicant_document_reminders(
  p_applicant_id uuid
)
returns table (
  reminder_id uuid,
  reminder_type text,
  sent_by_name text,
  recipient_email text,
  missing_document_types text[],
  sent_at timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not exists (select 1 from public.applicants where id = p_applicant_id) then
    raise exception 'applicant not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  return query
  select
    r.id as reminder_id,
    r.reminder_type,
    u.full_name as sent_by_name,
    r.recipient_email,
    r.missing_document_types,
    r.sent_at
  from public.applicant_document_reminders r
  left join public.office_users u on u.id = r.sent_by
  where r.applicant_id = p_applicant_id
  order by r.sent_at desc;
end;
$$;

revoke all on function public.office_get_applicant_document_reminders(uuid) from public;
revoke all on function public.office_get_applicant_document_reminders(uuid) from anon;
revoke all on function public.office_get_applicant_document_reminders(uuid) from authenticated;
grant execute on function public.office_get_applicant_document_reminders(uuid) to service_role;

-- ---------------------------------------------------------------------
-- 7) applicant_has_open_document_request
-- ---------------------------------------------------------------------
-- The sole authorization condition for the scoped post-submission
-- re-upload exception (section 8). True exactly when: (a) this
-- requirement's document_type was named in some
-- 'office_missing_documents_request' reminder for this applicant, and
-- (b) that requirement does not currently have a verified document.
-- Deliberately stateless/derived rather than backed by an explicit
-- "fulfilled" flag: once Office verifies the re-uploaded document, this
-- naturally (and immediately) stops granting access again for that
-- requirement, with no separate "close the request" step to forget: If
-- Office later rejects it, this recomputes to true again automatically
-- (rejected is not verified), matching "Office can re-open it again
-- with another Nachreichung anfordern" without any extra bookkeeping —
-- a fresh reminder is not even required for that case, though Office
-- may still choose to send one to notify the applicant again.
--
-- STABLE (not VOLATILE): reads only, safe to call multiple times within
-- one statement/transaction without re-evaluating side effects.
create function public.applicant_has_open_document_request(
  p_applicant_id uuid,
  p_requirement_id uuid
)
returns boolean
language sql
security definer
set search_path = ''
stable
as $$
  select exists (
    select 1
    from public.applicant_document_reminders r
    join public.applicant_document_requirements req
      on req.id = p_requirement_id
     and req.applicant_id = p_applicant_id
    where r.applicant_id = p_applicant_id
      and r.reminder_type = 'office_missing_documents_request'
      and req.document_type = any(r.missing_document_types)
  )
  and not exists (
    select 1
    from public.applicant_documents d
    where d.requirement_id = p_requirement_id
      and d.status = 'verified'
  );
$$;

revoke all on function public.applicant_has_open_document_request(uuid, uuid) from public;
revoke all on function public.applicant_has_open_document_request(uuid, uuid) from anon;
revoke all on function public.applicant_has_open_document_request(uuid, uuid) from authenticated;
grant execute on function public.applicant_has_open_document_request(uuid, uuid) to service_role;

-- ---------------------------------------------------------------------
-- 8) applicant_open_document_request_requirement_ids
-- ---------------------------------------------------------------------
-- Set-returning counterpart to applicant_has_open_document_request
-- above — same two conditions (requested via an open
-- 'office_missing_documents_request', not yet verified), evaluated once
-- for every one of the applicant's requirements instead of once per
-- requirement_id. Used by lib/applicants/document-service.ts (the
-- applicant-facing Documents page loader) to decide, in a single call
-- per page load, exactly which requirement rows get an upload control
-- for a submitted applicant — without duplicating this predicate in
-- TypeScript. Never used for authorization itself: the four RPCs below
-- remain the sole authoritative enforcement, this is purely a display
-- decision for the page that's about to call them.
create function public.applicant_open_document_request_requirement_ids(
  p_applicant_id uuid
)
returns table (
  requirement_id uuid
)
language sql
security definer
set search_path = ''
stable
as $$
  select req.id as requirement_id
  from public.applicant_document_requirements req
  where req.applicant_id = p_applicant_id
    and exists (
      select 1
      from public.applicant_document_reminders r
      where r.applicant_id = p_applicant_id
        and r.reminder_type = 'office_missing_documents_request'
        and req.document_type = any(r.missing_document_types)
    )
    and not exists (
      select 1
      from public.applicant_documents d
      where d.requirement_id = req.id
        and d.status = 'verified'
    );
$$;

revoke all on function public.applicant_open_document_request_requirement_ids(uuid) from public;
revoke all on function public.applicant_open_document_request_requirement_ids(uuid) from anon;
revoke all on function public.applicant_open_document_request_requirement_ids(uuid) from authenticated;
grant execute on function public.applicant_open_document_request_requirement_ids(uuid) to service_role;

-- ---------------------------------------------------------------------
-- 9) prepare_document_upload / confirm_document_upload /
--    supersede_document / confirm_document_replacement
-- ---------------------------------------------------------------------
-- Every other check in all four functions below is byte-for-byte
-- identical to the currently-live definition — only the in_progress
-- guard condition changes, and only by widening it with the narrow,
-- explicitly-approved exception above. completed/archived applicants,
-- and every requirement on a submitted applicant that was never named
-- in an open office_missing_documents_request, are exactly as locked
-- as they were before this migration.

create or replace function public.prepare_document_upload(
  p_applicant_id uuid,
  p_requirement_id uuid,
  p_original_filename text,
  p_mime_type text,
  p_file_size bigint,
  p_replaced_document_id uuid default null
)
returns table (
  document_id uuid,
  storage_path text
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_applicant_status public.applicant_status_enum;
  v_document_type text;
  v_max_files smallint;
  v_active_count bigint;
  v_replaced_status public.document_status_enum;
  v_document_id uuid;
  v_extension text;
  v_storage_path text;
  v_trimmed_filename text;
begin
  select status into v_applicant_status
  from public.applicants
  where id = p_applicant_id;

  if not found then
    raise exception 'applicant not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  -- Requirement ownership is now checked here, before the status guard
  -- (moved up from its prior position immediately after it) — the
  -- guard below needs a requirement_id already confirmed to belong to
  -- this applicant before it can be trusted in
  -- applicant_has_open_document_request. Existence/ownership semantics
  -- (P0002 when not found) are otherwise unchanged.
  select document_type, max_files into v_document_type, v_max_files
  from public.applicant_document_requirements
  where id = p_requirement_id
    and applicant_id = p_applicant_id;

  if not found then
    raise exception 'requirement not found for applicant'
      using errcode = 'P0002';
  end if;

  if v_applicant_status <> 'in_progress'
     and not (
       v_applicant_status = 'submitted'
       and public.applicant_has_open_document_request(p_applicant_id, p_requirement_id)
     )
  then
    raise exception 'applicant is not in progress'
      using errcode = 'P0003';
  end if;

  v_trimmed_filename := btrim(p_original_filename);
  if v_trimmed_filename = '' or length(v_trimmed_filename) > 255 then
    raise exception 'invalid original filename'
      using errcode = 'P0004';
  end if;

  if p_file_size <= 0 or p_file_size > 10485760 then
    raise exception 'invalid file size'
      using errcode = 'P0004';
  end if;

  if p_mime_type not in ('application/pdf', 'image/jpeg', 'image/png') then
    raise exception 'unsupported mime type'
      using errcode = 'P0004';
  end if;

  if p_replaced_document_id is not null then
    select status into v_replaced_status
    from public.applicant_documents
    where id = p_replaced_document_id
      and applicant_id = p_applicant_id
      and requirement_id = p_requirement_id;

    if not found then
      raise exception 'replacement target not found for applicant and requirement'
        using errcode = 'P0002';
    end if;

    if v_replaced_status not in ('uploaded', 'rejected') then
      raise exception 'replacement target cannot be replaced from its current status'
        using errcode = 'P0003';
    end if;
  end if;

  select count(*) into v_active_count
  from public.applicant_documents
  where requirement_id = p_requirement_id
    and status in ('pending_upload', 'uploaded', 'verified')
    and (p_replaced_document_id is null or id <> p_replaced_document_id);

  if v_active_count >= v_max_files then
    raise exception 'maximum files reached for requirement'
      using errcode = 'P0003';
  end if;

  v_document_id := gen_random_uuid();

  v_extension := case p_mime_type
    when 'application/pdf' then 'pdf'
    when 'image/jpeg' then 'jpg'
    when 'image/png' then 'png'
  end;

  v_storage_path := 'applicants/' || p_applicant_id::text || '/'
    || p_requirement_id::text || '/' || v_document_id::text || '.' || v_extension;

  insert into public.applicant_documents (
    id,
    applicant_id,
    requirement_id,
    document_type,
    storage_path,
    original_filename,
    mime_type,
    file_size,
    status
  )
  values (
    v_document_id,
    p_applicant_id,
    p_requirement_id,
    v_document_type,
    v_storage_path,
    v_trimmed_filename,
    p_mime_type,
    p_file_size,
    'pending_upload'
  );

  return query select v_document_id, v_storage_path;
end;
$$;

revoke all on function public.prepare_document_upload(
  uuid, uuid, text, text, bigint, uuid
) from public;
revoke all on function public.prepare_document_upload(
  uuid, uuid, text, text, bigint, uuid
) from anon;
revoke all on function public.prepare_document_upload(
  uuid, uuid, text, text, bigint, uuid
) from authenticated;
grant execute on function public.prepare_document_upload(
  uuid, uuid, text, text, bigint, uuid
) to service_role;

create or replace function public.confirm_document_upload(
  p_applicant_id uuid,
  p_document_id uuid
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_applicant_status public.applicant_status_enum;
  v_requirement_id uuid;
begin
  select status into v_applicant_status
  from public.applicants
  where id = p_applicant_id;

  if not found then
    raise exception 'applicant not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  -- Looked up here (new) purely to feed the guard below — if this
  -- document doesn't belong to this applicant, v_requirement_id stays
  -- null, applicant_has_open_document_request trivially returns false,
  -- and the existing UPDATE ... WHERE below still correctly reports
  -- "document not found or not pending upload" exactly as before.
  select requirement_id into v_requirement_id
  from public.applicant_documents
  where id = p_document_id
    and applicant_id = p_applicant_id;

  if v_applicant_status <> 'in_progress'
     and not (
       v_applicant_status = 'submitted'
       and public.applicant_has_open_document_request(p_applicant_id, v_requirement_id)
     )
  then
    raise exception 'applicant is not in progress'
      using errcode = 'P0003';
  end if;

  update public.applicant_documents
  set
    status = 'uploaded',
    uploaded_at = now()
  where id = p_document_id
    and applicant_id = p_applicant_id
    and status = 'pending_upload';

  if not found then
    raise exception 'document not found or not pending upload'
      using errcode = 'P0002';
  end if;

  return p_document_id;
end;
$$;

revoke all on function public.confirm_document_upload(uuid, uuid) from public;
revoke all on function public.confirm_document_upload(uuid, uuid) from anon;
revoke all on function public.confirm_document_upload(uuid, uuid) from authenticated;
grant execute on function public.confirm_document_upload(uuid, uuid) to service_role;

create or replace function public.supersede_document(
  p_applicant_id uuid,
  p_document_id uuid
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_applicant_status public.applicant_status_enum;
  v_current_status public.document_status_enum;
  v_requirement_id uuid;
begin
  select status into v_applicant_status
  from public.applicants
  where id = p_applicant_id;

  if not found then
    raise exception 'applicant not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  -- Moved up from immediately after the status guard (unchanged
  -- otherwise) so requirement_id is available to the guard below.
  select status, requirement_id into v_current_status, v_requirement_id
  from public.applicant_documents
  where id = p_document_id
    and applicant_id = p_applicant_id;

  if not found then
    raise exception 'document not found for applicant'
      using errcode = 'P0002';
  end if;

  if v_applicant_status <> 'in_progress'
     and not (
       v_applicant_status = 'submitted'
       and public.applicant_has_open_document_request(p_applicant_id, v_requirement_id)
     )
  then
    raise exception 'applicant is not in progress'
      using errcode = 'P0003';
  end if;

  if v_current_status not in ('pending_upload', 'uploaded', 'rejected') then
    raise exception 'document cannot be superseded from its current status'
      using errcode = 'P0003';
  end if;

  update public.applicant_documents
  set status = 'superseded'
  where id = p_document_id
    and applicant_id = p_applicant_id;

  return p_document_id;
end;
$$;

revoke all on function public.supersede_document(uuid, uuid) from public;
revoke all on function public.supersede_document(uuid, uuid) from anon;
revoke all on function public.supersede_document(uuid, uuid) from authenticated;
grant execute on function public.supersede_document(uuid, uuid) to service_role;

create or replace function public.confirm_document_replacement(
  p_applicant_id uuid,
  p_new_document_id uuid,
  p_replaced_document_id uuid
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_applicant_status public.applicant_status_enum;
  v_new_status public.document_status_enum;
  v_new_requirement_id uuid;
  v_replaced_status public.document_status_enum;
  v_replaced_requirement_id uuid;
begin
  select status into v_applicant_status
  from public.applicants
  where id = p_applicant_id;

  if not found then
    raise exception 'applicant not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  -- Moved up from immediately after the status guard (unchanged
  -- otherwise) so requirement_id is available to the guard below. The
  -- replaced document's own requirement is still looked up and
  -- cross-checked afterward, unchanged.
  select status, requirement_id into v_new_status, v_new_requirement_id
  from public.applicant_documents
  where id = p_new_document_id
    and applicant_id = p_applicant_id;

  if not found then
    raise exception 'new document not found for applicant'
      using errcode = 'P0002';
  end if;

  if v_applicant_status <> 'in_progress'
     and not (
       v_applicant_status = 'submitted'
       and public.applicant_has_open_document_request(p_applicant_id, v_new_requirement_id)
     )
  then
    raise exception 'applicant is not in progress'
      using errcode = 'P0003';
  end if;

  select status, requirement_id into v_replaced_status, v_replaced_requirement_id
  from public.applicant_documents
  where id = p_replaced_document_id
    and applicant_id = p_applicant_id;

  if not found then
    raise exception 'replaced document not found for applicant'
      using errcode = 'P0002';
  end if;

  if v_new_requirement_id is distinct from v_replaced_requirement_id then
    raise exception 'documents belong to different requirements'
      using errcode = 'P0003';
  end if;

  if v_new_status <> 'pending_upload' then
    raise exception 'new document is not pending upload'
      using errcode = 'P0003';
  end if;

  if v_replaced_status not in ('uploaded', 'rejected') then
    raise exception 'replaced document cannot be replaced from its current status'
      using errcode = 'P0003';
  end if;

  update public.applicant_documents
  set status = 'uploaded', uploaded_at = now()
  where id = p_new_document_id
    and applicant_id = p_applicant_id;

  update public.applicant_documents
  set status = 'superseded'
  where id = p_replaced_document_id
    and applicant_id = p_applicant_id;

  return p_new_document_id;
end;
$$;

revoke all on function public.confirm_document_replacement(
  uuid, uuid, uuid
) from public;
revoke all on function public.confirm_document_replacement(
  uuid, uuid, uuid
) from anon;
revoke all on function public.confirm_document_replacement(
  uuid, uuid, uuid
) from authenticated;
grant execute on function public.confirm_document_replacement(
  uuid, uuid, uuid
) to service_role;

-- ---------------------------------------------------------------------
-- 10) internal_list_automatic_reminder_candidates
-- ---------------------------------------------------------------------
-- Read-only. Narrows to plain column filters only — status, a 48-hour
-- age check against the existing applicants.created_at (already exactly
-- "when the applicant started onboarding", set once by
-- create_applicant_session, no new column needed for this), and "no
-- automatic reminder row exists yet". Returns the profile fields
-- (current_status, is_eu_citizen) the application layer needs to run
-- deriveApplicableDocumentRequirements per candidate and load their
-- actual document state via the existing loadApplicantDocumentsDraft —
-- this function does not, and must not, decide what's missing itself.
create function public.internal_list_automatic_reminder_candidates()
returns table (
  applicant_id uuid,
  email text,
  current_status public.current_status_enum,
  is_eu_citizen boolean
)
language sql
security definer
set search_path = ''
stable
as $$
  select
    a.id as applicant_id,
    a.email,
    p.current_status,
    p.is_eu_citizen
  from public.applicants a
  join public.applicant_profiles p on p.applicant_id = a.id
  where a.status = 'in_progress'
    and a.created_at <= now() - interval '48 hours'
    and not exists (
      select 1
      from public.applicant_document_reminders r
      where r.applicant_id = a.id
        and r.reminder_type = 'automatic_reminder'
    );
$$;

revoke all on function public.internal_list_automatic_reminder_candidates() from public;
revoke all on function public.internal_list_automatic_reminder_candidates() from anon;
revoke all on function public.internal_list_automatic_reminder_candidates() from authenticated;
grant execute on function public.internal_list_automatic_reminder_candidates() to service_role;
