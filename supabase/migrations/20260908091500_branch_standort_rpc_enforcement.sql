-- Branch/Standort access control — Office RPC enforcement (urgent
-- ticket, companion to 20260908090000_branch_standort_schema.sql).
--
-- Every Office RPC that reads or mutates a specific applicant (by
-- p_applicant_id) or lists/aggregates across applicants now requires a
-- p_office_branch argument and enforces it as a real authorization
-- boundary, not a display filter:
--
--   - list/aggregate RPCs (office_list_applicants,
--     office_get_dashboard_summary, office_list_document_reminder_history,
--     office_list_export_history) filter their result set by
--     applicant_profiles.branch = p_office_branch in SQL — pagination
--     total_count and dashboard counts are branch-scoped at the source,
--     never post-filtered in application code.
--
--   - single-applicant RPCs (detail, documents, workflow read/write,
--     document verify/reject/history, document reminders, export
--     read/write, batch export) extend their existing "applicant/
--     document/workflow not found" existence check to also require a
--     branch match. A wrong-branch applicant is therefore
--     indistinguishable from a nonexistent one (same P0002 error) —
--     this deliberately avoids an existence oracle: an Office user
--     manually submitting another branch's real UUID gets exactly the
--     same "not found" response as a made-up UUID would.
--
-- p_office_branch has a default of null purely so each function can
-- validate it explicitly and raise its own clear P0004 ("office branch
-- is required") rather than a confusing type-mismatch error — it is
-- NOT optional in practice. It must only ever be supplied by trusted
-- server-side code that has already resolved it from the caller's own
-- office_users row via lib/office/session.ts's verifyOfficeSession()
-- (see lib/office/authorization.ts) — never from browser state, a URL,
-- or a request body. This mirrors the exact trust boundary every
-- Office RPC already relies on for p_office_user_id/office_users
-- membership itself (see each RPC's own pre-existing header comment):
-- these functions do not and cannot re-derive "who is calling" on
-- their own (they run via the service_role key, not the caller's own
-- JWT), so the branch, like the office_user_id, is trusted from the
-- caller.
--
-- Adding a parameter changes each function's argument-type list, so
-- (matching this project's own established pattern — see
-- 20260815090000/20260818100000/20260827090000's own comments on the
-- exact same point) every old signature is dropped before the new one
-- is created, never replaced in place.

-- =======================================================================
-- 1) office_list_applicants — branch-filtered list + pagination.
-- =======================================================================
drop function public.office_list_applicants(
  text, public.applicant_status_enum, public.current_status_enum, integer, integer, text, text, text[]
);

create function public.office_list_applicants(
  p_search text default null,
  p_status public.applicant_status_enum default null,
  p_current_status public.current_status_enum default null,
  p_page integer default 1,
  p_page_size integer default 25,
  p_sort_by text default 'last_activity',
  p_sort_dir text default 'desc',
  p_workflow_status text[] default null,
  p_office_branch public.branch_enum default null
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
  v_normalized_phone_search text;
  v_sort_dir text;
  v_offset integer;
  v_workflow_statuses public.office_workflow_status_enum[];
  v_status_value text;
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

  if p_sort_by is null or p_sort_by not in ('name', 'status', 'last_activity', 'created') then
    raise exception 'unsupported sort_by value' using errcode = 'P0004';
  end if;

  v_sort_dir := lower(coalesce(p_sort_dir, ''));
  if v_sort_dir not in ('asc', 'desc') then
    raise exception 'unsupported sort_dir value' using errcode = 'P0004';
  end if;

  if p_workflow_status is not null then
    foreach v_status_value in array p_workflow_status
    loop
      if v_status_value not in (
        'new', 'missing_info_requested', 'supplied', 'export_ready', 'exported'
      ) then
        raise exception 'unsupported workflow_status value' using errcode = 'P0004';
      end if;
    end loop;
    select array_agg(x::public.office_workflow_status_enum)
      into v_workflow_statuses
      from unnest(p_workflow_status) as x;
  end if;

  v_search := nullif(btrim(p_search), '');
  v_normalized_phone_search := nullif(public.office_normalize_phone_national(coalesce(v_search, '')), '');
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
      p.current_status,
      a.last_activity_at,
      a.created_at,
      w.status as workflow_status
    from public.applicants a
    left join public.applicant_profiles p on p.applicant_id = a.id
    left join public.applicant_office_workflow w on w.applicant_id = a.id
    where
      p.branch = p_office_branch
      and (
        (p_status is not null and a.status = p_status)
        or (p_status is null and a.status <> 'archived')
      )
      and (
        v_search is null
        or p.first_name ilike '%' || v_search || '%'
        or p.last_name ilike '%' || v_search || '%'
        or a.email ilike '%' || v_search || '%'
        or (coalesce(p.first_name, '') || ' ' || coalesce(p.last_name, '')) ilike '%' || v_search || '%'
        or (coalesce(p.last_name, '') || ' ' || coalesce(p.first_name, '')) ilike '%' || v_search || '%'
        or a.id::text ilike '%' || v_search || '%'
        or (
          v_normalized_phone_search is not null
          and public.office_normalize_phone_national(p.contact_phone) ilike '%' || v_normalized_phone_search || '%'
        )
      )
      and (p_current_status is null or p.current_status = p_current_status)
      and (v_workflow_statuses is null or w.status = any(v_workflow_statuses))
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
  text, public.applicant_status_enum, public.current_status_enum, integer, integer, text, text, text[], public.branch_enum
) from public;
revoke all on function public.office_list_applicants(
  text, public.applicant_status_enum, public.current_status_enum, integer, integer, text, text, text[], public.branch_enum
) from anon;
revoke all on function public.office_list_applicants(
  text, public.applicant_status_enum, public.current_status_enum, integer, integer, text, text, text[], public.branch_enum
) from authenticated;
grant execute on function public.office_list_applicants(
  text, public.applicant_status_enum, public.current_status_enum, integer, integer, text, text, text[], public.branch_enum
) to service_role;

-- =======================================================================
-- 2) office_get_dashboard_summary — branch-scoped counts/sections.
-- =======================================================================
drop function public.office_get_dashboard_summary();

