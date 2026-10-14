-- Two small Office features.
--
--   1) "Nicht erforderlich" per document: one row per requirement that Office
--      decided is not needed for that applicant. Presence suppresses automatic
--      and manual missing-document reminders for that requirement only (the
--      application filters on it); nothing about the requirement or any
--      uploaded document is changed or deleted. office_set_document_not_required
--      is the only writer.
--
--   2) "Nicht angetreten" reuses applicant_onboarding_suppressions /
--      office_suppress_applicant_onboarding unchanged. The one addition: if the
--      applicant then submits, the submission takes priority, so the
--      suppression row is removed (otherwise its export guards would block the
--      export of a submitted applicant).

-- ---------------------------------------------------------------------
-- 1) Per-document "nicht erforderlich"
-- ---------------------------------------------------------------------
create table public.applicant_document_requirement_waivers (
  requirement_id uuid primary key references public.applicant_document_requirements (id) on delete cascade,
  applicant_id uuid not null references public.applicants (id) on delete cascade,
  waived_at timestamptz not null default now(),
  waived_by uuid references auth.users (id) on delete set null
);

create index idx_document_requirement_waivers_applicant
  on public.applicant_document_requirement_waivers (applicant_id);

alter table public.applicant_document_requirement_waivers enable row level security;
revoke all on table public.applicant_document_requirement_waivers from public;
revoke all on table public.applicant_document_requirement_waivers from anon;
revoke all on table public.applicant_document_requirement_waivers from authenticated;
revoke all on table public.applicant_document_requirement_waivers from service_role;
grant select on public.applicant_document_requirement_waivers to service_role;

create function public.office_set_document_not_required(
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
  v_inserted_rows integer;
begin
  if p_applicant_id is null or p_requirement_id is null or p_office_user_id is null or p_office_branch is null then
    raise exception 'applicant, requirement, office user and office branch are required' using errcode = 'P0004';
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
    join public.applicant_document_requirements r on r.applicant_id = a.id
    where a.id = p_applicant_id
      and r.id = p_requirement_id
      and p.branch = p_office_branch
  ) then
    raise exception 'document requirement not found' using errcode = 'P0002';
  end if;

  insert into public.applicant_document_requirement_waivers (requirement_id, applicant_id, waived_by)
  values (p_requirement_id, p_applicant_id, p_office_user_id)
  on conflict (requirement_id) do nothing;
  get diagnostics v_inserted_rows = row_count;

  outcome := case when v_inserted_rows > 0 then 'marked' else 'already_marked' end;
  return next;
end;
$$;

revoke all on function public.office_set_document_not_required(uuid, uuid, uuid, public.branch_enum) from public;
revoke all on function public.office_set_document_not_required(uuid, uuid, uuid, public.branch_enum) from anon;
revoke all on function public.office_set_document_not_required(uuid, uuid, uuid, public.branch_enum) from authenticated;
grant execute on function public.office_set_document_not_required(uuid, uuid, uuid, public.branch_enum) to service_role;

-- ---------------------------------------------------------------------
-- 2) Submission takes priority over "Nicht angetreten"
-- ---------------------------------------------------------------------
create function public.clear_onboarding_suppression_on_submit()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  delete from public.applicant_onboarding_suppressions where applicant_id = new.id;
  return new;
end;
$$;

revoke all on function public.clear_onboarding_suppression_on_submit() from public;
revoke all on function public.clear_onboarding_suppression_on_submit() from anon;
revoke all on function public.clear_onboarding_suppression_on_submit() from authenticated;

create trigger clear_onboarding_suppression_on_submit
  after update of status on public.applicants
  for each row
  when (new.status = 'submitted' and old.status is distinct from new.status)
  execute function public.clear_onboarding_suppression_on_submit();

-- ---------------------------------------------------------------------
-- 3) Read helper for the Office list/detail "Nicht angetreten" state
--    (service_role has only column grants on public.applicants).
-- ---------------------------------------------------------------------
create function public.office_not_attended_states(p_applicant_ids uuid[])
returns table (applicant_id uuid, started boolean, suppressed boolean)
language sql
stable
security definer
set search_path = ''
as $$
  select
    a.id,
    a.first_activity_at is not null,
    exists (select 1 from public.applicant_onboarding_suppressions s where s.applicant_id = a.id)
  from public.applicants a
  where a.id = any(p_applicant_ids);
$$;

revoke all on function public.office_not_attended_states(uuid[]) from public;
revoke all on function public.office_not_attended_states(uuid[]) from anon;
revoke all on function public.office_not_attended_states(uuid[]) from authenticated;
grant execute on function public.office_not_attended_states(uuid[]) to service_role;
