-- Rollback of 20261128120000_manual_archive_permission_by_export_state.sql: Office and Lohn may archive any applicant
-- of their branch again (the definitions of 20261121090000 / 20261128110000); the helper is dropped.
-- Archives made meanwhile stay (history).
begin;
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

  if not exists (
    select 1
    from public.applicants a
    join public.applicant_profiles p on p.applicant_id = a.id
    where a.id = p_applicant_id and p.branch = p_office_branch
  ) then
    raise exception 'applicant not found' using errcode = 'P0002';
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

  if not exists (
    select 1
    from public.applicants a
    join public.applicant_profiles p on p.applicant_id = a.id
    where a.id = p_applicant_id and p.branch = v_branch
  ) then
    raise exception 'applicant not found' using errcode = 'P0002';
  end if;

  outcome := public.internal_archive_applicant(p_applicant_id, 'manual', p_lohn_user_id, v_reason);
  return next;
end;
$$;

drop function public.internal_applicant_exported_to_lohn(uuid);
commit;