create function public.office_get_dashboard_summary(
  p_office_branch public.branch_enum default null
)
returns table (
  count_new bigint,
  count_missing_info_requested bigint,
  count_supplied bigint,
  count_export_ready bigint,
  recently_submitted jsonb,
  export_ready_applicants jsonb,
  exported_applicants jsonb
)
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_office_branch is null then
    raise exception 'office branch is required' using errcode = 'P0004';
  end if;

  return query
  with workflow_counts as (
    select
      count(*) filter (where w.status = 'new') as c_new,
      count(*) filter (where w.status = 'missing_info_requested') as c_missing_info_requested,
      count(*) filter (where w.status = 'supplied') as c_supplied,
      count(*) filter (where w.status = 'export_ready') as c_export_ready
    from public.applicant_office_workflow w
    join public.applicants a on a.id = w.applicant_id
    join public.applicant_profiles p on p.applicant_id = a.id
    where a.status = 'submitted'
      and p.branch = p_office_branch
  ),
  recent_submitted as (
    select
      a.id as applicant_id,
      p.first_name,
      p.last_name,
      a.submitted_at,
      w.status as workflow_status
    from public.applicants a
    join public.applicant_profiles p on p.applicant_id = a.id
    left join public.applicant_office_workflow w on w.applicant_id = a.id
    where a.status = 'submitted'
      and p.branch = p_office_branch
    order by a.submitted_at desc
    limit 10
  ),
  export_ready as (
    select
      w.applicant_id,
      p.first_name,
      p.last_name,
      w.updated_at as export_ready_at
    from public.applicant_office_workflow w
    join public.applicants a on a.id = w.applicant_id
    join public.applicant_profiles p on p.applicant_id = w.applicant_id
    where w.status = 'export_ready'
      and a.status = 'submitted'
      and p.branch = p_office_branch
    order by w.updated_at desc
  ),
  exported as (
    select
      w.applicant_id,
      p.first_name,
      p.last_name,
      w.updated_at as exported_at
    from public.applicant_office_workflow w
    join public.applicants a on a.id = w.applicant_id
    join public.applicant_profiles p on p.applicant_id = w.applicant_id
    where w.status = 'exported'
      and a.status = 'submitted'
      and p.branch = p_office_branch
    order by w.updated_at desc
  )
  select
    (select c_new from workflow_counts),
    (select c_missing_info_requested from workflow_counts),
    (select c_supplied from workflow_counts),
    (select c_export_ready from workflow_counts),
    coalesce((select jsonb_agg(row_to_json(recent_submitted)) from recent_submitted), '[]'::jsonb),
    coalesce((select jsonb_agg(row_to_json(export_ready)) from export_ready), '[]'::jsonb),
    coalesce((select jsonb_agg(row_to_json(exported)) from exported), '[]'::jsonb);
end;
$$;

revoke all on function public.office_get_dashboard_summary(public.branch_enum) from public;
revoke all on function public.office_get_dashboard_summary(public.branch_enum) from anon;
revoke all on function public.office_get_dashboard_summary(public.branch_enum) from authenticated;
grant execute on function public.office_get_dashboard_summary(public.branch_enum) to service_role;

-- =======================================================================
-- 3) office_get_applicant_detail — branch-checked existence.
-- =======================================================================
drop function public.office_get_applicant_detail(uuid);

