-- Office Einladungen — correct a wrong email of an imported applicant
-- (follow-up to 20261011090000_office_einladungen.sql).
--
-- Until now Office could only add an email while an inbound candidate was
-- email_missing (an import-time override). Once a candidate is imported,
-- the applicant's canonical email is applicants.email, and it is used for
-- everything: invitation sends read it at send time
-- (zvoove_invitation_recipient), and "Vorgang fortsetzen" recovery finds
-- the applicant by it and mails the magic link to it
-- (create_applicant_recovery_token). Changing it changes who can obtain
-- access, so this migration only allows it in narrowly defined states:
--
--   allowed:  imported, applicant 'in_progress', onboarding never opened
--             (resume_token_id is null and current_step = 1), invitation
--             not currently being sent ('claimed').
--   refused:  not imported (the Zvoove email is authoritative until
--             import; email_missing keeps its own path), identity_conflict
--             (never resolved here), onboarding already opened/progressed
--             or submitted/completed/archived (someone already holds a
--             session via the current address; that needs support).
--
-- A correction:
--   - updates applicants.email (normalized; the unique
--     applicants_email_normalized_key stays the final duplicate guard,
--     a collision is reported as email_in_use, never merged);
--   - invalidates every unconsumed recovery token of the applicant
--     (same consumed_at = now() convention create_applicant_recovery_token
--     uses), so a link already delivered to the wrong address stops
--     working;
--   - moves a 'blocked_data' invitation (invalid stored email) back to
--     'pending';
--   - never sends anything. An already 'sent' invitation stays 'sent';
--     a new invitation to the corrected address is only prepared by the
--     explicit office_request_zvoove_invitation_resend below.
--   - is audited in zvoove_inbound_email_corrections (correction_kind
--     'applicant_email', previous_email, applicant_id, corrected_by,
--     created_at). previous_email/email are readable by no role except
--     through these SECURITY DEFINER functions.

-- ---------------------------------------------------------------------
-- 1) Audit table: applicant-level corrections
-- ---------------------------------------------------------------------
alter table public.zvoove_inbound_email_corrections
  add column correction_kind text not null default 'inbound_missing_email'
    check (correction_kind in ('inbound_missing_email', 'applicant_email'));

alter table public.zvoove_inbound_email_corrections
  add column applicant_id uuid
    references public.applicants (id) on delete cascade;

alter table public.zvoove_inbound_email_corrections
  add column previous_email text
    check (previous_email is null or previous_email = lower(btrim(previous_email)));

alter table public.zvoove_inbound_email_corrections
  add constraint zvoove_inbound_email_corrections_kind_shape check (
    (correction_kind = 'inbound_missing_email' and applicant_id is null and previous_email is null)
    or (correction_kind = 'applicant_email' and applicant_id is not null)
  );

create index idx_zvoove_inbound_email_corrections_applicant
  on public.zvoove_inbound_email_corrections (applicant_id, created_at desc)
  where applicant_id is not null;

-- Same posture as the original table grant: non-PII columns only.
-- email and previous_email stay unreadable for service_role.
grant select (correction_kind, applicant_id)
  on public.zvoove_inbound_email_corrections
  to service_role;

-- ---------------------------------------------------------------------
-- 2) Invitation: who explicitly requested a resend, and when
-- ---------------------------------------------------------------------
alter table public.applicant_invitations
  add column resend_requested_at timestamptz;

alter table public.applicant_invitations
  add column resend_requested_by uuid
    references auth.users (id) on delete set null;

grant select (resend_requested_at, resend_requested_by)
  on public.applicant_invitations
  to service_role;

