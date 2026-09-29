-- Office "Einladungen" — Zvoove candidate -> import -> invitation ->
-- onboarding visibility, plus an Office email correction for
-- email_missing candidates (Ticket P1-C).
--
-- Purely additive. No existing table, column, constraint, grant or
-- function is modified:
--   1) zvoove_inbound_email_corrections (new, append-only) — one row per
--      Office-entered email for an email_missing inbound candidate.
--      The only place a non-imported candidate's email is ever stored
--      (zvoove_inbound_candidates itself stays PII-free, as designed in
--      T4). Every correction is kept (history/audit); the newest row per
--      candidate is the effective one.
--   2) office_list_zvoove_invitations — read-only, branch-scoped list
--      joining inbound candidate, applicant, link, invitation and latest
--      invitation attempt.
--   3) office_correct_zvoove_inbound_email — records a correction for an
--      email_missing candidate. Refuses any email already used by an
--      applicant or already pending as another candidate's correction.
--      Never creates, links or merges an applicant itself.
--   4) zvoove_inbound_claimed_email_correction — claim-fenced read used
--      by the existing inbound processing pass to pick the correction
--      up. The import itself still goes through the unchanged
--      zvoove_inbound_import_candidate, so applicants_email_normalized_key
--      remains the authoritative duplicate-email guard: a correction
--      that collides with a concurrently created applicant ends in
--      identity_conflict, never in a merge.
--
-- Branch scoping (an authorization boundary, as in every Office RPC):
--   - imported candidate: the applicant's own applicant_profiles.branch.
--     zvoove_inbound_import_candidate never writes zvoove_office_id back
--     onto the inbound row, so an imported row's own office id is often
--     null — the applicant (whose branch zvoove_links pins to the Zvoove
--     office) is the authoritative source.
--   - not imported: zvoove_office_branches via the row's Zvoove office.
--     Candidates whose office is unknown (never fetched) or unmapped
--     have no branch and are therefore not visible to any Office user.
--
-- p_office_branch / p_office_user_id are trusted from server-side code
-- that resolved them via verifyOfficeSession(), exactly like every other
-- Office RPC (see 20260908091500_branch_standort_rpc_enforcement.sql).

-- ---------------------------------------------------------------------
-- 1) zvoove_inbound_email_corrections
-- ---------------------------------------------------------------------
create table public.zvoove_inbound_email_corrections (
  id uuid primary key default gen_random_uuid(),
  zvoove_inbound_candidate_id uuid not null
    references public.zvoove_inbound_candidates (id) on delete cascade,
  -- Stored already normalized (lower + trim), the same normalization
  -- applicants_email_normalized_key applies, so equality checks against
  -- applicants and other corrections need no expression.
  email text not null
    check (email = lower(btrim(email)) and length(email) between 3 and 254),
  corrected_by uuid
    references auth.users (id) on delete set null,
  created_at timestamptz not null default now()
);

create index idx_zvoove_inbound_email_corrections_candidate
  on public.zvoove_inbound_email_corrections (zvoove_inbound_candidate_id, created_at desc);

create index idx_zvoove_inbound_email_corrections_email
  on public.zvoove_inbound_email_corrections (email);

alter table public.zvoove_inbound_email_corrections enable row level security;

-- Explicit revokes: production carries default privileges that grant
-- new public tables to anon/authenticated (see
-- 20261005090000_optional_social_security_number.sql). This table holds
-- email addresses, so nobody but the SECURITY DEFINER functions below
-- may read it. service_role gets the non-PII columns only; the email is
-- read exclusively through the RPCs.
revoke all on table public.zvoove_inbound_email_corrections from public;
revoke all on table public.zvoove_inbound_email_corrections from anon;
revoke all on table public.zvoove_inbound_email_corrections from authenticated;
revoke all on table public.zvoove_inbound_email_corrections from service_role;

grant select (id, zvoove_inbound_candidate_id, corrected_by, created_at)
  on public.zvoove_inbound_email_corrections
  to service_role;