create function public.office_get_applicant_detail(
  p_applicant_id uuid,
  p_office_branch public.branch_enum default null
)
returns table (
  applicant_id uuid,
  status public.applicant_status_enum,
  current_step integer,
  last_activity_at timestamptz,
  created_at timestamptz,
  submitted_at timestamptz,
  completed_at timestamptz,

  first_name text,
  last_name text,
  date_of_birth date,
  place_of_birth text,
  country_of_birth text,
  nationality text,
  gender text,
  marital_status text,

  email text,
  contact_phone text,
  street text,
  house_number text,
  address_addition text,
  postal_code text,
  city text,
  country text,

  current_status public.current_status_enum,
  other_current_status text,
  preferred_employment_type public.employment_type_enum,
  desired_start_date date,
  weekly_hours numeric,
  employment_priority public.employment_priority_enum,
  has_secondary_employment boolean,
  secondary_employment_type public.secondary_employment_type_enum,
  secondary_employment_other text,
  apprenticeship_company_name text,

  account_holder text,
  iban text,
  tax_id text,

  insurance_type public.insurance_type_enum,
  insurance_status public.insurance_status_enum,
  provider_name text,
  is_eu_citizen boolean,
  residence_permit_valid_until date,
  work_permit_valid_until date,

  information_correct boolean,
  privacy_notice_acknowledged boolean,
  document_authenticity_confirmed boolean,
  privacy_notice_version text,
  declarations_confirmed_at timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_office_branch is null then
    raise exception 'office branch is required' using errcode = 'P0004';
  end if;

  if not exists (
    select 1
    from public.applicants a
    join public.applicant_profiles p on p.applicant_id = a.id
    where a.id = p_applicant_id
      and p.branch = p_office_branch
  ) then
    raise exception 'applicant not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  return query
  select
    a.id as applicant_id,
    a.status,
    a.current_step,
    a.last_activity_at,
    a.created_at,
    a.submitted_at,
    a.completed_at,

    p.first_name,
    p.last_name,
    p.date_of_birth,
    p.place_of_birth,
    p.country_of_birth,
    p.nationality,
    p.gender,
    p.marital_status,

    a.email,
    p.contact_phone,
    p.street,
    p.house_number,
    p.address_addition,
    p.postal_code,
    p.city,
    p.country,

    p.current_status,
    p.other_current_status,
    p.preferred_employment_type,
    p.desired_start_date,
    p.weekly_hours,
    p.employment_priority,
    p.has_secondary_employment,
    p.secondary_employment_type,
    p.secondary_employment_other,
    p.apprenticeship_company_name,

    p.account_holder,
    p.iban,
    p.tax_id,

    p.insurance_type,
    p.insurance_status,
    p.provider_name,
    p.is_eu_citizen,
    p.residence_permit_valid_until,
    p.work_permit_valid_until,

    p.information_correct,
    p.privacy_notice_acknowledged,
    p.document_authenticity_confirmed,
    p.privacy_notice_version,
    p.declarations_confirmed_at
  from public.applicants a
  join public.applicant_profiles p on p.applicant_id = a.id
  where a.id = p_applicant_id;
end;
$$;

revoke all on function public.office_get_applicant_detail(uuid, public.branch_enum) from public;
revoke all on function public.office_get_applicant_detail(uuid, public.branch_enum) from anon;
revoke all on function public.office_get_applicant_detail(uuid, public.branch_enum) from authenticated;
grant execute on function public.office_get_applicant_detail(uuid, public.branch_enum) to service_role;

-- =======================================================================
-- 4) office_get_applicant_documents — branch-checked existence.
-- =======================================================================
drop function public.office_get_applicant_documents(uuid);

create function public.office_get_applicant_documents(
  p_applicant_id uuid,
  p_office_branch public.branch_enum default null
)
returns table (
  requirement_id uuid,
  document_type text,
  is_required boolean,
  document_id uuid,
  status public.document_status_enum,
  original_filename text,
  uploaded_at timestamptz,
  rejection_reason text
)
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_office_branch is null then
    raise exception 'office branch is required' using errcode = 'P0004';
  end if;

  if not exists (
    select 1
    from public.applicants a
    join public.applicant_profiles p on p.applicant_id = a.id
    where a.id = p_applicant_id
      and p.branch = p_office_branch
  ) then
    raise exception 'applicant not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  return query
  select
    r.id as requirement_id,
    r.document_type,
    r.is_required,
    d.id as document_id,
    d.status,
    d.original_filename,
    d.uploaded_at,
    d.rejection_reason
  from public.applicant_document_requirements r
  left join public.applicant_documents d
    on d.requirement_id = r.id
    and d.status <> 'superseded'
  where r.applicant_id = p_applicant_id
  order by r.document_type, d.uploaded_at;
end;
$$;

