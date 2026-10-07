-- Zvoove discovery safety: continuity-gated automatic onboarding, Office
-- staging (awaiting_release / dismissed) and applicant-level "onboarding not
-- required" suppression.
--
-- Background. Fast discovery lists Applicant candidates and, until now,
-- imported and invited every id it had not seen before. After any period in
-- which discovery was not running (or a second discovery path ran), that
-- also covered candidates Office had already handled by hand in Zvoove.
-- Zvoove exposes no authoritative "Office already handled this" signal, so
-- PowerPeople may only auto-onboard a candidate it can prove it observed
-- while discovery was continuously healthy. Everything else is staged for an
-- explicit Office decision.
--
-- Purely additive. No existing row is rewritten: new columns are nullable
-- without defaults, the two status/provenance constraints are widened (and
-- re-validated against existing rows), the new tables start empty apart from
-- the single zvoove_discovery_state row. Existing imported candidates,
-- applicants, invitations, tokens, documents and export history are not
-- touched.
--
-- Sections:
--   1) zvoove_inbound_candidates: statuses, provenance, staging/decision columns
--   2) zvoove_discovery_state / zvoove_discovery_sweeps (continuity)
--   3) applicant_onboarding_suppressions
--   4) guards in existing functions (invitations, reminders, Office list)
--   5) discovery continuity RPCs
--   6) Office release / dismiss / suppress RPCs, export guards
--
-- Everything below is SECURITY DEFINER with an empty search_path and is
-- executable by service_role only, matching every other Zvoove/Office RPC.

-- ---------------------------------------------------------------------
-- 1) zvoove_inbound_candidates
-- ---------------------------------------------------------------------
alter table public.zvoove_inbound_candidates
  drop constraint zvoove_inbound_candidates_status_check;

alter table public.zvoove_inbound_candidates
  add constraint zvoove_inbound_candidates_status_check
  check (status in (
    'discovered', 'processing_failed', 'office_unmapped', 'personalnummer_unresolved',
    'candidate_data_incomplete', 'identity_conflict', 'import_failed', 'imported',
    'candidate_not_found', 'email_missing',
    'awaiting_release', 'dismissed'
  ));

-- 'candidate_list' is the fast list-based discovery. Historical rows keep
-- whatever they had (the column default made list-discovered rows look like
-- 'changelog'; that cannot be corrected retroactively without guessing).
alter table public.zvoove_inbound_candidates
  drop constraint zvoove_inbound_candidates_discovery_source_check;

alter table public.zvoove_inbound_candidates
  add constraint zvoove_inbound_candidates_discovery_source_check
  check (discovery_source in ('changelog', 'administrative', 'candidate_list'));

alter table public.zvoove_inbound_candidates
  drop constraint zvoove_inbound_candidates_discovery_provenance_check;

alter table public.zvoove_inbound_candidates
  add constraint zvoove_inbound_candidates_discovery_provenance_check
  check (
    (discovery_source in ('changelog', 'candidate_list') and discovery_actor is null and discovery_reason is null)
    or (discovery_source = 'administrative' and discovery_actor is not null and discovery_reason is not null)
  );

alter table public.zvoove_inbound_candidates
  add column discovery_continuity text
    check (discovery_continuity is null or discovery_continuity in ('healthy', 'gap', 'bootstrap')),
  add column staged_reason text
    check (staged_reason is null or staged_reason in ('bootstrap', 'continuity_gap', 'legacy_path')),
  add column staged_at timestamptz,
  add column zvoove_entry_date date,
  add column released_at timestamptz,
  add column released_by uuid references auth.users (id) on delete set null,
  add column dismissed_at timestamptz,
  add column dismissed_by uuid references auth.users (id) on delete set null;

alter table public.zvoove_inbound_candidates
  add constraint zvoove_inbound_candidates_awaiting_release_check
  check (status <> 'awaiting_release' or (staged_reason is not null and staged_at is not null)),
  add constraint zvoove_inbound_candidates_dismissed_check
  check (status <> 'dismissed' or dismissed_at is not null);

-- zvoove_inbound_candidates uses column-level grants for service_role (the
-- table is deliberately PII-free). The new columns hold no PII — Zvoove ids,
-- dates and Office user ids only — and the discovery sweep and Office views
-- read them through PostgREST, so they must be granted explicitly. anon and
-- authenticated get nothing, exactly as for the existing columns.
grant select (
  discovery_continuity, staged_reason, staged_at, zvoove_entry_date,
  released_at, released_by, dismissed_at, dismissed_by
) on public.zvoove_inbound_candidates to service_role;

comment on column public.zvoove_inbound_candidates.discovery_continuity is
  'Continuity state of the discovery sweep that first recorded this candidate: '
  'healthy (previous sweep succeeded within the allowed gap), gap, or bootstrap '
  '(no successful sweep recorded yet). NULL for rows recorded before this column existed.';
comment on column public.zvoove_inbound_candidates.staged_reason is
  'Why the candidate was held for Office review instead of flowing automatically.';
comment on column public.zvoove_inbound_candidates.zvoove_entry_date is
  'Zvoove list entryDate, informational only (shown to Office); never used for any decision.';