-- ---------------------------------------------------------------------
-- 3) The import-time override path only ever considers its own kind
--    (unchanged otherwise). An applicant-level correction must never be
--    read as an import override or block another candidate's override.
-- ---------------------------------------------------------------------
create or replace function public.office_correct_zvoove_inbound_email(
  p_inbound_candidate_id uuid,
  p_email text,
  p_office_user_id uuid default null,
  p_office_branch public.branch_enum default null
)
returns table (
  outcome text
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_email text;
  v_status text;
  v_current_email text;
begin
  if p_office_branch is null or p_office_user_id is null or p_inbound_candidate_id is null then
    raise exception 'inbound candidate, office user and office branch are required' using errcode = 'P0004';
  end if;

  v_email := lower(btrim(coalesce(p_email, '')));
  if length(v_email) < 3 or length(v_email) > 254
    or v_email !~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$' then
    raise exception 'invalid email' using errcode = 'P0004';
  end if;

  if not exists (
    select 1 from public.office_users u
    where u.id = p_office_user_id and u.branch = p_office_branch
  ) then
    raise exception 'inbound candidate not found' using errcode = 'P0002';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('zvoove_inbound_email_correction:' || v_email, 0)
  );

  select zic.status into v_status
  from public.zvoove_inbound_candidates zic
  join public.zvoove_office_branches zob on zob.zvoove_office_id = zic.zvoove_office_id
  where zic.id = p_inbound_candidate_id
    and zob.branch = p_office_branch
  for update of zic;

  if not found then
    raise exception 'inbound candidate not found' using errcode = 'P0002';
  end if;

  if v_status <> 'email_missing' then
    outcome := 'not_correctable';
    return next;
    return;
  end if;

  if exists (
    select 1 from public.applicants a
    where lower(btrim(a.email)) = v_email
  ) then
    outcome := 'email_in_use';
    return next;
    return;
  end if;

  -- Another candidate's *effective* (newest) correction still waiting
  -- for import. A superseded correction no longer claims its address.
  if exists (
    select 1
    from public.zvoove_inbound_email_corrections c
    join public.zvoove_inbound_candidates other on other.id = c.zvoove_inbound_candidate_id
    where c.email = v_email
      and c.correction_kind = 'inbound_missing_email'
      and c.zvoove_inbound_candidate_id <> p_inbound_candidate_id
      and other.status <> 'imported'
      and not exists (
        select 1 from public.zvoove_inbound_email_corrections newer
        where newer.zvoove_inbound_candidate_id = c.zvoove_inbound_candidate_id
          and newer.correction_kind = 'inbound_missing_email'
          and (newer.created_at, newer.id) > (c.created_at, c.id)
      )
  ) then
    outcome := 'email_in_use';
    return next;
    return;
  end if;

  select c.email into v_current_email
  from public.zvoove_inbound_email_corrections c
  where c.zvoove_inbound_candidate_id = p_inbound_candidate_id
    and c.correction_kind = 'inbound_missing_email'
  order by c.created_at desc, c.id desc
  limit 1;

  if v_current_email is distinct from v_email then
    insert into public.zvoove_inbound_email_corrections (zvoove_inbound_candidate_id, email, corrected_by)
    values (p_inbound_candidate_id, v_email, p_office_user_id);
  end if;

  outcome := 'recorded';
  return next;
end;
$$;

create or replace function public.zvoove_inbound_claimed_email_correction(
  p_id uuid,
  p_claim_token uuid
)
returns table (
  email text
)
language plpgsql
security definer
set search_path = ''
stable
as $$
begin
  if not exists (
    select 1 from public.zvoove_inbound_candidates zic
    where zic.id = p_id
      and zic.claim_token = p_claim_token
  ) then
    raise exception 'claim not found or already finalized' using errcode = 'P0002';
  end if;

  return query
  select c.email
  from public.zvoove_inbound_email_corrections c
  where c.zvoove_inbound_candidate_id = p_id
    and c.correction_kind = 'inbound_missing_email'
  order by c.created_at desc, c.id desc
  limit 1;
end;
$$;

-- ---------------------------------------------------------------------
-- 4) office_list_zvoove_invitations: unchanged signature and scoping,
--    plus onboarding_started, email_corrected_after_sent and
--    correction_kind per row.
-- ---------------------------------------------------------------------
create or replace function public.office_list_zvoove_invitations(
  p_search text default null,
  p_category text default null,
  p_page integer default 1,
  p_page_size integer default 25,
  p_office_branch public.branch_enum default null
)
returns table (
  items jsonb,
  total_count bigint
)
language plpgsql
security definer
set search_path = ''
stable
as $$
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
    and p_category not in ('sent', 'invitation_failed', 'action_required', 'pending') then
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
        'category', pg.category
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
$$;

-- create or replace keeps existing grants; restated for clarity.
revoke all on function public.office_list_zvoove_invitations(text, text, integer, integer, public.branch_enum) from public;
revoke all on function public.office_list_zvoove_invitations(text, text, integer, integer, public.branch_enum) from anon;
revoke all on function public.office_list_zvoove_invitations(text, text, integer, integer, public.branch_enum) from authenticated;
grant execute on function public.office_list_zvoove_invitations(text, text, integer, integer, public.branch_enum) to service_role;

revoke all on function public.office_correct_zvoove_inbound_email(uuid, text, uuid, public.branch_enum) from public;
revoke all on function public.office_correct_zvoove_inbound_email(uuid, text, uuid, public.branch_enum) from anon;
revoke all on function public.office_correct_zvoove_inbound_email(uuid, text, uuid, public.branch_enum) from authenticated;
grant execute on function public.office_correct_zvoove_inbound_email(uuid, text, uuid, public.branch_enum) to service_role;

revoke all on function public.zvoove_inbound_claimed_email_correction(uuid, uuid) from public;
revoke all on function public.zvoove_inbound_claimed_email_correction(uuid, uuid) from anon;
revoke all on function public.zvoove_inbound_claimed_email_correction(uuid, uuid) from authenticated;
grant execute on function public.zvoove_inbound_claimed_email_correction(uuid, uuid) to service_role;