revoke all on function public.office_get_applicant_documents(uuid, public.branch_enum) from public;
revoke all on function public.office_get_applicant_documents(uuid, public.branch_enum) from anon;
revoke all on function public.office_get_applicant_documents(uuid, public.branch_enum) from authenticated;
grant execute on function public.office_get_applicant_documents(uuid, public.branch_enum) to service_role;

-- =======================================================================
-- 5) office_get_applicant_workflow — branch-checked existence.
-- =======================================================================
drop function public.office_get_applicant_workflow(uuid);

create function public.office_get_applicant_workflow(
  p_applicant_id uuid,
  p_office_branch public.branch_enum default null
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
  if p_office_branch is null then
    raise exception 'office branch is required' using errcode = 'P0004';
  end if;

  if not exists (
    select 1
    from public.applicants a
    join public.applicant_profiles p on p.applicant_id = a.id
    where a.id = p_applicant_id
      and p.branch = p_office_branch
  ) then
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

revoke all on function public.office_get_applicant_workflow(uuid, public.branch_enum) from public;
revoke all on function public.office_get_applicant_workflow(uuid, public.branch_enum) from anon;
revoke all on function public.office_get_applicant_workflow(uuid, public.branch_enum) from authenticated;
grant execute on function public.office_get_applicant_workflow(uuid, public.branch_enum) to service_role;

-- =======================================================================
-- 6) office_get_applicant_workflow_history — branch-checked existence.
-- =======================================================================
drop function public.office_get_applicant_workflow_history(uuid);

create function public.office_get_applicant_workflow_history(
  p_applicant_id uuid,
  p_office_branch public.branch_enum default null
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
  if p_office_branch is null then
    raise exception 'office branch is required' using errcode = 'P0004';
  end if;

  if not exists (
    select 1
    from public.applicants a
    join public.applicant_profiles p on p.applicant_id = a.id
    where a.id = p_applicant_id
      and p.branch = p_office_branch
  ) then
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

revoke all on function public.office_get_applicant_workflow_history(uuid, public.branch_enum) from public;
revoke all on function public.office_get_applicant_workflow_history(uuid, public.branch_enum) from anon;
revoke all on function public.office_get_applicant_workflow_history(uuid, public.branch_enum) from authenticated;
grant execute on function public.office_get_applicant_workflow_history(uuid, public.branch_enum) to service_role;

-- =======================================================================
-- 7) office_transition_applicant_workflow — branch-checked mutation.
-- =======================================================================
drop function public.office_transition_applicant_workflow(uuid, text, uuid, text);

create function public.office_transition_applicant_workflow(
  p_applicant_id uuid,
  p_target_status text,
  p_office_user_id uuid,
  p_clarification_reason text default null,
  p_office_branch public.branch_enum default null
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
  if p_office_branch is null then
    raise exception 'office branch is required' using errcode = 'P0004';
  end if;

  if p_target_status not in ('missing_info_requested', 'supplied', 'export_ready') then
    raise exception 'invalid target workflow status' using errcode = 'P0004';
  end if;
  v_target := p_target_status::public.office_workflow_status_enum;

  select a.status into v_applicant_status
  from public.applicants a
  join public.applicant_profiles p on p.applicant_id = a.id
  where a.id = p_applicant_id
    and p.branch = p_office_branch;

  if not found then
    raise exception 'applicant not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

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
    (v_current = 'new' and v_target = 'missing_info_requested')
    or (v_current = 'new' and v_target = 'export_ready')
    or (v_current = 'missing_info_requested' and v_target = 'supplied')
    or (v_current = 'supplied' and v_target = 'missing_info_requested')
    or (v_current = 'supplied' and v_target = 'export_ready');

  if not v_allowed then
    raise exception 'transition from % to % is not allowed', v_current, v_target
      using errcode = 'P0003';
  end if;

  if v_target = 'missing_info_requested' then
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

revoke all on function public.office_transition_applicant_workflow(uuid, text, uuid, text, public.branch_enum) from public;
revoke all on function public.office_transition_applicant_workflow(uuid, text, uuid, text, public.branch_enum) from anon;
revoke all on function public.office_transition_applicant_workflow(uuid, text, uuid, text, public.branch_enum) from authenticated;
grant execute on function public.office_transition_applicant_workflow(uuid, text, uuid, text, public.branch_enum) to service_role;

-- =======================================================================
-- 8) office_verify_applicant_document — branch-checked mutation.
-- =======================================================================
drop function public.office_verify_applicant_document(uuid, uuid, uuid);

