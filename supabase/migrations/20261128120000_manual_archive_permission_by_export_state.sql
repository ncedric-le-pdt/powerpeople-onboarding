-- Manual archiving by export state.
--
--   * Office may manually archive applicants that have NOT been exported to Lohn (own branch only).
--   * Applicants exported to Lohn can only be archived manually by a Lohn user of the same branch.
--
-- "Exported to Lohn" is the Lohn work population: the Office workflow status is 'exported' (what
-- internal_lohn_review_states lists) OR a successful full export attempt exists (success / already_current /
-- partial_success). Either piece of evidence is enough, so an applicant is never archivable by the wrong role
-- because one of the two records lags behind.
--
-- Enforcement is in the database, not the page: office_archive_applicant answers 'exported_to_lohn' for an
-- exported applicant and lohn_archive_applicant treats an applicant that has not been exported as not found
-- (P0002, indistinguishable from another branch), so neither a direct RPC call nor a manipulated request can
-- cross the line. The decision is taken AFTER the applicant row is locked FOR UPDATE, the same lock the export
-- attempt/history guards take (FOR KEY SHARE) before they insert, so a concurrent export either committed first
-- (the archive sees it and is refused) or starts later (its insert waits for the archive and is then refused as
-- the applicant is archived). An export that is pending / in flight still makes internal_archive_applicant return
-- 'export_in_flight'.
--
-- Unchanged: reason mandatory (max 500), audit event (actor = the acting user, reason, source 'manual'), what
-- archiving does (it deletes nothing and implies no rejection or withdrawal), grants (service_role only).

create function public.internal_applicant_exported_to_lohn(p_applicant_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.applicant_office_workflow w
    where w.applicant_id = p_applicant_id and w.status = 'exported'
  ) or exists (
    select 1 from public.applicant_zvoove_export_attempts att
    where att.applicant_id = p_applicant_id
      and att.scope = 'full'
      and att.status in ('success', 'already_current', 'partial_success')
  );
$$;

revoke all on function public.internal_applicant_exported_to_lohn(uuid) from public, anon, authenticated, service_role;

create or replace function public.office_archive_applicant(
  p_applicant_id uuid,
  p_office_user_id uuid,
  p_office_branch public.branch_enum,
  p_reason text
)
returns table (outcome text)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_reason text := nullif(btrim(p_reason), '');
begin
  if p_applicant_id is null or p_office_user_id is null or p_office_branch is null then
    raise exception 'applicant, office user and office branch are required' using errcode = 'P0004';
  end if;
  if v_reason is null then
    raise exception 'a reason is required' using errcode = 'P0004';
  end if;
  if length(v_reason) > 500 then
    raise exception 'reason too long' using errcode = 'P0004';
  end if;

  if not exists (
    select 1 from public.office_users u where u.id = p_office_user_id and u.branch = p_office_branch
  ) then
    raise exception 'applicant not found' using errcode = 'P0002';
  end if;

  perform 1
  from public.applicants a
  join public.applicant_profiles p on p.applicant_id = a.id
  where a.id = p_applicant_id and p.branch = p_office_branch
  for update of a;
  if not found then
    raise exception 'applicant not found' using errcode = 'P0002';
  end if;

  if public.internal_applicant_exported_to_lohn(p_applicant_id) then
    outcome := 'exported_to_lohn';
    return next;
    return;
  end if;

  outcome := public.internal_archive_applicant(p_applicant_id, 'manual', p_office_user_id, v_reason);
  return next;
end;
$$;

create or replace function public.lohn_archive_applicant(
  p_lohn_user_id uuid,
  p_applicant_id uuid,
  p_reason text
)
returns table (outcome text)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_branch public.branch_enum;
  v_reason text := nullif(btrim(p_reason), '');
begin
  v_branch := public.internal_lohn_user_branch(p_lohn_user_id);

  if p_applicant_id is null then
    raise exception 'applicant is required' using errcode = 'P0004';
  end if;
  if v_reason is null then
    raise exception 'a reason is required' using errcode = 'P0004';
  end if;
  if length(v_reason) > 500 then
    raise exception 'reason too long' using errcode = 'P0004';
  end if;

  perform 1
  from public.applicants a
  join public.applicant_profiles p on p.applicant_id = a.id
  where a.id = p_applicant_id and p.branch = v_branch
  for update of a;
  if not found then
    raise exception 'applicant not found' using errcode = 'P0002';
  end if;

  -- Lohn only handles applicants it can see, i.e. exported ones; anything else is "not found" for Lohn.
  if not public.internal_applicant_exported_to_lohn(p_applicant_id) then
    raise exception 'applicant not found' using errcode = 'P0002';
  end if;

  outcome := public.internal_archive_applicant(p_applicant_id, 'manual', p_lohn_user_id, v_reason);
  return next;
end;
$$;