-- ---------------------------------------------------------------------
-- 2) Discovery continuity state
-- ---------------------------------------------------------------------
create table public.zvoove_discovery_state (
  id integer primary key check (id = 1),
  -- Start time of the newest sweep that completed successfully. The
  -- continuity watermark: a candidate first seen by a sweep that starts
  -- within max_continuity_gap of this value is "fresh".
  last_successful_sweep_started_at timestamptz,
  last_successful_sweep_finished_at timestamptz,
  -- Start of the current unbroken run of healthy sweeps.
  continuity_established_at timestamptz,
  last_sweep_started_at timestamptz,
  last_failure_at timestamptz,
  -- Safe, fixed vocabulary only (never a provider response or message).
  last_failure_code text check (last_failure_code is null or last_failure_code ~ '^[a-z0-9_]{1,64}$'),
  max_continuity_gap interval not null default interval '5 minutes'
    check (max_continuity_gap > interval '0 seconds'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create trigger set_zvoove_discovery_state_updated_at
  before update on public.zvoove_discovery_state
  for each row execute function public.set_updated_at();

insert into public.zvoove_discovery_state (id) values (1);

alter table public.zvoove_discovery_state enable row level security;
revoke all on table public.zvoove_discovery_state from public;
revoke all on table public.zvoove_discovery_state from anon;
revoke all on table public.zvoove_discovery_state from authenticated;
revoke all on table public.zvoove_discovery_state from service_role;
grant select on public.zvoove_discovery_state to service_role;

create table public.zvoove_discovery_sweeps (
  id uuid primary key default gen_random_uuid(),
  started_at timestamptz not null default now(),
  -- Decided once, under the state-row lock, when the sweep begins.
  continuity text not null check (continuity in ('healthy', 'gap', 'bootstrap')),
  outcome text not null default 'running' check (outcome in ('running', 'succeeded', 'failed')),
  finished_at timestamptz,
  failure_code text check (failure_code is null or failure_code ~ '^[a-z0-9_]{1,64}$'),
  listed_count integer check (listed_count is null or listed_count >= 0),
  discovered_count integer check (discovered_count is null or discovered_count >= 0),
  staged_count integer check (staged_count is null or staged_count >= 0)
);

create index idx_zvoove_discovery_sweeps_started_at on public.zvoove_discovery_sweeps (started_at desc);

alter table public.zvoove_discovery_sweeps enable row level security;
revoke all on table public.zvoove_discovery_sweeps from public;
revoke all on table public.zvoove_discovery_sweeps from anon;
revoke all on table public.zvoove_discovery_sweeps from authenticated;
revoke all on table public.zvoove_discovery_sweeps from service_role;
grant select on public.zvoove_discovery_sweeps to service_role;

-- ---------------------------------------------------------------------
-- 3) Applicant-level "onboarding not required"
-- ---------------------------------------------------------------------
-- One row per applicant. Presence suppresses every automatic onboarding
-- communication and any export; nothing about the applicant, their
-- documents, tokens or history is changed or deleted. The row is the audit
-- record (who, when). No reversal is implemented.
create table public.applicant_onboarding_suppressions (
  applicant_id uuid primary key references public.applicants (id) on delete cascade,
  reason text not null default 'office_not_required' check (reason in ('office_not_required')),
  suppressed_at timestamptz not null default now(),
  suppressed_by uuid references auth.users (id) on delete set null
);

alter table public.applicant_onboarding_suppressions enable row level security;
revoke all on table public.applicant_onboarding_suppressions from public;
revoke all on table public.applicant_onboarding_suppressions from anon;
revoke all on table public.applicant_onboarding_suppressions from authenticated;
revoke all on table public.applicant_onboarding_suppressions from service_role;
grant select on public.applicant_onboarding_suppressions to service_role;

-- =====================================================================
-- 4) Guards in existing functions (signatures, SECURITY DEFINER, empty
--    search_path and privileges unchanged; only the marked conditions added)
-- =====================================================================

CREATE OR REPLACE FUNCTION public.zvoove_invitation_reconcile()
 RETURNS TABLE(id uuid)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
  return query
  insert into public.applicant_invitations (zvoove_inbound_candidate_id, applicant_id, status)
  select zic.id, zic.applicant_id, 'pending'
  from public.zvoove_inbound_candidates zic
  join public.applicants a on a.id = zic.applicant_id
  where zic.status = 'imported'
    and zic.applicant_id is not null
    and a.status = 'in_progress'
    and not exists (
      select 1 from public.applicant_onboarding_suppressions sup where sup.applicant_id = zic.applicant_id
    )
  on conflict (zvoove_inbound_candidate_id) do nothing
  returning applicant_invitations.id;
end;
$function$;

revoke all on function public.zvoove_invitation_reconcile() from public;
revoke all on function public.zvoove_invitation_reconcile() from anon;
revoke all on function public.zvoove_invitation_reconcile() from authenticated;
grant execute on function public.zvoove_invitation_reconcile() to service_role;

CREATE OR REPLACE FUNCTION public.claim_zvoove_invitation(p_id uuid)
 RETURNS TABLE(id uuid, zvoove_inbound_candidate_id uuid, applicant_id uuid, status text, claim_token uuid, claimed_at timestamp with time zone, attempt_count integer, last_attempted_at timestamp with time zone, last_error_code text, sent_at timestamp with time zone, created_at timestamp with time zone, updated_at timestamp with time zone)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
  return query
  update public.applicant_invitations ai
  set status = 'claimed', claim_token = gen_random_uuid(), claimed_at = now()
  where ai.id = p_id
    and (
      ai.status = 'pending'
      or (ai.status = 'failed' and ai.last_attempted_at < now() - public.zvoove_invitation_failed_backoff_threshold())
      or (ai.status = 'claimed' and ai.claimed_at < now() - public.zvoove_invitation_claim_staleness_threshold())
    )
    and exists (
      select 1 from public.applicants a
      where a.id = ai.applicant_id
        and a.status = 'in_progress'
    )
    and not exists (
      select 1 from public.applicant_onboarding_suppressions sup where sup.applicant_id = ai.applicant_id
    )
  returning ai.id, ai.zvoove_inbound_candidate_id, ai.applicant_id, ai.status, ai.claim_token, ai.claimed_at,
    ai.attempt_count, ai.last_attempted_at, ai.last_error_code, ai.sent_at, ai.created_at, ai.updated_at;
end;
$function$;

revoke all on function public.claim_zvoove_invitation(uuid) from public;
revoke all on function public.claim_zvoove_invitation(uuid) from anon;
revoke all on function public.claim_zvoove_invitation(uuid) from authenticated;
grant execute on function public.claim_zvoove_invitation(uuid) to service_role;

CREATE OR REPLACE FUNCTION public.verify_zvoove_invitation_attempt_ownership(p_invitation_id uuid, p_claim_token uuid, p_attempt_id uuid)
 RETURNS TABLE(owned boolean, eligible boolean)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select
    exists (
      select 1
      from public.applicant_invitations ai
      join public.applicant_invitation_attempts att
        on att.invitation_id = ai.id
      where ai.id = p_invitation_id
        and ai.claim_token = p_claim_token
        and ai.status = 'claimed'
        and att.id = p_attempt_id
        and att.status = 'pending'
    ) as owned,
    coalesce(
      (
        select a.status = 'in_progress'
          and not exists (
            select 1 from public.applicant_onboarding_suppressions sup where sup.applicant_id = a.id
          )
        from public.applicant_invitations ai
        join public.applicants a on a.id = ai.applicant_id
        where ai.id = p_invitation_id
      ),
      false
    ) as eligible;
$function$;

revoke all on function public.verify_zvoove_invitation_attempt_ownership(uuid, uuid, uuid) from public;
revoke all on function public.verify_zvoove_invitation_attempt_ownership(uuid, uuid, uuid) from anon;
revoke all on function public.verify_zvoove_invitation_attempt_ownership(uuid, uuid, uuid) from authenticated;
grant execute on function public.verify_zvoove_invitation_attempt_ownership(uuid, uuid, uuid) to service_role;