create function public.office_verify_applicant_document(
  p_applicant_id uuid,
  p_document_id uuid,
  p_office_user_id uuid,
  p_office_branch public.branch_enum default null
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_status public.document_status_enum;
begin
  if p_office_branch is null then
    raise exception 'office branch is required' using errcode = 'P0004';
  end if;

  -- Filtering by id, applicant_id, and branch in the same query means a
  -- document that exists but belongs to another applicant (or another
  -- branch) is indistinguishable from one that doesn't exist at all —
  -- same ownership-oracle avoidance already used throughout this
  -- project (see lib/applicants/document-service.ts's
  -- loadOwnedDocumentRow).
  select d.status into v_status
  from public.applicant_documents d
  join public.applicant_profiles p on p.applicant_id = d.applicant_id
  where d.id = p_document_id
    and d.applicant_id = p_applicant_id
    and p.branch = p_office_branch;

  if not found then
    raise exception 'document not found for %', p_document_id
      using errcode = 'P0002';
  end if;

  if v_status <> 'uploaded' then
    raise exception 'document is not in a reviewable state'
      using errcode = 'P0003';
  end if;

  update public.applicant_documents
  set
    status = 'verified',
    verified_at = now(),
    reviewed_by = p_office_user_id
  where id = p_document_id;

  return p_document_id;
end;
$$;

revoke all on function public.office_verify_applicant_document(uuid, uuid, uuid, public.branch_enum) from public;
revoke all on function public.office_verify_applicant_document(uuid, uuid, uuid, public.branch_enum) from anon;
revoke all on function public.office_verify_applicant_document(uuid, uuid, uuid, public.branch_enum) from authenticated;
grant execute on function public.office_verify_applicant_document(uuid, uuid, uuid, public.branch_enum) to service_role;

-- =======================================================================
-- 9) office_reject_applicant_document — branch-checked mutation.
-- =======================================================================
drop function public.office_reject_applicant_document(uuid, uuid, uuid, text);

create function public.office_reject_applicant_document(
  p_applicant_id uuid,
  p_document_id uuid,
  p_office_user_id uuid,
  p_rejection_reason text,
  p_office_branch public.branch_enum default null
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_status public.document_status_enum;
  v_trimmed_reason text;
begin
  if p_office_branch is null then
    raise exception 'office branch is required' using errcode = 'P0004';
  end if;

  select d.status into v_status
  from public.applicant_documents d
  join public.applicant_profiles p on p.applicant_id = d.applicant_id
  where d.id = p_document_id
    and d.applicant_id = p_applicant_id
    and p.branch = p_office_branch;

  if not found then
    raise exception 'document not found for %', p_document_id
      using errcode = 'P0002';
  end if;

  if v_status <> 'uploaded' then
    raise exception 'document is not in a reviewable state'
      using errcode = 'P0003';
  end if;

  v_trimmed_reason := btrim(p_rejection_reason);
  if v_trimmed_reason is null or v_trimmed_reason = '' then
    raise exception 'rejection reason is required'
      using errcode = 'P0004';
  end if;

  if char_length(v_trimmed_reason) > 1000 then
    raise exception 'rejection reason is too long'
      using errcode = 'P0004';
  end if;

  update public.applicant_documents
  set
    status = 'rejected',
    rejected_at = now(),
    rejection_reason = v_trimmed_reason,
    rejected_by = p_office_user_id
  where id = p_document_id;

  return p_document_id;
end;
$$;

revoke all on function public.office_reject_applicant_document(uuid, uuid, uuid, text, public.branch_enum) from public;
revoke all on function public.office_reject_applicant_document(uuid, uuid, uuid, text, public.branch_enum) from anon;
revoke all on function public.office_reject_applicant_document(uuid, uuid, uuid, text, public.branch_enum) from authenticated;
grant execute on function public.office_reject_applicant_document(uuid, uuid, uuid, text, public.branch_enum) to service_role;

-- =======================================================================
-- 10) office_get_applicant_document_history — branch-checked existence.
-- =======================================================================
drop function public.office_get_applicant_document_history(uuid);

create function public.office_get_applicant_document_history(
  p_applicant_id uuid,
  p_office_branch public.branch_enum default null
)
returns table (
  document_id uuid,
  requirement_id uuid,
  document_type text,
  status public.document_status_enum,
  original_filename text,
  uploaded_at timestamptz,
  verified_at timestamptz,
  rejected_at timestamptz,
  rejection_reason text
)
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_office_branch is null then
    raise exception 'office branch is required' using errcode = 'P0004';
  end if;

  if not exists (
    select 1
    from public.applicants a
    join public.applicant_profiles p on p.applicant_id = a.id
    where a.id = p_applicant_id
      and p.branch = p_office_branch
  ) then
    raise exception 'applicant not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  return query
  select
    d.id as document_id,
    d.requirement_id,
    d.document_type,
    d.status,
    d.original_filename,
    d.uploaded_at,
    d.verified_at,
    d.rejected_at,
    d.rejection_reason
  from public.applicant_documents d
  where d.applicant_id = p_applicant_id
    and d.status = 'superseded'
  order by d.document_type, d.uploaded_at;
end;
$$;