-- ---------------------------------------------------------------------
-- 5) office_correct_applicant_email
-- ---------------------------------------------------------------------
-- Outcomes (returned, not raised):
--   recorded           email changed, tokens invalidated, audited
--   unchanged          same normalized email; nothing written
--   email_in_use       belongs to another applicant, or is another
--                      not-yet-imported candidate's pending override
--   onboarding_started onboarding already opened/progressed or the
--                      applicant is no longer in_progress
--   invitation_in_flight the invitation is being sent right now
--   not_correctable    not an imported candidate (incl. identity_conflict)
-- invitation_was_sent tells the caller that the previous invitation had
-- already been sent (to the previous address) and was NOT resent.
-- Raised: P0004 invalid input; P0002 unknown candidate, other branch, or
-- unknown/mismatched office user (indistinguishable on purpose).
create function public.office_correct_applicant_email(
  p_inbound_candidate_id uuid,
  p_email text,
  p_office_user_id uuid default null,
  p_office_branch public.branch_enum default null
)
returns table (
  outcome text,
  invitation_was_sent boolean
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_email text;
  v_inbound_status text;
  v_applicant_id uuid;
  v_previous_email text;
  v_applicant_status public.applicant_status_enum;
  v_resume_token_id uuid;
  v_current_step integer;
  v_invitation_id uuid;
  v_invitation_status text;
  v_constraint_name text;
begin
  if p_office_branch is null or p_office_user_id is null or p_inbound_candidate_id is null then
    raise exception 'inbound candidate, office user and office branch are required' using errcode = 'P0004';
  end if;

  v_email := lower(btrim(coalesce(p_email, '')));
  if length(v_email) < 3 or length(v_email) > 254
    or v_email !~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$' then
    raise exception 'invalid email' using errcode = 'P0004';
  end if;

  if not exists (
    select 1 from public.office_users u
    where u.id = p_office_user_id and u.branch = p_office_branch
  ) then
    raise exception 'inbound candidate not found' using errcode = 'P0002';
  end if;

  -- Serializes two corrections racing for the same address (same lock
  -- key as office_correct_zvoove_inbound_email, so both paths serialize).
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('zvoove_inbound_email_correction:' || v_email, 0)
  );

  select zic.status, zic.applicant_id into v_inbound_status, v_applicant_id
  from public.zvoove_inbound_candidates zic
  left join public.applicant_profiles p on p.applicant_id = zic.applicant_id
  left join public.zvoove_office_branches zob on zob.zvoove_office_id = zic.zvoove_office_id
  where zic.id = p_inbound_candidate_id
    and case
      when zic.applicant_id is not null then p.branch = p_office_branch
      else zob.branch = p_office_branch
    end
  for update of zic;

  if not found then
    raise exception 'inbound candidate not found' using errcode = 'P0002';
  end if;

  if v_inbound_status <> 'imported' or v_applicant_id is null then
    outcome := 'not_correctable';
    invitation_was_sent := false;
    return next;
    return;
  end if;

  select lower(btrim(a.email)), a.status, a.resume_token_id, a.current_step
  into v_previous_email, v_applicant_status, v_resume_token_id, v_current_step
  from public.applicants a
  where a.id = v_applicant_id
  for update;

  select ai.id, ai.status into v_invitation_id, v_invitation_status
  from public.applicant_invitations ai
  where ai.zvoove_inbound_candidate_id = p_inbound_candidate_id
  for update;

  invitation_was_sent := coalesce(v_invitation_status = 'sent', false);

  if v_applicant_status <> 'in_progress' or v_resume_token_id is not null or v_current_step > 1 then
    outcome := 'onboarding_started';
    return next;
    return;
  end if;

  if v_invitation_status = 'claimed' then
    outcome := 'invitation_in_flight';
    return next;
    return;
  end if;

  if v_previous_email = v_email then
    outcome := 'unchanged';
    return next;
    return;
  end if;

  if exists (
    select 1 from public.applicants a
    where lower(btrim(a.email)) = v_email and a.id <> v_applicant_id
  ) or exists (
    select 1
    from public.zvoove_inbound_email_corrections c
    join public.zvoove_inbound_candidates other on other.id = c.zvoove_inbound_candidate_id
    where c.email = v_email
      and c.correction_kind = 'inbound_missing_email'
      and other.status <> 'imported'
      and not exists (
        select 1 from public.zvoove_inbound_email_corrections newer
        where newer.zvoove_inbound_candidate_id = c.zvoove_inbound_candidate_id
          and newer.correction_kind = 'inbound_missing_email'
          and (newer.created_at, newer.id) > (c.created_at, c.id)
      )
  ) then
    outcome := 'email_in_use';
    return next;
    return;
  end if;

  begin
    update public.applicants
    set email = v_email
    where id = v_applicant_id;
  exception
    when unique_violation then
      get stacked diagnostics v_constraint_name = constraint_name;
      if v_constraint_name = 'applicants_email_normalized_key' then
        outcome := 'email_in_use';
        return next;
        return;
      end if;
      raise;
  end;

  -- Any link already delivered to the previous address stops working.
  update public.applicant_recovery_tokens
  set consumed_at = now()
  where applicant_recovery_tokens.applicant_id = v_applicant_id
    and applicant_recovery_tokens.consumed_at is null;

  if v_invitation_status = 'blocked_data' then
    update public.applicant_invitations
    set status = 'pending', claim_token = null, claimed_at = null
    where id = v_invitation_id;
  end if;

  insert into public.zvoove_inbound_email_corrections (
    zvoove_inbound_candidate_id, email, corrected_by, correction_kind, applicant_id, previous_email
  ) values (
    p_inbound_candidate_id, v_email, p_office_user_id, 'applicant_email', v_applicant_id, v_previous_email
  );

  outcome := 'recorded';
  return next;