CREATE OR REPLACE FUNCTION public.office_claim_invitation_reminder(p_inbound_candidate_id uuid, p_office_user_id uuid, p_office_branch branch_enum, p_token_hash text, p_fresh_expires_at timestamp with time zone)
 RETURNS TABLE(outcome text, reminder_id uuid, variant text, recipient_email text, first_name text, expires_at timestamp with time zone)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_inbound_status text;
  v_applicant_id uuid;
  v_email text;
  v_applicant_status public.applicant_status_enum;
  v_resume_token_id uuid;
  v_current_step integer;
  v_first_name text;
  v_invitation_status text;
  v_invitation_sent_at timestamptz;
  v_valid_expiry timestamptz;
  v_variant text;
  v_expiry timestamptz;
  v_token_id uuid;
  v_reminder_id uuid;
begin
  if p_office_branch is null or p_office_user_id is null or p_inbound_candidate_id is null then
    raise exception 'inbound candidate, office user and office branch are required' using errcode = 'P0004';
  end if;

  if p_token_hash is null or btrim(p_token_hash) = '' or p_fresh_expires_at is null or p_fresh_expires_at <= now() then
    raise exception 'invalid token hash or expiry' using errcode = 'P0004';
  end if;

  if not exists (
    select 1 from public.office_users u
    where u.id = p_office_user_id and u.branch = p_office_branch
  ) then
    raise exception 'inbound candidate not found' using errcode = 'P0002';
  end if;

  -- Branch comes from the applicant's own profile, never from the caller's
  -- claim about the applicant.
  select zic.status, zic.applicant_id, p.first_name
  into v_inbound_status, v_applicant_id, v_first_name
  from public.zvoove_inbound_candidates zic
  join public.applicant_profiles p on p.applicant_id = zic.applicant_id
  where zic.id = p_inbound_candidate_id
    and p.branch = p_office_branch
  for update of zic;

  if not found then
    raise exception 'inbound candidate not found' using errcode = 'P0002';
  end if;

  -- Serializes concurrent reminders for the same applicant.
  select lower(btrim(a.email)), a.status, a.resume_token_id, a.current_step
  into v_email, v_applicant_status, v_resume_token_id, v_current_step
  from public.applicants a
  where a.id = v_applicant_id
  for update;

  if v_applicant_status <> 'in_progress' then
    outcome := 'onboarding_completed';
    return next;
    return;
  end if;

  if exists (
    select 1 from public.applicant_onboarding_suppressions sup where sup.applicant_id = v_applicant_id
  ) then
    outcome := 'not_eligible';
    return next;
    return;
  end if;

  if v_inbound_status <> 'imported' then
    outcome := 'not_eligible';
    return next;
    return;
  end if;

  select ai.status, ai.sent_at into v_invitation_status, v_invitation_sent_at
  from public.applicant_invitations ai
  where ai.zvoove_inbound_candidate_id = p_inbound_candidate_id;

  if v_invitation_status is distinct from 'sent' then
    outcome := 'invitation_not_sent';
    return next;
    return;
  end if;

  -- "Sent" must mean the CURRENT address received the invitation. An
  -- applicant_email correction newer than the send (the same test
  -- office_request_zvoove_invitation_resend uses) means it did not: the
  -- old tokens were retired and Office must use "Neue Einladung senden".
  if exists (
    select 1 from public.zvoove_inbound_email_corrections c
    where c.applicant_id = v_applicant_id
      and c.correction_kind = 'applicant_email'
      and c.created_at > v_invitation_sent_at
  ) then
    outcome := 'email_corrected_resend_needed';
    return next;
    return;
  end if;

  if v_email is null or length(v_email) < 3 or length(v_email) > 254
    or v_email !~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$' then
    outcome := 'invalid_email';
    return next;
    return;
  end if;

  -- A claim whose process died never finalizes; it must not block forever.
  update public.applicant_document_reminders r
  set status = 'failed'
  where r.applicant_id = v_applicant_id
    and r.reminder_type = 'invitation_reminder'
    and r.status = 'claimed'
    and r.created_at < now() - interval '10 minutes';

  -- Technical duplicate protection only (double click, concurrent
  -- requests): a reminder still in flight blocks another. There is
  -- deliberately NO cooldown after a finished reminder — Office may send
  -- another whenever it chooses. The applicant row lock above serializes
  -- concurrent claims, so exactly one of them sees no in-flight row.
  if exists (
    select 1 from public.applicant_document_reminders r
    where r.applicant_id = v_applicant_id
      and r.reminder_type = 'invitation_reminder'
      and r.status = 'claimed'
  ) then
    outcome := 'duplicate';
    return next;
    return;
  end if;

  if v_resume_token_id is not null or v_current_step > 1 then
    v_variant := 'continue';
    v_expiry := p_fresh_expires_at;
  else
    select max(t.expires_at) into v_valid_expiry
    from public.applicant_recovery_tokens t
    where t.applicant_id = v_applicant_id
      and t.consumed_at is null
      and t.redirect_target is null
      and t.expires_at > now();

    if v_valid_expiry is not null then
      v_variant := 'start_existing';
      v_expiry := v_valid_expiry;
    else
      v_variant := 'start_fresh';
      v_expiry := p_fresh_expires_at;
    end if;
  end if;

  -- Additive: earlier tokens are left exactly as they are.
  insert into public.applicant_recovery_tokens (applicant_id, token_hash, expires_at, redirect_target)
  values (v_applicant_id, p_token_hash, v_expiry, null)
  returning id into v_token_id;

  insert into public.applicant_document_reminders (
    applicant_id, reminder_type, status, sent_by, recipient_email,
    missing_document_types, recovery_token_id
  )
  values (
    v_applicant_id, 'invitation_reminder', 'claimed', p_office_user_id, v_email,
    '{}', v_token_id
  )
  returning id into v_reminder_id;

  outcome := 'claimed';
  reminder_id := v_reminder_id;
  variant := v_variant;
  recipient_email := v_email;
  first_name := v_first_name;
  expires_at := v_expiry;
  return next;
end;
$function$;

revoke all on function public.office_claim_invitation_reminder(uuid, uuid, public.branch_enum, text, timestamp with time zone) from public;
revoke all on function public.office_claim_invitation_reminder(uuid, uuid, public.branch_enum, text, timestamp with time zone) from anon;
revoke all on function public.office_claim_invitation_reminder(uuid, uuid, public.branch_enum, text, timestamp with time zone) from authenticated;
grant execute on function public.office_claim_invitation_reminder(uuid, uuid, public.branch_enum, text, timestamp with time zone) to service_role;

CREATE OR REPLACE FUNCTION public.internal_list_automatic_reminder_candidates(p_category text)
 RETURNS TABLE(applicant_id uuid, email text, current_status current_status_enum, is_eu_citizen boolean)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_threshold interval;