revoke all on function public.office_get_applicant_document_history(uuid, public.branch_enum) from public;
revoke all on function public.office_get_applicant_document_history(uuid, public.branch_enum) from anon;
revoke all on function public.office_get_applicant_document_history(uuid, public.branch_enum) from authenticated;
grant execute on function public.office_get_applicant_document_history(uuid, public.branch_enum) to service_role;

-- =======================================================================
-- 11) office_get_applicant_document_reminders — branch-checked existence.
-- =======================================================================
drop function public.office_get_applicant_document_reminders(uuid);

create function public.office_get_applicant_document_reminders(
  p_applicant_id uuid,
  p_office_branch public.branch_enum default null
)
returns table (
  reminder_id uuid,
  reminder_type text,
  status text,
  sent_by_name text,
  recipient_email text,
  missing_document_types text[],
  created_at timestamptz,
  sent_at timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_office_branch is null then
    raise exception 'office branch is required' using errcode = 'P0004';
  end if;

  if not exists (
    select 1
    from public.applicants a
    join public.applicant_profiles p on p.applicant_id = a.id
    where a.id = p_applicant_id
      and p.branch = p_office_branch
  ) then
    raise exception 'applicant not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  return query
  select
    r.id as reminder_id,
    r.reminder_type,
    r.status,
    u.full_name as sent_by_name,
    r.recipient_email,
    r.missing_document_types,
    r.created_at,
    r.sent_at
  from public.applicant_document_reminders r
  left join public.office_users u on u.id = r.sent_by
  where r.applicant_id = p_applicant_id
  order by r.created_at desc, r.id desc;
end;
$$;

revoke all on function public.office_get_applicant_document_reminders(uuid, public.branch_enum) from public;
revoke all on function public.office_get_applicant_document_reminders(uuid, public.branch_enum) from anon;
revoke all on function public.office_get_applicant_document_reminders(uuid, public.branch_enum) from authenticated;
grant execute on function public.office_get_applicant_document_reminders(uuid, public.branch_enum) to service_role;

-- =======================================================================
-- 12) office_list_document_reminder_history — branch-filtered global list.
-- =======================================================================
drop function public.office_list_document_reminder_history(integer, integer);

create function public.office_list_document_reminder_history(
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
as $$
declare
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

  v_offset := (p_page - 1) * p_page_size;

  return query
  with counted as (
    select count(*) as row_count
    from public.applicant_document_reminders r
    join public.applicant_profiles p on p.applicant_id = r.applicant_id
    where p.branch = p_office_branch
  ),
  paged as (
    select
      r.id as reminder_id,
      r.applicant_id,
      p.first_name,
      p.last_name,
      r.reminder_type,
      r.status,
      r.recipient_email,
      r.missing_document_types,
      u.full_name as sent_by_name,
      r.created_at,
      r.sent_at
    from public.applicant_document_reminders r
    join public.applicant_profiles p on p.applicant_id = r.applicant_id
    left join public.office_users u on u.id = r.sent_by
    where p.branch = p_office_branch
    order by r.created_at desc, r.id desc
    limit p_page_size
    offset v_offset
  )
  select
    coalesce((select jsonb_agg(row_to_json(paged)) from paged), '[]'::jsonb) as items,
    (select row_count from counted) as total_count;
end;
$$;

revoke all on function public.office_list_document_reminder_history(integer, integer, public.branch_enum) from public;
revoke all on function public.office_list_document_reminder_history(integer, integer, public.branch_enum) from anon;
revoke all on function public.office_list_document_reminder_history(integer, integer, public.branch_enum) from authenticated;
grant execute on function public.office_list_document_reminder_history(integer, integer, public.branch_enum) to service_role;

-- =======================================================================
-- 13) office_record_document_reminder — branch-checked mutation.
-- =======================================================================
drop function public.office_record_document_reminder(uuid, uuid, text, text, text[], uuid);

create function public.office_record_document_reminder(
  p_applicant_id uuid,
  p_sent_by uuid,
  p_reminder_type text,
  p_recipient_email text,
  p_missing_document_types text[],
  p_recovery_token_id uuid,
  p_office_branch public.branch_enum default null
)
returns table (
  reminder_id uuid,
  sent_at timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_trimmed_email text;
  v_new_id uuid;
  v_sent_at timestamptz;
begin
  if p_office_branch is null then
    raise exception 'office branch is required' using errcode = 'P0004';
  end if;

  if p_reminder_type <> 'office_missing_documents_request' then
    raise exception 'invalid reminder type'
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

  if not exists (
    select 1
    from public.applicants a
    join public.applicant_profiles p on p.applicant_id = a.id
    where a.id = p_applicant_id
      and p.branch = p_office_branch
  ) then
    raise exception 'applicant not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  insert into public.applicant_document_reminders (
    applicant_id, sent_by, reminder_type, status, recipient_email,
    missing_document_types, recovery_token_id, sent_at
  )
  values (
    p_applicant_id, p_sent_by, p_reminder_type, 'sent', v_trimmed_email,
    p_missing_document_types, p_recovery_token_id, now()
  )
  returning id, applicant_document_reminders.sent_at into v_new_id, v_sent_at;

  reminder_id := v_new_id;
  sent_at := v_sent_at;
  return next;