-- ---------------------------------------------------------------------
-- 2) office_list_zvoove_invitations
-- ---------------------------------------------------------------------
-- category is derived once here so the filter, the page and total_count
-- always agree:
--   sent             invitation sent
--   invitation_failed invitation failed (auto-retried) or blocked_data
--   action_required  inbound candidate blocked (email_missing,
--                    identity_conflict, candidate_data_incomplete,
--                    candidate_not_found, personalnummer_unresolved,
--                    office_unmapped)
--   pending          everything still moving on its own (discovered,
--                    retryable processing failures, imported but not
--                    yet sent)
--
-- Never returned: claim tokens, recovery token ids, token hashes,
-- attempt ids, office user ids, discovery actor/reason.
create function public.office_list_zvoove_invitations(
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
      select c.email, c.created_at, c.corrected_by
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

revoke all on function public.office_list_zvoove_invitations(text, text, integer, integer, public.branch_enum) from public;
revoke all on function public.office_list_zvoove_invitations(text, text, integer, integer, public.branch_enum) from anon;
revoke all on function public.office_list_zvoove_invitations(text, text, integer, integer, public.branch_enum) from authenticated;
grant execute on function public.office_list_zvoove_invitations(text, text, integer, integer, public.branch_enum) to service_role;

-- ---------------------------------------------------------------------
-- 3) office_correct_zvoove_inbound_email
-- ---------------------------------------------------------------------
-- Business outcomes are returned, not raised, so the Office UI can show
-- a precise message:
--   recorded         correction stored (or the identical email was
--                    already the effective correction — idempotent, no
--                    duplicate history row)
--   email_in_use     the normalized email already belongs to an
--                    applicant, or is the effective correction of
--                    another not-yet-imported candidate
--   not_correctable  the candidate is no longer email_missing
-- Raised: P0004 invalid input, P0002 candidate not found / other branch
-- / unknown office user (indistinguishable on purpose — no existence
-- oracle across branches).
--
-- Concurrency: a transaction-scoped advisory lock keyed on the
-- normalized email serializes two corrections racing for the same
-- address; the candidate row is locked FOR UPDATE so two corrections of
-- the same candidate serialize too. Neither lock is held across any
-- external call. The final guard against a duplicate applicant remains
-- applicants_email_normalized_key inside the unchanged import RPC.
create function public.office_correct_zvoove_inbound_email(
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
      and c.zvoove_inbound_candidate_id <> p_inbound_candidate_id
      and other.status <> 'imported'
      and not exists (
        select 1 from public.zvoove_inbound_email_corrections newer
        where newer.zvoove_inbound_candidate_id = c.zvoove_inbound_candidate_id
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

revoke all on function public.office_correct_zvoove_inbound_email(uuid, text, uuid, public.branch_enum) from public;
revoke all on function public.office_correct_zvoove_inbound_email(uuid, text, uuid, public.branch_enum) from anon;
revoke all on function public.office_correct_zvoove_inbound_email(uuid, text, uuid, public.branch_enum) from authenticated;
grant execute on function public.office_correct_zvoove_inbound_email(uuid, text, uuid, public.branch_enum) to service_role;

-- ---------------------------------------------------------------------
-- 4) zvoove_inbound_claimed_email_correction
-- ---------------------------------------------------------------------
-- Same fencing shape as zvoove_invitation_recipient: the email is only
-- readable by the worker that currently, provably holds this inbound
-- candidate's claim. Zero rows = no correction recorded. P0002 = the
-- claim is not (or no longer) held with this token.
create function public.zvoove_inbound_claimed_email_correction(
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
  order by c.created_at desc, c.id desc
  limit 1;
end;
$$;

revoke all on function public.zvoove_inbound_claimed_email_correction(uuid, uuid) from public;
revoke all on function public.zvoove_inbound_claimed_email_correction(uuid, uuid) from anon;
revoke all on function public.zvoove_inbound_claimed_email_correction(uuid, uuid) from authenticated;
grant execute on function public.zvoove_inbound_claimed_email_correction(uuid, uuid) to service_role;