begin
  if p_category = 'standard' then
    v_threshold := interval '48 hours';
  elsif p_category = 'infection_protection' then
    v_threshold := interval '7 days';
  else
    raise exception 'invalid reminder category'
      using errcode = 'P0004';
  end if;

  return query
  select
    a.id as applicant_id,
    a.email,
    p.current_status,
    p.is_eu_citizen
  from public.applicants a
  join public.applicant_profiles p on p.applicant_id = a.id
  where (
      a.status = 'in_progress'
      or (
        a.status = 'submitted'
        and a.submitted_at >= now() - interval '14 days'
      )
    )
    and a.first_activity_at is not null
    and not exists (
      select 1 from public.applicant_onboarding_suppressions sup where sup.applicant_id = a.id
    )
    and a.first_activity_at <= now() - v_threshold
    and not exists (
      select 1
      from public.applicant_document_reminders r
      where r.applicant_id = a.id
        and r.reminder_type = 'automatic_reminder'
        and r.reminder_category = p_category
        and r.status in ('claimed', 'sent')
    );
end;
$function$;

revoke all on function public.internal_list_automatic_reminder_candidates(text) from public;
revoke all on function public.internal_list_automatic_reminder_candidates(text) from anon;
revoke all on function public.internal_list_automatic_reminder_candidates(text) from authenticated;
grant execute on function public.internal_list_automatic_reminder_candidates(text) to service_role;

CREATE OR REPLACE FUNCTION public.claim_automatic_document_reminder(p_applicant_id uuid, p_category text, p_recipient_email text, p_missing_document_types text[])
 RETURNS TABLE(reminder_id uuid)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_trimmed_email text;
  v_new_id uuid;
begin
  if p_category not in ('standard', 'infection_protection') then
    raise exception 'invalid reminder category'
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

  -- Serialize against office_suppress_applicant_onboarding, which holds
  -- FOR UPDATE on this applicants row: KEY SHARE waits for an in-flight
  -- suppression to commit and does not block ordinary applicant updates.
  -- The check below is a separate statement, so it sees that commit.
  perform 1 from public.applicants where id = p_applicant_id for key share;

  if exists (
    select 1 from public.applicant_onboarding_suppressions sup where sup.applicant_id = p_applicant_id
  ) then
    return;
  end if;

  -- Reap scoped to this exact category — a stale 'standard' claim is
  -- never reaped (or prevented from reaping) by an 'infection_protection'
  -- claim attempt for the same applicant, and vice versa.
  update public.applicant_document_reminders
  set status = 'failed'
  where applicant_id = p_applicant_id
    and reminder_type = 'automatic_reminder'
    and reminder_category = p_category
    and status = 'claimed'
    and created_at < now() - public.automatic_reminder_claim_staleness_threshold();

  begin
    insert into public.applicant_document_reminders (
      applicant_id, sent_by, reminder_type, reminder_category, status, recipient_email, missing_document_types
    )
    values (
      p_applicant_id, null, 'automatic_reminder', p_category, 'claimed', v_trimmed_email, p_missing_document_types
    )
    returning id into v_new_id;
  exception
    when unique_violation then
      return;
  end;

  reminder_id := v_new_id;
  return next;
end;
$function$;

revoke all on function public.claim_automatic_document_reminder(uuid, text, text, text[]) from public;
revoke all on function public.claim_automatic_document_reminder(uuid, text, text, text[]) from anon;
revoke all on function public.claim_automatic_document_reminder(uuid, text, text, text[]) from authenticated;
grant execute on function public.claim_automatic_document_reminder(uuid, text, text, text[]) to service_role;

CREATE OR REPLACE FUNCTION public.zvoove_inbound_discover_candidate(p_ingestion_claim_token uuid, p_zvoove_resource_id text)
 RETURNS TABLE(id uuid, zvoove_resource_id text, zvoove_office_id integer, status text, claim_token uuid, claimed_at timestamp with time zone, attempt_count integer, last_attempted_at timestamp with time zone, last_error_code text, created_at timestamp with time zone, updated_at timestamp with time zone)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
  if p_zvoove_resource_id is null or length(btrim(p_zvoove_resource_id)) = 0 then
    raise exception 'zvoove_resource_id must not be blank' using errcode = 'P0004';
  end if;

  if not exists (
    select 1 from public.zvoove_inbound_checkpoint c
    where c.id = 1 and c.ingestion_claim_token = p_ingestion_claim_token
  ) then
    raise exception 'ingestion lease is no longer valid' using errcode = 'P0003';
  end if;

  insert into public.zvoove_inbound_candidates (zvoove_resource_id, status, staged_reason, staged_at)
  values (p_zvoove_resource_id, 'awaiting_release', 'legacy_path', now())
  -- Targeted by constraint name, not a bare column list — same
  -- ambiguity risk as zvoove_inbound_activate_polling above, since
  -- this function's own RETURNS TABLE also has a zvoove_resource_id
  -- OUT parameter.
  on conflict on constraint zvoove_inbound_candidates_resource_id_key do nothing;

  return query
  select c.id, c.zvoove_resource_id, c.zvoove_office_id, c.status, c.claim_token, c.claimed_at,
    c.attempt_count, c.last_attempted_at, c.last_error_code, c.created_at, c.updated_at
  from public.zvoove_inbound_candidates c
  where c.zvoove_resource_id = p_zvoove_resource_id;
end;
$function$;

revoke all on function public.zvoove_inbound_discover_candidate(uuid, text) from public;
revoke all on function public.zvoove_inbound_discover_candidate(uuid, text) from anon;
revoke all on function public.zvoove_inbound_discover_candidate(uuid, text) from authenticated;
grant execute on function public.zvoove_inbound_discover_candidate(uuid, text) to service_role;

CREATE OR REPLACE FUNCTION public.zvoove_inbound_discover_candidate_unleased(p_zvoove_resource_id text)
 RETURNS TABLE(id uuid, zvoove_resource_id text, zvoove_office_id integer, status text, claim_token uuid, claimed_at timestamp with time zone, attempt_count integer, last_attempted_at timestamp with time zone, last_error_code text, created_at timestamp with time zone, updated_at timestamp with time zone)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
  if p_zvoove_resource_id is null or length(btrim(p_zvoove_resource_id)) = 0 then
    raise exception 'zvoove_resource_id must not be blank' using errcode = 'P0004';
  end if;

  insert into public.zvoove_inbound_candidates (zvoove_resource_id, status, staged_reason, staged_at)
  values (p_zvoove_resource_id, 'awaiting_release', 'legacy_path', now())
  on conflict on constraint zvoove_inbound_candidates_resource_id_key do nothing;

  return query
  select c.id, c.zvoove_resource_id, c.zvoove_office_id, c.status, c.claim_token, c.claimed_at,
    c.attempt_count, c.last_attempted_at, c.last_error_code, c.created_at, c.updated_at
  from public.zvoove_inbound_candidates c
  where c.zvoove_resource_id = p_zvoove_resource_id;