end;
$$;

revoke all on function public.office_record_document_reminder(uuid, uuid, text, text, text[], uuid, public.branch_enum) from public;
revoke all on function public.office_record_document_reminder(uuid, uuid, text, text, text[], uuid, public.branch_enum) from anon;
revoke all on function public.office_record_document_reminder(uuid, uuid, text, text, text[], uuid, public.branch_enum) from authenticated;
grant execute on function public.office_record_document_reminder(uuid, uuid, text, text, text[], uuid, public.branch_enum) to service_role;

-- =======================================================================
-- 14) office_get_applicant_export_history — branch-checked existence.
-- =======================================================================
drop function public.office_get_applicant_export_history(uuid);

create function public.office_get_applicant_export_history(
  p_applicant_id uuid,
  p_office_branch public.branch_enum default null
)
returns table (
  export_id uuid,
  generated_at timestamptz,
  generated_filename text,
  export_version integer,
  generated_by_name text
)
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_office_branch is null then
    raise exception 'office branch is required' using errcode = 'P0004';
  end if;

  if not exists (
    select 1
    from public.applicants a
    join public.applicant_profiles p on p.applicant_id = a.id
    where a.id = p_applicant_id
      and p.branch = p_office_branch
  ) then
    raise exception 'applicant not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  return query
  select
    h.id as export_id,
    h.generated_at,
    h.generated_filename,
    h.export_version,
    u.full_name as generated_by_name
  from public.applicant_export_history h
  left join public.office_users u on u.id = h.generated_by
  where h.applicant_id = p_applicant_id
  order by h.generated_at desc, h.export_version desc;
end;
$$;

revoke all on function public.office_get_applicant_export_history(uuid, public.branch_enum) from public;
revoke all on function public.office_get_applicant_export_history(uuid, public.branch_enum) from anon;
revoke all on function public.office_get_applicant_export_history(uuid, public.branch_enum) from authenticated;
grant execute on function public.office_get_applicant_export_history(uuid, public.branch_enum) to service_role;

-- =======================================================================
-- 15) office_record_applicant_export — branch-checked mutation.
-- =======================================================================
drop function public.office_record_applicant_export(uuid, uuid, text);

