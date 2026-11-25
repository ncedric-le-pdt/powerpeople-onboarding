-- Office "Erledigt" for every open or missing document of the Aktualisierung list.
--
-- Until now office_complete_document_requirement only accepted a requirement that
-- Office had requested by hand (applicant_has_open_document_request). A document
-- that is simply missing (state 'missing' in the Aktualisierung list: applicable,
-- nothing uploaded, nothing requested) was refused with P0003.
--
-- The eligibility rule is now the Aktualisierung list's own: the requirement must
-- currently be an issue row with state 'missing' or 'waiting' in
-- internal_office_document_issue_rows (the single definition behind the queue). That
-- function already excludes: another branch, an applicant that is not submitted,
-- retired / not applicable document types, "Nicht erforderlich" waivers, accepted
-- documents, documents awaiting review ('submitted') and requirements Office has
-- already closed. So the action is offered for exactly the rows the list shows and
-- for nothing else.
--
-- Unchanged: the completion model (append-only applicant_document_requirement_completions,
-- who/when), the manual-close predicate internal_requirement_manually_closed, the
-- per-requirement row lock that serializes concurrent completions, the idempotent
-- 'already_completed' outcome, branch checks, the error codes (P0002 not found /
-- other branch, P0003 not outstanding, P0004 missing argument) and the grants. No
-- document, reminder or communication record is created or touched, and only the
-- named requirement is closed.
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

  insert into public.applicant_document_requirement_completions (requirement_id, applicant_id, completed_by)
  values (p_requirement_id, p_applicant_id, p_office_user_id);

  outcome := 'completed';
  return next;
end;
$$;