end;
$function$;

revoke all on function public.zvoove_inbound_discover_candidate_unleased(text) from public;
revoke all on function public.zvoove_inbound_discover_candidate_unleased(text) from anon;
revoke all on function public.zvoove_inbound_discover_candidate_unleased(text) from authenticated;
grant execute on function public.zvoove_inbound_discover_candidate_unleased(text) to service_role;

CREATE OR REPLACE FUNCTION public.office_list_zvoove_invitations(p_search text DEFAULT NULL::text, p_category text DEFAULT NULL::text, p_page integer DEFAULT 1, p_page_size integer DEFAULT 25, p_office_branch branch_enum DEFAULT NULL::branch_enum)
 RETURNS TABLE(items jsonb, total_count bigint)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_search text;
  v_offset integer;
begin
  if p_office_branch is null then
    raise exception 'office branch is required' using errcode = 'P0004';
  end if;

  if p_page is null or p_page < 1 then
    raise exception 'page must be >= 1' using errcode = 'P0004';
  end if;

  if p_page_size is null or p_page_size < 1 or p_page_size > 100 then
    raise exception 'page_size must be between 1 and 100' using errcode = 'P0004';
  end if;

  if p_category is not null
    and p_category not in ('sent', 'invitation_failed', 'action_required', 'pending', 'awaiting_release', 'dismissed') then
    raise exception 'unsupported category value' using errcode = 'P0004';
  end if;

  v_search := nullif(btrim(p_search), '');
  if v_search is not null and length(v_search) > 200 then
    raise exception 'search is too long' using errcode = 'P0004';
  end if;

  v_offset := (p_page - 1) * p_page_size;

  return query
  with base as (
    select
      zic.id as inbound_candidate_id,
      zic.zvoove_resource_id,
      coalesce(zic.zvoove_office_id, zl.zvoove_office_id) as zvoove_office_id,
      zic.status as inbound_status,
      zic.last_error_code as inbound_error_code,
      zic.attempt_count as inbound_attempt_count,
      zic.last_attempted_at as inbound_last_attempted_at,
      zic.created_at as discovered_at,
      zic.staged_reason,
      zic.zvoove_entry_date,
      (sup.applicant_id is not null) as onboarding_not_required,
      a.id as applicant_id,
      p.first_name,
      p.last_name,
      a.email,
      a.status::text as applicant_status,
      a.current_step as applicant_current_step,
      -- Someone has opened the onboarding (a magic link was consumed and
      -- a session established) or progressed past the first step.
      (a.id is not null and (a.resume_token_id is not null or a.current_step > 1)) as onboarding_started,
      zl.personalnummer,
      ai.id as invitation_id,
      ai.status as invitation_status,
      ai.last_error_code as invitation_error_code,
      ai.attempt_count as invitation_attempt_count,
      ai.last_attempted_at as invitation_last_attempted_at,
      ai.sent_at as invitation_sent_at,
      corr.email as corrected_email,
      corr.created_at as corrected_at,
      corr.corrected_by,
      corr.correction_kind,
      -- The applicant email was corrected after the invitation had already
      -- been sent (to the previous address); a new invitation is only sent
      -- on an explicit Office request.
      (
        ai.status = 'sent'
        and exists (
          select 1 from public.zvoove_inbound_email_corrections ac
          where ac.applicant_id = a.id
            and ac.correction_kind = 'applicant_email'
            and ac.created_at > ai.sent_at
        )
      ) as email_corrected_after_sent,
      case
        when zic.status = 'awaiting_release' then 'awaiting_release'
        when zic.status = 'dismissed' or sup.applicant_id is not null then 'dismissed'
        when ai.status = 'sent' then 'sent'
        when ai.status in ('failed', 'blocked_data') then 'invitation_failed'
        when zic.status in (
          'email_missing', 'identity_conflict', 'candidate_data_incomplete',
          'candidate_not_found', 'personalnummer_unresolved', 'office_unmapped'
        ) then 'action_required'
        else 'pending'
      end as category
    from public.zvoove_inbound_candidates zic
    left join public.zvoove_office_branches zob on zob.zvoove_office_id = zic.zvoove_office_id
    left join public.applicants a on a.id = zic.applicant_id
    left join public.applicant_profiles p on p.applicant_id = a.id
    left join public.zvoove_links zl on zl.applicant_id = a.id
    left join public.applicant_onboarding_suppressions sup on sup.applicant_id = a.id
    left join public.applicant_invitations ai on ai.zvoove_inbound_candidate_id = zic.id
    left join lateral (
      select c.email, c.created_at, c.corrected_by, c.correction_kind
      from public.zvoove_inbound_email_corrections c
      where c.zvoove_inbound_candidate_id = zic.id
      order by c.created_at desc, c.id desc
      limit 1
    ) corr on true
    where case
        when a.id is not null then p.branch = p_office_branch
        else zob.branch = p_office_branch
      end
  ),
  filtered as (
    select b.*
    from base b
    where (p_category is null or b.category = p_category)
      and (
        v_search is null
        or b.zvoove_resource_id ilike '%' || v_search || '%'
        or b.personalnummer ilike '%' || v_search || '%'
        or b.email ilike '%' || v_search || '%'
        or b.corrected_email ilike '%' || v_search || '%'
        or b.first_name ilike '%' || v_search || '%'
        or b.last_name ilike '%' || v_search || '%'
        or (coalesce(b.first_name, '') || ' ' || coalesce(b.last_name, '')) ilike '%' || v_search || '%'
        or (coalesce(b.last_name, '') || ' ' || coalesce(b.first_name, '')) ilike '%' || v_search || '%'
      )
  ),
  counted as (
    select count(*) as row_count from filtered
  ),
  paged as (
    select f.*
    from filtered f
    order by f.discovered_at desc, f.inbound_candidate_id desc
    limit p_page_size
    offset v_offset
  ),
  enriched as (
    select
      pg.discovered_at,
      pg.inbound_candidate_id,
      jsonb_build_object(
        'inbound_candidate_id', pg.inbound_candidate_id,
        'zvoove_resource_id', pg.zvoove_resource_id,
        'zvoove_office_id', pg.zvoove_office_id,
        'inbound_status', pg.inbound_status,
        'inbound_error_code', pg.inbound_error_code,
        'inbound_attempt_count', pg.inbound_attempt_count,
        'inbound_last_attempted_at', pg.inbound_last_attempted_at,
        'discovered_at', pg.discovered_at,
        'applicant_id', pg.applicant_id,
        'first_name', pg.first_name,
        'last_name', pg.last_name,
        'email', pg.email,
        'applicant_status', pg.applicant_status,
        'applicant_current_step', pg.applicant_current_step,
        'personalnummer', pg.personalnummer,
        'invitation_status', pg.invitation_status,
        'invitation_error_code', pg.invitation_error_code,
        'invitation_attempt_count', pg.invitation_attempt_count,
        'invitation_last_attempted_at', pg.invitation_last_attempted_at,
        'invitation_sent_at', pg.invitation_sent_at,
        'latest_attempt_status', att.status,
        'latest_attempt_error_code', att.error_code,
        'latest_attempt_at', att.created_at,
        'corrected_email', pg.corrected_email,
        'corrected_at', pg.corrected_at,
        'corrected_by_name', u.full_name,
        'correction_kind', pg.correction_kind,
        'onboarding_started', coalesce(pg.onboarding_started, false),
        'email_corrected_after_sent', coalesce(pg.email_corrected_after_sent, false),
        'category', pg.category,
        'staged_reason', pg.staged_reason,
        'zvoove_entry_date', pg.zvoove_entry_date,
        'onboarding_not_required', coalesce(pg.onboarding_not_required, false)
      ) as item
    from paged pg
    left join public.office_users u on u.id = pg.corrected_by
    left join lateral (
      select x.status, x.error_code, x.created_at
      from public.applicant_invitation_attempts x
      where x.invitation_id = pg.invitation_id
      order by x.created_at desc, x.id desc
      limit 1
    ) att on true
  )
  select
    coalesce(
      (select jsonb_agg(en.item order by en.discovered_at desc, en.inbound_candidate_id desc) from enriched en),
      '[]'::jsonb
    ) as items,
    (select c.row_count from counted c) as total_count;