end;
$$;

revoke all on function public.office_correct_applicant_email(uuid, text, uuid, public.branch_enum) from public;
revoke all on function public.office_correct_applicant_email(uuid, text, uuid, public.branch_enum) from anon;
revoke all on function public.office_correct_applicant_email(uuid, text, uuid, public.branch_enum) from authenticated;
grant execute on function public.office_correct_applicant_email(uuid, text, uuid, public.branch_enum) to service_role;

-- ---------------------------------------------------------------------
-- 6) office_request_zvoove_invitation_resend
-- ---------------------------------------------------------------------
-- The only way a 'sent' invitation becomes sendable again, and only for
-- the reason it exists: the applicant email was corrected after the
-- invitation had been sent to the previous address. Conditions, all
-- checked under row locks:
--   - imported candidate in the caller's branch;
--   - applicant in_progress and onboarding never opened;
--   - invitation 'sent' and an applicant_email correction newer than
--     its sent_at.
-- Moves the invitation to 'pending' (attempt history is kept) and
-- records who asked. The caller then sends through the existing
-- invitation service: a new attempt with a new token goes to the
-- corrected address. Once that send succeeds, sent_at is newer than the
-- correction and this function refuses again, so a second click cannot
-- produce a second resend. Returns the applicant id for that send, or no
-- row when not available.
create function public.office_request_zvoove_invitation_resend(
  p_inbound_candidate_id uuid,
  p_office_user_id uuid default null,
  p_office_branch public.branch_enum default null
)
returns table (
  applicant_id uuid
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_applicant_id uuid;
begin
  if p_office_branch is null or p_office_user_id is null or p_inbound_candidate_id is null then
    raise exception 'inbound candidate, office user and office branch are required' using errcode = 'P0004';
  end if;

  if not exists (
    select 1 from public.office_users u
    where u.id = p_office_user_id and u.branch = p_office_branch
  ) then
    raise exception 'inbound candidate not found' using errcode = 'P0002';
  end if;

  select zic.applicant_id into v_applicant_id
  from public.zvoove_inbound_candidates zic
  join public.applicant_profiles p on p.applicant_id = zic.applicant_id
  where zic.id = p_inbound_candidate_id
    and zic.status = 'imported'
    and p.branch = p_office_branch
  for update of zic;

  if not found then
    raise exception 'inbound candidate not found' using errcode = 'P0002';
  end if;

  update public.applicant_invitations ai
  set
    status = 'pending',
    claim_token = null,
    claimed_at = null,
    resend_requested_at = now(),
    resend_requested_by = p_office_user_id
  from public.applicants a
  where ai.zvoove_inbound_candidate_id = p_inbound_candidate_id
    and a.id = ai.applicant_id
    and ai.status = 'sent'
    and a.status = 'in_progress'
    and a.resume_token_id is null
    and a.current_step = 1
    and exists (
      select 1 from public.zvoove_inbound_email_corrections c
      where c.applicant_id = a.id
        and c.correction_kind = 'applicant_email'
        and c.created_at > ai.sent_at
    );

  if found then
    applicant_id := v_applicant_id;
    return next;
  end if;
end;
$$;

revoke all on function public.office_request_zvoove_invitation_resend(uuid, uuid, public.branch_enum) from public;
revoke all on function public.office_request_zvoove_invitation_resend(uuid, uuid, public.branch_enum) from anon;
revoke all on function public.office_request_zvoove_invitation_resend(uuid, uuid, public.branch_enum) from authenticated;
grant execute on function public.office_request_zvoove_invitation_resend(uuid, uuid, public.branch_enum) to service_role;