create function public.office_record_applicant_export(
  p_applicant_id uuid,
  p_office_user_id uuid,
  p_generated_filename text,
  p_office_branch public.branch_enum default null
)
returns table (
  export_version integer,
  generated_at timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_status public.office_workflow_status_enum;
  v_trimmed_filename text;
  v_next_version integer;
  v_generated_at timestamptz;
begin
  if p_office_branch is null then
    raise exception 'office branch is required' using errcode = 'P0004';
  end if;

  v_trimmed_filename := btrim(p_generated_filename);
  if v_trimmed_filename is null or v_trimmed_filename = '' then
    raise exception 'generated filename is required' using errcode = 'P0004';
  end if;
  if char_length(v_trimmed_filename) > 255 then
    raise exception 'generated filename is too long' using errcode = 'P0004';
  end if;

  select w.status into v_status
  from public.applicant_office_workflow w
  join public.applicant_profiles p on p.applicant_id = w.applicant_id
  where w.applicant_id = p_applicant_id
    and p.branch = p_office_branch
  for update of w;

  if not found then
    raise exception 'workflow not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  if v_status not in ('export_ready', 'exported') then
    raise exception 'applicant is not export-ready'
      using errcode = 'P0003';
  end if;

  select coalesce(max(h.export_version), 0) + 1 into v_next_version
  from public.applicant_export_history h
  where h.applicant_id = p_applicant_id;

  insert into public.applicant_export_history
    (applicant_id, generated_by, generated_filename, export_version)
  values
    (p_applicant_id, p_office_user_id, v_trimmed_filename, v_next_version)
  returning applicant_export_history.generated_at into v_generated_at;

  -- Only a genuine export_ready -> exported transition performs the
  -- update and logs an event — a repeat export against an
  -- already-exported row is a no-op transition (same "no self-edge"
  -- convention as office_transition_applicant_workflow's own matrix).
  if v_status = 'export_ready' then
    update public.applicant_office_workflow
    set status = 'exported', last_changed_by = p_office_user_id
    where applicant_id = p_applicant_id;

    insert into public.applicant_workflow_events (applicant_id, from_status, to_status, changed_by, reason)
    values (p_applicant_id, 'export_ready', 'exported', p_office_user_id, null);
  end if;

  return query select v_next_version, v_generated_at;
end;
$$;

revoke all on function public.office_record_applicant_export(uuid, uuid, text, public.branch_enum) from public;
revoke all on function public.office_record_applicant_export(uuid, uuid, text, public.branch_enum) from anon;
revoke all on function public.office_record_applicant_export(uuid, uuid, text, public.branch_enum) from authenticated;
grant execute on function public.office_record_applicant_export(uuid, uuid, text, public.branch_enum) to service_role;

-- =======================================================================
-- 16) office_record_batch_applicant_export — forwards branch to the
--     per-applicant RPC it loops over; no independent check of its own
--     needed since office_record_applicant_export (above) now enforces
--     it once per applicant inside the same transaction — a single
--     wrong-branch id in the batch raises P0002 mid-loop and rolls back
--     every row this call already inserted, exactly like a stale
--     'export_ready' status already does today.
-- =======================================================================
drop function public.office_record_batch_applicant_export(uuid[], uuid, text);

create function public.office_record_batch_applicant_export(
  p_applicant_ids uuid[],
  p_office_user_id uuid,
  p_generated_filename text,
  p_office_branch public.branch_enum default null
)
returns table (
  applicant_id uuid,
  export_version integer,
  generated_at timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_total_count integer;
  v_distinct_count integer;
  v_sorted_ids uuid[];
  v_id uuid;
  v_version integer;
  v_generated_at timestamptz;
begin
  if p_office_branch is null then
    raise exception 'office branch is required' using errcode = 'P0004';
  end if;

  if p_applicant_ids is null or array_length(p_applicant_ids, 1) is null then
    raise exception 'applicant id list is required' using errcode = 'P0004';
  end if;

  if exists (select 1 from unnest(p_applicant_ids) as x where x is null) then
    raise exception 'applicant id list must not contain null values' using errcode = 'P0004';
  end if;

  select count(x), count(distinct x), array_agg(x order by x)
    into v_total_count, v_distinct_count, v_sorted_ids
  from unnest(p_applicant_ids) as x;

  if v_distinct_count <> v_total_count then
    raise exception 'applicant id list must not contain duplicates' using errcode = 'P0004';
  end if;

  foreach v_id in array v_sorted_ids
  loop
    select r.export_version, r.generated_at
      into v_version, v_generated_at
    from public.office_record_applicant_export(v_id, p_office_user_id, p_generated_filename, p_office_branch) r;

    applicant_id := v_id;
    export_version := v_version;
    generated_at := v_generated_at;
    return next;
  end loop;

  return;
end;
$$;

revoke all on function public.office_record_batch_applicant_export(uuid[], uuid, text, public.branch_enum) from public;
revoke all on function public.office_record_batch_applicant_export(uuid[], uuid, text, public.branch_enum) from anon;
revoke all on function public.office_record_batch_applicant_export(uuid[], uuid, text, public.branch_enum) from authenticated;
grant execute on function public.office_record_batch_applicant_export(uuid[], uuid, text, public.branch_enum) to service_role;

-- =======================================================================
-- 17) office_list_export_history — branch-filtered global list.
-- =======================================================================
drop function public.office_list_export_history(integer, integer);

create function public.office_list_export_history(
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
as $$
declare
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

  v_offset := (p_page - 1) * p_page_size;

  return query
  with counted as (
    select count(*) as row_count
    from public.applicant_export_history h
    join public.applicant_profiles p on p.applicant_id = h.applicant_id
    where p.branch = p_office_branch
  ),
  paged as (
    select
      h.id as export_id,
      h.applicant_id,
      p.first_name,
      p.last_name,
      h.generated_at,
      h.generated_filename,
      h.export_version,
      u.full_name as generated_by_name
    from public.applicant_export_history h
    join public.applicant_profiles p on p.applicant_id = h.applicant_id
    left join public.office_users u on u.id = h.generated_by
    where p.branch = p_office_branch
    -- Same tiebreaker shape as office_list_applicants: generated_at can
    -- collide across an entire batch (every row in one batch call
    -- shares the same now() — see the batch RPC's own comment), and
    -- export_version is only unique per applicant, not globally, so
    -- export_id is the unconditional final tiebreaker that actually
    -- guarantees stable, gap-free pagination.
    order by h.generated_at desc, h.export_version desc, h.id desc
    limit p_page_size
    offset v_offset
  )
  select
    coalesce((select jsonb_agg(row_to_json(paged)) from paged), '[]'::jsonb) as items,
    (select row_count from counted) as total_count;
end;
$$;

revoke all on function public.office_list_export_history(integer, integer, public.branch_enum) from public;
revoke all on function public.office_list_export_history(integer, integer, public.branch_enum) from anon;
revoke all on function public.office_list_export_history(integer, integer, public.branch_enum) from authenticated;
grant execute on function public.office_list_export_history(integer, integer, public.branch_enum) to service_role;