end;
$function$;

revoke all on function public.office_list_zvoove_invitations(text, text, integer, integer, public.branch_enum) from public;
revoke all on function public.office_list_zvoove_invitations(text, text, integer, integer, public.branch_enum) from anon;
revoke all on function public.office_list_zvoove_invitations(text, text, integer, integer, public.branch_enum) from authenticated;
grant execute on function public.office_list_zvoove_invitations(text, text, integer, integer, public.branch_enum) to service_role;

-- =====================================================================
-- 5) Discovery continuity RPCs
-- =====================================================================
--
-- Definitions (the DB is authoritative; no process memory is involved):
--
--   successful sweep   a sweep for which the app called complete_sweep with
--                      p_succeeded = true. The app only does so when the
--                      candidate-list call, both prerequisite lookups and the
--                      recording of EVERY eligible candidate succeeded. A
--                      failed or partial sweep never advances the watermark.
--   continuity gap     the newest successful sweep STARTED more than
--                      max_continuity_gap (default 5 minutes) before this
--                      sweep started. Measured start-to-start, which also
--                      covers the duration of both list calls.
--   bootstrap          no successful sweep has ever been recorded.
--   fresh candidate    a candidate first recorded by a 'healthy' sweep: the
--                      previous sweep, which did not see it, succeeded
--                      moments ago, so it became visible in that short window.
--   uncertain          first recorded by a 'gap' or 'bootstrap' sweep, or a
--                      not-yet-imported row that was waiting across a gap.
--                      Uncertain candidates are staged as awaiting_release.
--
-- The continuity decision is made once, under a row lock on the singleton
-- state row, when the sweep begins, and is stored on the sweep row. Every
-- candidate the sweep records uses that stored decision.

