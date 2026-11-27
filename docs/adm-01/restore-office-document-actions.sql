-- ADM-01: restore the previous permission model for the two document actions.
--
-- NOT part of the normal rollback (docs/adm-01/rollout.md) and not to be run without the owner's explicit
-- decision. Effect: every active Office account may again use "Erledigt" and "Nicht erforderlich" in its
-- own branch. Everything else of M1 stays: roles, deactivation, protected Administrator rows, branch checks.
-- It deletes nothing. Apply in one transaction as the database owner:
--   psql -1 -v ON_ERROR_STOP=1 -f restore-office-document-actions.sql
-- The catalog guard test fails against a database in this state; that is intended.

CREATE OR REPLACE FUNCTION public.office_complete_document_requirement(p_applicant_id uuid, p_requirement_id uuid, p_office_user_id uuid, p_office_branch branch_enum)
 RETURNS TABLE(outcome text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
  if p_applicant_id is null or p_requirement_id is null or p_office_user_id is null or p_office_branch is null then
    raise exception 'applicant, requirement, office user and office branch are required' using errcode = 'P0004';
  end if;

  -- Holds the account row until this action commits, so a deactivation cannot slip in between the checks
  -- below and the write: it either committed first (and is seen here) or waits for this action.
  perform 1 from public.office_users u where u.id = p_office_user_id for share;

  if not public.internal_office_actor_in_branch(p_office_user_id, p_office_branch) then
    raise exception 'applicant not found' using errcode = 'P0002';
  end if;

  -- Serializes concurrent completions of the same requirement.
  perform 1
  from public.applicant_document_requirements r
  join public.applicants a on a.id = r.applicant_id
  join public.applicant_profiles p on p.applicant_id = a.id
  where r.id = p_requirement_id
    and r.applicant_id = p_applicant_id
    and p.branch = p_office_branch
  for update of r;

  if not found then
    raise exception 'document requirement not found' using errcode = 'P0002';
  end if;

  if public.internal_requirement_manually_closed(p_requirement_id) then
    outcome := 'already_completed';
    return next;
    return;
  end if;

  -- Same definition as the list: missing (never uploaded) or waiting (requested /
  -- rejected, replacement not received). 'submitted' (awaiting review) and everything
  -- the list does not show is refused.
  if not exists (
    select 1
    from public.internal_office_document_issue_rows(p_office_branch, array[p_applicant_id], true) i
    where i.requirement_id = p_requirement_id
      and i.state in ('missing', 'waiting')
  ) then
    raise exception 'requirement is not an outstanding document' using errcode = 'P0003';
  end if;

  -- Role and name come from the account, the branch is the one just compared with the applicant's.
  insert into public.applicant_document_requirement_completions
    (requirement_id, applicant_id, completed_by, actor_role, actor_name, branch)
  select p_requirement_id, p_applicant_id, u.id, u.role, u.full_name, p_office_branch
  from public.office_users u
  where u.id = p_office_user_id;

  outcome := 'completed';
  return next;
end;
$function$;

revoke all on function public.office_complete_document_requirement(uuid, uuid, uuid, public.branch_enum) from public, anon, authenticated, service_role;
grant execute on function public.office_complete_document_requirement(uuid, uuid, uuid, public.branch_enum) to service_role;

CREATE OR REPLACE FUNCTION public.office_set_document_not_required(p_applicant_id uuid, p_requirement_id uuid, p_office_user_id uuid, p_office_branch branch_enum)
 RETURNS TABLE(outcome text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_inserted_rows integer;
begin
  if p_applicant_id is null or p_requirement_id is null or p_office_user_id is null or p_office_branch is null then
    raise exception 'applicant, requirement, office user and office branch are required' using errcode = 'P0004';
  end if;

  -- Holds the account row until this action commits, so a deactivation cannot slip in between the checks
  -- below and the write: it either committed first (and is seen here) or waits for this action.
  perform 1 from public.office_users u where u.id = p_office_user_id for share;

  if not public.internal_office_actor_in_branch(p_office_user_id, p_office_branch) then
    raise exception 'applicant not found' using errcode = 'P0002';
  end if;

  if not exists (
    select 1
    from public.applicants a
    join public.applicant_profiles p on p.applicant_id = a.id
    join public.applicant_document_requirements r on r.applicant_id = a.id
    where a.id = p_applicant_id
      and r.id = p_requirement_id
      and p.branch = p_office_branch
  ) then
    raise exception 'document requirement not found' using errcode = 'P0002';
  end if;

  -- Role and name come from the account, the branch is the one just compared with the applicant's.
  insert into public.applicant_document_requirement_waivers
    (requirement_id, applicant_id, waived_by, actor_role, actor_name, branch)
  select p_requirement_id, p_applicant_id, u.id, u.role, u.full_name, p_office_branch
  from public.office_users u
  where u.id = p_office_user_id
  on conflict (requirement_id) do nothing;
  get diagnostics v_inserted_rows = row_count;

  outcome := case when v_inserted_rows > 0 then 'marked' else 'already_marked' end;
  return next;
end;
$function$;

revoke all on function public.office_set_document_not_required(uuid, uuid, uuid, public.branch_enum) from public, anon, authenticated, service_role;
grant execute on function public.office_set_document_not_required(uuid, uuid, uuid, public.branch_enum) to service_role;
