-- Office applicant review workflow (Ticket 5.13.4).
--
-- Adds a separate HR-review status machine for submitted applicants,
-- deliberately independent of applicants.status (applicant_status_enum
-- stays exactly what it always was: the onboarding *technical* lifecycle
-- — in_progress/submitted/completed/archived — and is untouched by this
-- migration). Office workflow status answers a different question ("how
-- far has HR gotten reviewing this submission?"), so it gets its own
-- enum, its own current-state table, and its own append-only history
-- table rather than overloading applicants.status or expanding it with
-- more values.
--
-- Full inspection findings that shaped this design (see the ticket's
-- own architecture-report requirement):
--   - no RPC in this codebase has ever set applicants.status to
--     'completed' or 'archived' — only 'in_progress' -> 'submitted' via
--     submit_applicant_onboarding is reachable in production; both
--     other values exist only via direct test-only SQL. Office workflow
--     therefore only ever needs to *start* at 'submitted';
--   - the post-submission read-only lock (assert_applicant_in_progress,
--     used by all five profile-update RPCs, plus the four independent
--     in_progress-only checks in the Documents RPCs) is absolute, and
--     nothing in this codebase reopens it — not even the recovery-token
--     flow, whose own migration explicitly documents that "recovery
--     never changes status or current_step, so granting a submitted
--     applicant a fresh session does not reopen editing." Building a
--     real, automatic clarification_required -> applicant_corrected
--     transition (applicant edits, resubmits, system detects it) would
--     require reopening that lock across nine existing RPCs plus the
--     applicant-facing session/routing — a separate, larger piece of
--     work. Per explicit product decision, applicant_corrected is a
--     manual, honestly-labeled Office transition in this v1 ("Office
--     confirms correction received via an out-of-band channel"), not a
--     simulated automatic detection. A real applicant-side reopen/
--     resubmit flow is left to a follow-up ticket;
--   - office_notes (created in the original schema migration) has zero
--     grants, zero RPCs, and zero app-code references anywhere in this
--     repository — it is a dead table reserved for an unrelated future
--     "internal notes" feature, not a structured store for a
--     clarification reason. Not reused here;
--   - no audit_log/audit_trail table exists anywhere. This migration
--     does not create a general-purpose one either — only the
--     purpose-built applicant_workflow_events table below, matching the
--     ticket's explicit "do not create a general audit_logs table"
--     instruction while still giving Office real history.
--
-- Data model: applicant_office_workflow holds exactly the current state
-- (one row per applicant, once workflow has started); applicant_workflow_events
-- is a small append-only log of every transition. An events table was
-- chosen over one timestamp column per state (the ticket's own
-- alternative) because it scales to new states without a schema change,
-- and because "who did what, when, and why" is naturally one row per
-- event rather than N nullable timestamp/actor column pairs on the
-- current-state table.

create type public.office_workflow_status_enum as enum (
  'submitted', 'in_review', 'clarification_required',
  'applicant_corrected', 'approved', 'export_ready'
);

create table public.applicant_office_workflow (
  applicant_id uuid primary key
    references public.applicants (id) on delete cascade,
  status public.office_workflow_status_enum not null,
  -- The most recent clarification message, if one was ever requested.
  -- Deliberately never cleared on later transitions (applicant_corrected,
  -- in_review, ...) — it stays visible as context for why a correction
  -- was requested in the first place, matching the ticket's UI
  -- requirement to show "clarification reason if present" rather than
  -- only while clarification_required is the current status.
  clarification_reason text,
  last_changed_by uuid
    references auth.users (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create trigger set_applicant_office_workflow_updated_at
  before update on public.applicant_office_workflow
  for each row
  execute function public.set_updated_at();

alter table public.applicant_office_workflow enable row level security;

-- The RPCs below need no grant of their own (SECURITY DEFINER runs as
-- postgres, the table owner, regardless of the caller's grants — same
-- point every prior access migration in this project already makes).
-- This grant exists solely so service_role's own direct reads (this
-- project's integration tests, and any future server-only diagnostic
-- read) can SELECT these columns at all — RLS being enabled does not
-- itself grant anything.
grant select (applicant_id, status, clarification_reason, last_changed_by, created_at, updated_at)
  on public.applicant_office_workflow to service_role;

-- ---------------------------------------------------------------------
-- applicant_workflow_events — append-only transition history.
-- ---------------------------------------------------------------------
-- from_status is null only for the very first event (applicant
-- submission creating the workflow — there is no "from" state).
-- changed_by is null for that same system/applicant-triggered event and
-- non-null for every Office-triggered transition thereafter. The CHECK
-- constraint below is the one integrity rule enforceable independently
-- of the RPC layer: a clarification_required event must always carry a
-- reason — matches office_transition_applicant_workflow's own
-- validation, stated twice deliberately (defense in depth, same
-- reasoning as this project's other CHECK constraints).
create table public.applicant_workflow_events (
  id uuid primary key default gen_random_uuid(),
  applicant_id uuid not null
    references public.applicants (id) on delete cascade,
  from_status public.office_workflow_status_enum,
  to_status public.office_workflow_status_enum not null,
  changed_by uuid
    references auth.users (id) on delete set null,
  reason text,
  created_at timestamptz not null default now(),
  constraint applicant_workflow_events_reason_required_for_clarification
    check (to_status <> 'clarification_required' or reason is not null)
);

create index idx_applicant_workflow_events_applicant_id_created_at
  on public.applicant_workflow_events (applicant_id, created_at);

alter table public.applicant_workflow_events enable row level security;

grant select (id, applicant_id, from_status, to_status, changed_by, reason, created_at)
  on public.applicant_workflow_events to service_role;

-- ---------------------------------------------------------------------
-- office_transition_applicant_workflow
-- ---------------------------------------------------------------------
-- The single RPC for every workflow transition (chosen over one RPC per
-- transition, per the ticket's own stated preference): the allowed-
-- transition matrix lives in exactly one place, is exercised by exactly
-- one code path regardless of which button Office clicked, and every
-- future state this workflow gains needs only a new pair in the
-- whitelist below, not a new function.
--
-- p_target_status is text, not the enum type directly: an invalid
-- literal against an enum-typed parameter fails at the PostgREST/
-- Postgres call boundary with a generic invalid_text_representation
-- (22P02), before this function's body ever runs — which would leak an
-- unpredictable, ungoverned error code to the caller. Validating a text
-- parameter against an explicit allowlist here keeps every failure mode
-- on this project's own P0002/P0003/P0004 convention.
--
-- p_office_user_id is trusted from the caller exactly like every other
-- Office-facing RPC in this project (see 20260813090000's own header
-- comment) — lib/office/session.ts's verifyOfficeSession() is what
-- authoritatively establishes it before this function is ever called.
--
-- The workflow row is locked with `for update` before its status is
-- read — without it, two concurrent transition calls could both read
-- the same "current" status and both succeed in applying two different,
-- mutually-exclusive transitions from it. Postgres blocks the second
-- caller until the first commits, so the second call re-reads the
-- already-updated status and is correctly rejected as an invalid
-- transition from the new (not the stale) state.
create function public.office_transition_applicant_workflow(
  p_applicant_id uuid,
  p_target_status text,
  p_office_user_id uuid,
  p_clarification_reason text default null
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_applicant_status public.applicant_status_enum;
  v_current public.office_workflow_status_enum;
  v_target public.office_workflow_status_enum;
  v_allowed boolean;
  v_trimmed_reason text;
begin
  if p_target_status not in (
    'in_review', 'clarification_required', 'applicant_corrected', 'approved', 'export_ready'
  ) then
    raise exception 'invalid target workflow status' using errcode = 'P0004';
  end if;
  v_target := p_target_status::public.office_workflow_status_enum;

  select status into v_applicant_status
  from public.applicants
  where id = p_applicant_id;

  if not found then
    raise exception 'applicant not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  -- Office review is only ever active while the applicant's technical
  -- status is 'submitted' — 'in_progress' never has a workflow row at
  -- all (created only at the submission write boundary, see
  -- submit_applicant_onboarding below), and 'completed'/'archived' are
  -- both currently unreachable in production but are defensively
  -- excluded here too, matching the ticket's "archived/completed ->
  -- read-only, excluded from active workflow" eligibility rule.
  if v_applicant_status <> 'submitted' then
    raise exception 'applicant is not in an active review state'
      using errcode = 'P0003';
  end if;

  select status into v_current
  from public.applicant_office_workflow
  where applicant_id = p_applicant_id
  for update;

  if not found then
    raise exception 'workflow not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  v_allowed :=
    (v_current = 'submitted' and v_target = 'in_review')
    or (v_current = 'in_review' and v_target = 'clarification_required')
    or (v_current = 'in_review' and v_target = 'approved')
    or (v_current = 'clarification_required' and v_target = 'applicant_corrected')
    or (v_current = 'applicant_corrected' and v_target = 'in_review')
    or (v_current = 'approved' and v_target = 'export_ready');

  if not v_allowed then
    raise exception 'transition from % to % is not allowed', v_current, v_target
      using errcode = 'P0003';
  end if;

  if v_target = 'clarification_required' then
    v_trimmed_reason := btrim(p_clarification_reason);
    if v_trimmed_reason is null or v_trimmed_reason = '' then
      raise exception 'clarification reason is required'
        using errcode = 'P0004';
    end if;
    if char_length(v_trimmed_reason) > 2000 then
      raise exception 'clarification reason is too long'
        using errcode = 'P0004';
    end if;

    update public.applicant_office_workflow
    set status = v_target, last_changed_by = p_office_user_id, clarification_reason = v_trimmed_reason
    where applicant_id = p_applicant_id;
  else
    v_trimmed_reason := null;

    update public.applicant_office_workflow
    set status = v_target, last_changed_by = p_office_user_id
    where applicant_id = p_applicant_id;
  end if;

  insert into public.applicant_workflow_events (applicant_id, from_status, to_status, changed_by, reason)
  values (p_applicant_id, v_current, v_target, p_office_user_id, v_trimmed_reason);

  return p_applicant_id;
end;
$$;

revoke all on function public.office_transition_applicant_workflow(uuid, text, uuid, text) from public;
revoke all on function public.office_transition_applicant_workflow(uuid, text, uuid, text) from anon;
revoke all on function public.office_transition_applicant_workflow(uuid, text, uuid, text) from authenticated;
grant execute on function public.office_transition_applicant_workflow(uuid, text, uuid, text) to service_role;

-- ---------------------------------------------------------------------
-- office_get_applicant_workflow — current state, read-only.
-- ---------------------------------------------------------------------
-- Zero rows is a normal, expected outcome (an in_progress applicant has
-- no workflow row yet) — not an error. Only an unknown applicant_id
-- raises P0002; this mirrors office_get_applicant_document_history's
-- own posture (Ticket 5.13.3).
create function public.office_get_applicant_workflow(
  p_applicant_id uuid
)
returns table (
  status public.office_workflow_status_enum,
  clarification_reason text,
  last_changed_by uuid,
  created_at timestamptz,
  updated_at timestamptz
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
    w.status,
    w.clarification_reason,
    w.last_changed_by,
    w.created_at,
    w.updated_at
  from public.applicant_office_workflow w
  where w.applicant_id = p_applicant_id;
end;
$$;

revoke all on function public.office_get_applicant_workflow(uuid) from public;
revoke all on function public.office_get_applicant_workflow(uuid) from anon;
revoke all on function public.office_get_applicant_workflow(uuid) from authenticated;
grant execute on function public.office_get_applicant_workflow(uuid) to service_role;

-- ---------------------------------------------------------------------
-- office_get_applicant_workflow_history — event log, read-only.
-- ---------------------------------------------------------------------
create function public.office_get_applicant_workflow_history(
  p_applicant_id uuid
)
returns table (
  event_id uuid,
  from_status public.office_workflow_status_enum,
  to_status public.office_workflow_status_enum,
  changed_by uuid,
  reason text,
  created_at timestamptz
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
    e.id as event_id,
    e.from_status,
    e.to_status,
    e.changed_by,
    e.reason,
    e.created_at
  from public.applicant_workflow_events e
  where e.applicant_id = p_applicant_id
  order by e.created_at asc;
end;
$$;

revoke all on function public.office_get_applicant_workflow_history(uuid) from public;
revoke all on function public.office_get_applicant_workflow_history(uuid) from anon;
revoke all on function public.office_get_applicant_workflow_history(uuid) from authenticated;
grant execute on function public.office_get_applicant_workflow_history(uuid) to service_role;

-- ---------------------------------------------------------------------
-- submit_applicant_onboarding — extended to start the workflow.
-- ---------------------------------------------------------------------
-- Per the ticket's own stated principle ("workflow creation should
-- happen at the write boundary that causes submission, not as a
-- side-effect of Office reads"), the initial applicant_office_workflow
-- row and its opening applicant_workflow_events row are created inside
-- the same atomic transaction as the 'submitted' status write itself —
-- not lazily on first Office access. Both inserts sit after the
-- existing update statements and before the final RETURN, so a failure
-- anywhere above (an incomplete profile, an unconfirmed declaration,
-- ...) still aborts the whole transaction with no workflow row created,
-- exactly matching the already-atomic behavior of everything else in
-- this function.
--
-- The idempotent early-return path (already-'submitted' applicants,
-- line ~14 below) returns before reaching either insert, so this only
-- ever runs once per applicant in practice; `on conflict do nothing` on
-- the workflow-row insert is still added purely as a defensive
-- safeguard against the current unique constraint, not because a
-- realistic double-insert path exists.
--
-- Signature (5 args) and every line of business logic above the two new
-- inserts are unchanged, byte-for-byte, from
-- 20260807150000_remove_required_consent_given.sql — this is a
-- `create or replace`, not a drop+recreate, because the signature does
-- not change.
create or replace function public.submit_applicant_onboarding(
  p_applicant_id uuid,
  p_information_correct boolean,
  p_privacy_notice_acknowledged boolean,
  p_document_authenticity_confirmed boolean,
  p_privacy_notice_version text
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_status public.applicant_status_enum;
  v_first_name text;
  v_last_name text;
  v_date_of_birth date;
  v_street text;
  v_house_number text;
  v_postal_code text;
  v_city text;
  v_country text;
  v_contact_phone text;
  v_nationality text;
  v_current_status public.current_status_enum;
  v_other_current_status text;
  v_preferred_employment_type public.employment_type_enum;
  v_desired_start_date date;
  v_weekly_hours numeric;
  v_employment_priority public.employment_priority_enum;
  v_account_holder text;
  v_iban text;
  v_tax_id text;
  v_insurance_type public.insurance_type_enum;
  v_insurance_status public.insurance_status_enum;
  v_provider_name text;
  v_is_eu_citizen boolean;
  v_has_residence_permit boolean;
  v_has_work_permit boolean;
  v_has_active_document boolean;
  v_trimmed_privacy_notice_version text;
begin
  -- A. Applicant existence/status. Idempotent on 'submitted': return
  -- immediately, before any further check or write. 'completed'/
  -- 'archived' are rejected — only 'in_progress' may perform a first
  -- submission.
  select status into v_status
  from public.applicants
  where id = p_applicant_id;

  if not found then
    raise exception 'applicant not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  if v_status = 'submitted' then
    return p_applicant_id;
  end if;

  if v_status <> 'in_progress' then
    raise exception 'applicant is not in progress'
      using errcode = 'P0003';
  end if;

  -- B. Applicant-profile existence, loading exactly the stored values
  -- needed for the completeness checks below. Nothing here trusts
  -- client input for what's "complete" — only the database row.
  select
    first_name, last_name, date_of_birth,
    street, house_number, postal_code, city, country, contact_phone,
    nationality,
    current_status, other_current_status, preferred_employment_type,
    desired_start_date, weekly_hours, employment_priority,
    account_holder, iban, tax_id,
    insurance_type, insurance_status, provider_name,
    is_eu_citizen, has_residence_permit, has_work_permit
  into
    v_first_name, v_last_name, v_date_of_birth,
    v_street, v_house_number, v_postal_code, v_city, v_country, v_contact_phone,
    v_nationality,
    v_current_status, v_other_current_status, v_preferred_employment_type,
    v_desired_start_date, v_weekly_hours, v_employment_priority,
    v_account_holder, v_iban, v_tax_id,
    v_insurance_type, v_insurance_status, v_provider_name,
    v_is_eu_citizen, v_has_residence_permit, v_has_work_permit
  from public.applicant_profiles
  where applicant_id = p_applicant_id;

  if not found then
    raise exception 'applicant profile not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  -- C. Required profile completeness. Ticket 5.11.6B adds nationality
  -- and is_eu_citizen to this list — both are now required, exactly
  -- like every other field here.
  --
  -- preferred_employment_type/weekly_hours/employment_priority are
  -- deliberately no longer checked here (see
  -- 20260806090000_remove_obsolete_employment_completeness_checks.sql).
  if v_first_name is null or v_last_name is null or v_date_of_birth is null
    or v_street is null or v_house_number is null or v_postal_code is null
    or v_city is null or v_country is null or v_contact_phone is null
    or v_nationality is null
    or v_current_status is null
    or v_desired_start_date is null
    or v_account_holder is null or v_iban is null
    or v_insurance_type is null or v_insurance_status is null or v_provider_name is null
    or v_is_eu_citizen is null
  then
    raise exception 'applicant profile is incomplete'
      using errcode = 'P0004';
  end if;

  -- Conditional: the stored is_eu_citizen must match what nationality
  -- currently derives to (Ticket 5.11.6B). A single IS DISTINCT FROM
  -- comparison catches both an unrecognized nationality (the helper
  -- returns null here, which is distinct from the already-confirmed
  -- non-null v_is_eu_citizen above) and any other drift between the
  -- two columns — defense-in-depth for data that predates
  -- update_personal_data's now-guaranteed sync between them.
  if public.derive_is_eu_citizen_from_nationality(v_nationality) is distinct from v_is_eu_citizen
  then
    raise exception 'applicant profile is incomplete'
      using errcode = 'P0004';
  end if;

  -- Conditional: other_current_status only required when
  -- current_status = 'other' (mirrors employment-schema.ts's
  -- superRefine exactly).
  if v_current_status = 'other'
    and (v_other_current_status is null or btrim(v_other_current_status) = '')
  then
    raise exception 'applicant profile is incomplete'
      using errcode = 'P0004';
  end if;

  -- Conditional: residence/work permit answers only required for
  -- non-EU citizens (mirrors additional-info-schema.ts's superRefine
  -- exactly). permit_valid_until stays optional regardless. No
  -- corresponding check exists for EU applicants' permits being null —
  -- update_personal_data (live) and this ticket's backfill (existing
  -- data) already guarantee that invariant structurally.
  if v_is_eu_citizen = false
    and (v_has_residence_permit is null or v_has_work_permit is null)
  then
    raise exception 'applicant profile is incomplete'
      using errcode = 'P0004';
  end if;

  -- D. Declaration validation. information_correct and
  -- privacy_notice_acknowledged are always required (required_consent_given
  -- — the AGB/terms checkbox — removed entirely, per explicit product
  -- request; see this migration's header comment).
  -- document_authenticity_confirmed is required only when at least one
  -- non-superseded uploaded document exists (uploaded, verified, or
  -- rejected — pending_upload and superseded never count, matching
  -- every other active-document rule in this project).
  if p_information_correct is distinct from true
    or p_privacy_notice_acknowledged is distinct from true
  then
    raise exception 'required declarations are not confirmed'
      using errcode = 'P0004';
  end if;

  select exists (
    select 1
    from public.applicant_documents
    where applicant_id = p_applicant_id
      and status in ('uploaded', 'verified', 'rejected')
  ) into v_has_active_document;

  if v_has_active_document and p_document_authenticity_confirmed is distinct from true then
    raise exception 'document authenticity must be confirmed'
      using errcode = 'P0004';
  end if;

  -- E. Privacy version: caller-supplied, never hardcoded here.
  v_trimmed_privacy_notice_version := btrim(p_privacy_notice_version);
  if v_trimmed_privacy_notice_version = '' then
    raise exception 'privacy notice version is required'
      using errcode = 'P0004';
  end if;

  -- F. Atomic submission. No document-completeness check, no
  -- office-verification check, no email, no reminder logic.
  -- document_authenticity_confirmed is stored as v_has_active_document:
  -- true only when a qualifying document exists (in which case D above
  -- already guaranteed p_document_authenticity_confirmed = true);
  -- false whenever no qualifying document exists, regardless of what
  -- was passed in.
  update public.applicant_profiles
  set
    information_correct = true,
    privacy_notice_acknowledged = true,
    document_authenticity_confirmed = v_has_active_document,
    privacy_notice_version = v_trimmed_privacy_notice_version,
    declarations_confirmed_at = now()
  where applicant_id = p_applicant_id;

  update public.applicants
  set
    status = 'submitted',
    submitted_at = now(),
    last_activity_at = now(),
    current_step = greatest(current_step, 8)
  where id = p_applicant_id;

  -- G. Start the Office review workflow (Ticket 5.13.4) at exactly this
  -- write boundary — see this migration's own header comment.
  -- changed_by/last_changed_by are both null: this is an
  -- applicant-triggered event, not an Office action.
  insert into public.applicant_office_workflow (applicant_id, status)
  values (p_applicant_id, 'submitted')
  on conflict (applicant_id) do nothing;

  insert into public.applicant_workflow_events (applicant_id, from_status, to_status, changed_by, reason)
  values (p_applicant_id, null, 'submitted', null, null);

  return p_applicant_id;
end;
$$;

revoke all on function public.submit_applicant_onboarding(
  uuid, boolean, boolean, boolean, text
) from public;
revoke all on function public.submit_applicant_onboarding(
  uuid, boolean, boolean, boolean, text
) from anon;
revoke all on function public.submit_applicant_onboarding(
  uuid, boolean, boolean, boolean, text
) from authenticated;
grant execute on function public.submit_applicant_onboarding(
  uuid, boolean, boolean, boolean, text
) to service_role;

-- ---------------------------------------------------------------------
-- Backfill — any applicant already 'submitted' before this migration
-- ran gets a workflow row too, so Office review isn't unavailable for
-- pre-existing submissions. Guarded with NOT EXISTS/idempotent inserts
-- so re-running this migration file (e.g. a local `supabase db reset`)
-- never double-inserts. created_at/updated_at are backdated to
-- submitted_at where known, rather than "now()", so the workflow's own
-- history doesn't misrepresent when the applicant actually submitted.
-- ---------------------------------------------------------------------
insert into public.applicant_office_workflow (applicant_id, status, created_at, updated_at)
select a.id, 'submitted', coalesce(a.submitted_at, a.created_at), coalesce(a.submitted_at, a.created_at)
from public.applicants a
where a.status = 'submitted'
on conflict (applicant_id) do nothing;

insert into public.applicant_workflow_events (applicant_id, from_status, to_status, changed_by, reason, created_at)
select a.id, null, 'submitted', null, null, coalesce(a.submitted_at, a.created_at)
from public.applicants a
where a.status = 'submitted'
  and not exists (
    select 1 from public.applicant_workflow_events e where e.applicant_id = a.id
  );

-- ---------------------------------------------------------------------
-- office_list_applicants — extended with workflow_status.
-- ---------------------------------------------------------------------
-- Purely additive: one new nullable LEFT JOIN column, same signature,
-- same filters, same sort options, same pagination shape. null for any
-- applicant with no workflow row yet (in_progress applicants) — the
-- list view renders that as "no Prüfstatus", not an error. See
-- 20260811120000_office_applicant_list_rpc.sql's own header comment for
-- everything about this function that is unchanged.
create or replace function public.office_list_applicants(
  p_search text default null,
  p_status public.applicant_status_enum default null,
  p_current_status public.current_status_enum default null,
  p_page integer default 1,
  p_page_size integer default 25,
  p_sort_by text default 'last_activity',
  p_sort_dir text default 'desc'
)
returns table (
  items jsonb,
  total_count bigint
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_search text;
  v_sort_dir text;
  v_offset integer;
begin
  if p_page is null or p_page < 1 then
    raise exception 'page must be >= 1' using errcode = 'P0004';
  end if;

  if p_page_size is null or p_page_size < 1 or p_page_size > 100 then
    raise exception 'page_size must be between 1 and 100' using errcode = 'P0004';
  end if;

  if p_sort_by is null or p_sort_by not in ('name', 'status', 'last_activity', 'created') then
    raise exception 'unsupported sort_by value' using errcode = 'P0004';
  end if;

  v_sort_dir := lower(coalesce(p_sort_dir, ''));
  if v_sort_dir not in ('asc', 'desc') then
    raise exception 'unsupported sort_dir value' using errcode = 'P0004';
  end if;

  v_search := nullif(btrim(p_search), '');
  v_offset := (p_page - 1) * p_page_size;

  return query
  with filtered as (
    select
      a.id as applicant_id,
      p.first_name,
      p.last_name,
      a.email,
      a.status,
      a.current_step,
      a.progress_percentage,
      p.current_status,
      a.last_activity_at,
      a.created_at,
      w.status as workflow_status
    from public.applicants a
    left join public.applicant_profiles p on p.applicant_id = a.id
    left join public.applicant_office_workflow w on w.applicant_id = a.id
    where
      (
        (p_status is not null and a.status = p_status)
        or (p_status is null and a.status <> 'archived')
      )
      and (
        v_search is null
        or p.first_name ilike '%' || v_search || '%'
        or p.last_name ilike '%' || v_search || '%'
        or a.email ilike '%' || v_search || '%'
      )
      and (p_current_status is null or p.current_status = p_current_status)
  ),
  counted as (
    select count(*) as row_count from filtered
  ),
  paged as (
    select *
    from filtered
    order by
      case when p_sort_by = 'name' and v_sort_dir = 'asc'
        then coalesce(last_name, '') || coalesce(first_name, '') end asc,
      case when p_sort_by = 'name' and v_sort_dir = 'desc'
        then coalesce(last_name, '') || coalesce(first_name, '') end desc,
      case when p_sort_by = 'status' and v_sort_dir = 'asc' then status end asc,
      case when p_sort_by = 'status' and v_sort_dir = 'desc' then status end desc,
      case when p_sort_by = 'last_activity' and v_sort_dir = 'asc' then last_activity_at end asc nulls last,
      case when p_sort_by = 'last_activity' and v_sort_dir = 'desc' then last_activity_at end desc nulls last,
      case when p_sort_by = 'created' and v_sort_dir = 'asc' then created_at end asc,
      case when p_sort_by = 'created' and v_sort_dir = 'desc' then created_at end desc,
      applicant_id asc
    limit p_page_size
    offset v_offset
  )
  select
    coalesce((select jsonb_agg(row_to_json(paged)) from paged), '[]'::jsonb) as items,
    (select row_count from counted) as total_count;
end;
$$;

revoke all on function public.office_list_applicants(
  text, public.applicant_status_enum, public.current_status_enum, integer, integer, text, text
) from public;
revoke all on function public.office_list_applicants(
  text, public.applicant_status_enum, public.current_status_enum, integer, integer, text, text
) from anon;
revoke all on function public.office_list_applicants(
  text, public.applicant_status_enum, public.current_status_enum, integer, integer, text, text
) from authenticated;
grant execute on function public.office_list_applicants(
  text, public.applicant_status_enum, public.current_status_enum, integer, integer, text, text
) to service_role;