create function public.zvoove_discovery_begin_sweep()
returns table (
  sweep_id uuid,
  sweep_started_at timestamptz,
  sweep_continuity text,
  previous_successful_sweep_started_at timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_state public.zvoove_discovery_state;
  v_continuity text;
  v_id uuid;
begin
  -- Serializes concurrent sweep starts, so each decides against the same,
  -- committed watermark.
  select * into v_state from public.zvoove_discovery_state where id = 1 for update;
  if not found then
    raise exception 'zvoove discovery state is missing' using errcode = 'P0002';
  end if;

  if v_state.last_successful_sweep_started_at is null then
    v_continuity := 'bootstrap';
  elsif now() - v_state.last_successful_sweep_started_at > v_state.max_continuity_gap then
    v_continuity := 'gap';
  else
    v_continuity := 'healthy';
  end if;

  update public.zvoove_discovery_state set last_sweep_started_at = now() where id = 1;

  insert into public.zvoove_discovery_sweeps (started_at, continuity)
  values (now(), v_continuity)
  returning zvoove_discovery_sweeps.id into v_id;

  delete from public.zvoove_discovery_sweeps where started_at < now() - interval '3 days';

  -- Not-yet-imported rows that waited across a gap can no longer be proven
  -- fresh (Office may have handled them meanwhile): hold them for review.
  -- A row that waited across a gap is one nothing has touched for at least
  -- the allowed gap (while sweeps are healthy every retryable row is
  -- re-attempted, and so updated, on every tick), which also keeps rows that
  -- were created or touched moments ago out of scope. Rows Office already
  -- released, administrative discoveries (an explicit human act) and rows
  -- with a live claim are left alone.
  if v_continuity <> 'healthy' then
    update public.zvoove_inbound_candidates c
    set
      status = 'awaiting_release',
      staged_reason = case when v_continuity = 'bootstrap' then 'bootstrap' else 'continuity_gap' end,
      staged_at = now(),
      claim_token = null,
      claimed_at = null
    where c.status in ('discovered', 'processing_failed', 'import_failed', 'email_missing')
      and c.released_at is null
      and c.discovery_source <> 'administrative'
      and c.updated_at < now() - v_state.max_continuity_gap
      and (
        c.claim_token is null
        or c.claimed_at < now() - public.zvoove_inbound_candidate_claim_staleness_threshold()
      );
  end if;

  return query
  select v_id, now(), v_continuity, v_state.last_successful_sweep_started_at;
end;
$$;

create function public.zvoove_discovery_record_candidate(
  p_sweep_id uuid,
  p_zvoove_resource_id text,
  p_zvoove_office_id integer default null,
  p_entry_date date default null
)
returns table (
  inbound_candidate_id uuid,
  inbound_status text,
  record_outcome text
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_continuity text;
  v_id uuid;
  v_status text;
begin
  if p_zvoove_resource_id is null or length(btrim(p_zvoove_resource_id)) = 0 then
    raise exception 'zvoove_resource_id must not be blank' using errcode = 'P0004';
  end if;

  select s.continuity into v_continuity
  from public.zvoove_discovery_sweeps s
  where s.id = p_sweep_id and s.outcome = 'running';

  if not found then
    raise exception 'discovery sweep is not running' using errcode = 'P0002';
  end if;

  -- The unique resource-id constraint is the only concurrency control
  -- needed: whichever sweep inserts first decides, the other sees 'existing'.
  insert into public.zvoove_inbound_candidates (
    zvoove_resource_id, status, zvoove_office_id, discovery_source, discovery_continuity,
    staged_reason, staged_at, zvoove_entry_date
  )
  values (
    p_zvoove_resource_id,
    case when v_continuity = 'healthy' then 'discovered' else 'awaiting_release' end,
    p_zvoove_office_id,
    'candidate_list',
    v_continuity,
    case v_continuity when 'healthy' then null when 'bootstrap' then 'bootstrap' else 'continuity_gap' end,
    case when v_continuity = 'healthy' then null else now() end,
    p_entry_date
  )
  on conflict on constraint zvoove_inbound_candidates_resource_id_key do nothing
  returning zvoove_inbound_candidates.id, zvoove_inbound_candidates.status into v_id, v_status;

  if found then
    inbound_candidate_id := v_id;
    inbound_status := v_status;
    record_outcome := case when v_status = 'awaiting_release' then 'staged' else 'discovered' end;
    return next;
    return;
  end if;

  select c.id, c.status into v_id, v_status
  from public.zvoove_inbound_candidates c
  where c.zvoove_resource_id = p_zvoove_resource_id;

  inbound_candidate_id := v_id;
  inbound_status := v_status;
  record_outcome := 'existing';
  return next;
end;
$$;

create function public.zvoove_discovery_complete_sweep(
  p_sweep_id uuid,
  p_succeeded boolean,
  p_failure_code text default null,
  p_listed_count integer default null,
  p_discovered_count integer default null,
  p_staged_count integer default null
)
returns table (recorded boolean)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_sweep public.zvoove_discovery_sweeps;
begin
  if p_succeeded is null then
    raise exception 'p_succeeded is required' using errcode = 'P0004';
  end if;
  if p_succeeded and p_failure_code is not null then
    raise exception 'a successful sweep has no failure code' using errcode = 'P0004';
  end if;
  if not p_succeeded and (p_failure_code is null or p_failure_code !~ '^[a-z0-9_]{1,64}$') then
    raise exception 'a failed sweep needs a safe failure code' using errcode = 'P0004';
  end if;

  select * into v_sweep from public.zvoove_discovery_sweeps where id = p_sweep_id for update;
  if not found then
    raise exception 'discovery sweep not found' using errcode = 'P0002';
  end if;

  -- Idempotent: a sweep is completed exactly once.
  if v_sweep.outcome <> 'running' then
    recorded := false;
    return next;
    return;
  end if;

  update public.zvoove_discovery_sweeps
  set
    outcome = case when p_succeeded then 'succeeded' else 'failed' end,
    finished_at = now(),
    failure_code = p_failure_code,
    listed_count = p_listed_count,
    discovered_count = p_discovered_count,
    staged_count = p_staged_count
  where id = p_sweep_id;

  perform 1 from public.zvoove_discovery_state where id = 1 for update;

  if p_succeeded then
    -- greatest(): overlapping sweeps can complete out of order; the
    -- watermark never moves backwards.
    update public.zvoove_discovery_state
    set
      last_successful_sweep_started_at =
        greatest(coalesce(last_successful_sweep_started_at, v_sweep.started_at), v_sweep.started_at),
      last_successful_sweep_finished_at = now(),
      continuity_established_at =
        case
          when v_sweep.continuity <> 'healthy' or continuity_established_at is null then v_sweep.started_at
          else continuity_established_at
        end
    where id = 1;
  else
    update public.zvoove_discovery_state
    set last_failure_at = now(), last_failure_code = p_failure_code
    where id = 1;
  end if;

  recorded := true;
  return next;
end;
$$;

revoke all on function public.zvoove_discovery_begin_sweep() from public;
revoke all on function public.zvoove_discovery_begin_sweep() from anon;
revoke all on function public.zvoove_discovery_begin_sweep() from authenticated;
grant execute on function public.zvoove_discovery_begin_sweep() to service_role;

revoke all on function public.zvoove_discovery_record_candidate(uuid, text, integer, date) from public;
revoke all on function public.zvoove_discovery_record_candidate(uuid, text, integer, date) from anon;
revoke all on function public.zvoove_discovery_record_candidate(uuid, text, integer, date) from authenticated;
grant execute on function public.zvoove_discovery_record_candidate(uuid, text, integer, date) to service_role;

revoke all on function public.zvoove_discovery_complete_sweep(uuid, boolean, text, integer, integer, integer) from public;
revoke all on function public.zvoove_discovery_complete_sweep(uuid, boolean, text, integer, integer, integer) from anon;
revoke all on function public.zvoove_discovery_complete_sweep(uuid, boolean, text, integer, integer, integer) from authenticated;
grant execute on function public.zvoove_discovery_complete_sweep(uuid, boolean, text, integer, integer, integer) to service_role;

-- =====================================================================
-- 6) Office decisions and export guards
-- =====================================================================
-- p_office_user_id / p_office_branch are trusted from server-side code that
-- resolved them via verifyOfficeSession(), exactly like every other Office
-- RPC; the RPCs re-check that the user belongs to the branch and that the
-- candidate / applicant belongs to it too.

create function public.office_release_zvoove_inbound_candidate(
  p_inbound_candidate_id uuid,
  p_office_user_id uuid,
  p_office_branch public.branch_enum
)
returns table (outcome text)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_status text;
  v_released_at timestamptz;
begin
  if p_inbound_candidate_id is null or p_office_user_id is null or p_office_branch is null then
    raise exception 'inbound candidate, office user and office branch are required' using errcode = 'P0004';
  end if;

  if not exists (
    select 1 from public.office_users u where u.id = p_office_user_id and u.branch = p_office_branch
  ) then
    raise exception 'inbound candidate not found' using errcode = 'P0002';
  end if;

  select zic.status, zic.released_at into v_status, v_released_at
  from public.zvoove_inbound_candidates zic
  join public.zvoove_office_branches zob on zob.zvoove_office_id = zic.zvoove_office_id
  where zic.id = p_inbound_candidate_id and zob.branch = p_office_branch
  for update of zic;

  if not found then
    raise exception 'inbound candidate not found' using errcode = 'P0002';
  end if;

  if v_status = 'awaiting_release' then
    -- Back into the ordinary pipeline: the normal claim, validation,
    -- identity-conflict protection and import still all apply.
    update public.zvoove_inbound_candidates
    set status = 'discovered', released_at = now(), released_by = p_office_user_id,
        claim_token = null, claimed_at = null
    where id = p_inbound_candidate_id;
    outcome := 'released';
  elsif v_status = 'dismissed' then
    outcome := 'dismissed';
  elsif v_released_at is not null then
    outcome := 'already_released';
  else
    outcome := 'not_releasable';
  end if;

  return next;
end;
$$;

create function public.office_dismiss_zvoove_inbound_candidate(
  p_inbound_candidate_id uuid,
  p_office_user_id uuid,
  p_office_branch public.branch_enum
)
returns table (outcome text)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_status text;
begin
  if p_inbound_candidate_id is null or p_office_user_id is null or p_office_branch is null then
    raise exception 'inbound candidate, office user and office branch are required' using errcode = 'P0004';
  end if;

  if not exists (
    select 1 from public.office_users u where u.id = p_office_user_id and u.branch = p_office_branch
  ) then
    raise exception 'inbound candidate not found' using errcode = 'P0002';
  end if;

  select zic.status into v_status
  from public.zvoove_inbound_candidates zic
  join public.zvoove_office_branches zob on zob.zvoove_office_id = zic.zvoove_office_id
  where zic.id = p_inbound_candidate_id and zob.branch = p_office_branch
  for update of zic;

  if not found then
    raise exception 'inbound candidate not found' using errcode = 'P0002';
  end if;

  if v_status = 'awaiting_release' then
    -- Terminal. The row is kept (never deleted) so discovery keeps
    -- recognizing the id and never re-imports it.
    update public.zvoove_inbound_candidates
    set status = 'dismissed', dismissed_at = now(), dismissed_by = p_office_user_id,
        claim_token = null, claimed_at = null
    where id = p_inbound_candidate_id;
    outcome := 'dismissed';
  elsif v_status = 'dismissed' then
    outcome := 'already_dismissed';
  else
    outcome := 'not_dismissible';
  end if;

  return next;
end;
$$;

-- Marks an already imported applicant's onboarding as "not required".
-- Allowed only while the applicant is still in_progress and has never been
-- exported (no export history and no Zvoove export attempt other than a
-- plain 'failed' one, which wrote nothing); submitted/exported applicants
-- need special handling and are refused. Locks the applicants row FOR UPDATE, which serializes against
-- reminder claims (claim_automatic_document_reminder takes KEY SHARE on the
-- same row, office_claim_invitation_reminder takes FOR UPDATE) without ever
-- touching applicant_profiles, so the T6/T7 profile -> applicants lock order
-- of the status/profile writers is unaffected.
--
-- A reminder already CLAIMED before this commits is not recalled: it may
-- still complete (at most one more email); reminder_in_flight reports that.
-- No later automatic reminder or invitation is claimed. Sends nothing.
create function public.office_suppress_applicant_onboarding(
  p_applicant_id uuid,
  p_office_user_id uuid,
  p_office_branch public.branch_enum
)
returns table (outcome text, reminder_in_flight boolean)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_status public.applicant_status_enum;
  v_inserted_rows integer;
begin
  if p_applicant_id is null or p_office_user_id is null or p_office_branch is null then
    raise exception 'applicant, office user and office branch are required' using errcode = 'P0004';
  end if;

  if not exists (
    select 1 from public.office_users u where u.id = p_office_user_id and u.branch = p_office_branch
  ) then
    raise exception 'applicant not found' using errcode = 'P0002';
  end if;

  select a.status into v_status
  from public.applicants a
  join public.applicant_profiles p on p.applicant_id = a.id
  where a.id = p_applicant_id and p.branch = p_office_branch
  for update of a;

  if not found then
    raise exception 'applicant not found' using errcode = 'P0002';
  end if;

  reminder_in_flight := exists (
    select 1 from public.applicant_document_reminders r
    where r.applicant_id = p_applicant_id and r.status = 'claimed'
  );

  if exists (select 1 from public.applicant_onboarding_suppressions s where s.applicant_id = p_applicant_id) then
    outcome := 'already_suppressed';
    return next;
    return;
  end if;

  if v_status <> 'in_progress'
    or exists (select 1 from public.applicant_export_history h where h.applicant_id = p_applicant_id)
    or exists (
      select 1 from public.applicant_zvoove_export_attempts x
      where x.applicant_id = p_applicant_id
        and x.status <> 'failed'
    )
  then
    outcome := 'not_suppressible';
    return next;
    return;
  end if;

  insert into public.applicant_onboarding_suppressions (applicant_id, suppressed_by)
  values (p_applicant_id, p_office_user_id)
  on conflict (applicant_id) do nothing;
  get diagnostics v_inserted_rows = row_count;

  outcome := case when v_inserted_rows > 0 then 'suppressed' else 'already_suppressed' end;
  return next;
end;
$$;

-- Authoritative export guard: neither a Zvoove export attempt nor an Office
-- export record can be created for an applicant whose onboarding was marked
-- not required, whatever the UI offers. P0003 is the "not exportable"
-- errcode both export paths already map to their "not export-ready" message.
create function public.guard_applicant_onboarding_not_suppressed()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if exists (
    select 1 from public.applicant_onboarding_suppressions s where s.applicant_id = new.applicant_id
  ) then
    raise exception 'applicant onboarding is marked not required' using errcode = 'P0003';
  end if;
  return new;
end;
$$;

create trigger guard_zvoove_export_attempt_not_suppressed
  before insert on public.applicant_zvoove_export_attempts
  for each row execute function public.guard_applicant_onboarding_not_suppressed();

create trigger guard_export_history_not_suppressed
  before insert on public.applicant_export_history
  for each row execute function public.guard_applicant_onboarding_not_suppressed();

revoke all on function public.office_release_zvoove_inbound_candidate(uuid, uuid, public.branch_enum) from public;
revoke all on function public.office_release_zvoove_inbound_candidate(uuid, uuid, public.branch_enum) from anon;
revoke all on function public.office_release_zvoove_inbound_candidate(uuid, uuid, public.branch_enum) from authenticated;
grant execute on function public.office_release_zvoove_inbound_candidate(uuid, uuid, public.branch_enum) to service_role;

revoke all on function public.office_dismiss_zvoove_inbound_candidate(uuid, uuid, public.branch_enum) from public;
revoke all on function public.office_dismiss_zvoove_inbound_candidate(uuid, uuid, public.branch_enum) from anon;
revoke all on function public.office_dismiss_zvoove_inbound_candidate(uuid, uuid, public.branch_enum) from authenticated;
grant execute on function public.office_dismiss_zvoove_inbound_candidate(uuid, uuid, public.branch_enum) to service_role;

revoke all on function public.office_suppress_applicant_onboarding(uuid, uuid, public.branch_enum) from public;
revoke all on function public.office_suppress_applicant_onboarding(uuid, uuid, public.branch_enum) from anon;
revoke all on function public.office_suppress_applicant_onboarding(uuid, uuid, public.branch_enum) from authenticated;
grant execute on function public.office_suppress_applicant_onboarding(uuid, uuid, public.branch_enum) to service_role;

revoke all on function public.guard_applicant_onboarding_not_suppressed() from public;
revoke all on function public.guard_applicant_onboarding_not_suppressed() from anon;
revoke all on function public.guard_applicant_onboarding_not_suppressed() from authenticated;
