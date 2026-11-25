-- Rollback of 20261128090000_office_erledigt_all_missing_documents.sql: Erledigt is again only accepted for a
-- Nachreichung Office requested (the definition of 20261101100000). Completions already recorded stay (they are
-- append-only history and keep silencing their issues through internal_requirement_manually_closed).
begin;
create or replace function public.office_complete_document_requirement(
  p_applicant_id uuid,
  p_requirement_id uuid,
  p_office_user_id uuid,
  p_office_branch public.branch_enum
)
returns table (outcome text)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_current public.document_status_enum;
begin
  if p_applicant_id is null or p_requirement_id is null or p_office_user_id is null or p_office_branch is null then
    raise exception 'applicant, requirement, office user and office branch are required' using errcode = 'P0004';
  end if;

  if not exists (
    select 1 from public.office_users u where u.id = p_office_user_id and u.branch = p_office_branch
  ) then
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

  if not exists (select 1 from public.applicants a where a.id = p_applicant_id and a.status = 'submitted')
     or not public.applicant_has_open_document_request(p_applicant_id, p_requirement_id) then
    raise exception 'requirement is not an outstanding Nachreichung' using errcode = 'P0003';
  end if;

  select d.status into v_current
  from public.applicant_documents d
  where d.requirement_id = p_requirement_id
    and d.status in ('uploaded', 'rejected', 'verified')
  order by d.uploaded_at desc, d.created_at desc
  limit 1;

  -- A supplied document awaiting review is "Nachgereicht", not outstanding.
  if v_current = 'uploaded' then
    raise exception 'requirement is not an outstanding Nachreichung' using errcode = 'P0003';
  end if;

  insert into public.applicant_document_requirement_completions (requirement_id, applicant_id, completed_by)
  values (p_requirement_id, p_applicant_id, p_office_user_id);

  outcome := 'completed';
  return next;
end;
$$;
commit;
