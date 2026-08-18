-- Applicant/Office UX refinement — Change 6: remove Fortschritt
-- (progress_percentage) entirely.
--
-- Dependency analysis (per the ticket's own "trace every reference
-- before dropping, don't remove a DB column merely because a table
-- no longer displays it" instruction):
--   - applicants.progress_percentage (smallint, not null, default 0,
--     added 20260728113200_add_applicant_session_metadata.sql) is
--     never written by any RPC or application code anywhere in this
--     repository — grepping every migration for an UPDATE/INSERT
--     touching this column returns nothing beyond its own column
--     definition and default. Every applicant row's value is, and has
--     always been, the literal default 0.
--   - The applicant-facing onboarding flow (app/onboarding,
--     lib/applicants/*) never reads or references it at all.
--   - The only three consumers of the current value are all
--     Office-only, all read-only: office_list_applicants (embedded in
--     each list item's jsonb), office_get_applicant_detail (its own
--     named return column), and the Office UI that renders them
--     (applicant-table.tsx's "Fortschritt" column,
--     applicant-detail-header.tsx's progress line via formatProgress).
--     office_get_dashboard_summary never referenced it.
--   - No test, migration, or business rule anywhere depends on its
--     value being anything other than the constant 0 it has always
--     been.
-- Conclusion: genuinely obsolete globally, not merely unused by one
-- feature — safe to remove the column itself, not just its Office UI
-- rendering.
--
-- Order: every function that selects progress_percentage is updated
-- first (to stop referencing it), then the column and its CHECK
-- constraint are dropped. Postgres does not track a PL/pgSQL
-- function's internal column references as a dependency the way it
-- does for a view, so this order isn't strictly required for the DROP
-- COLUMN itself to succeed — but it's what a live, freshly-migrated
-- database in a running system would need for zero downtime, and it's
-- the correct thing to do regardless of any single-transaction
-- migration's own atomicity.

-- ---------------------------------------------------------------------
-- 1) office_list_applicants — progress_percentage was embedded in each
--    list item's jsonb blob (via `select * from filtered`), not a named
--    return column, so removing it from the CTE's own column list is
--    not a signature/return-type change — `create or replace`, not
--    drop+create. Every other column/behavior is unchanged from
--    20260818100000.
-- ---------------------------------------------------------------------
create or replace function public.office_list_applicants(
  p_search text default null,
  p_status public.applicant_status_enum default null,
  p_current_status public.current_status_enum default null,
  p_page integer default 1,
  p_page_size integer default 25,
  p_sort_by text default 'last_activity',
  p_sort_dir text default 'desc',
  p_workflow_status text default null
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
  v_sort_dir text;
  v_offset integer;
  v_workflow_status public.office_workflow_status_enum;
begin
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
    if p_workflow_status not in ('new', 'missing_info_requested', 'supplied', 'export_ready') then
      raise exception 'unsupported workflow_status value' using errcode = 'P0004';
    end if;
    v_workflow_status := p_workflow_status::public.office_workflow_status_enum;
  end if;

  v_search := nullif(btrim(p_search), '');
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
      (
        (p_status is not null and a.status = p_status)
        or (p_status is null and a.status <> 'archived')
      )
      and (
        v_search is null
        or p.first_name ilike '%' || v_search || '%'
        or p.last_name ilike '%' || v_search || '%'
        or a.email ilike '%' || v_search || '%'
      )
      and (p_current_status is null or p.current_status = p_current_status)
      and (v_workflow_status is null or w.status = v_workflow_status)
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
  text, public.applicant_status_enum, public.current_status_enum, integer, integer, text, text, text
) from public;
revoke all on function public.office_list_applicants(
  text, public.applicant_status_enum, public.current_status_enum, integer, integer, text, text, text
) from anon;
revoke all on function public.office_list_applicants(
  text, public.applicant_status_enum, public.current_status_enum, integer, integer, text, text, text
) from authenticated;
grant execute on function public.office_list_applicants(
  text, public.applicant_status_enum, public.current_status_enum, integer, integer, text, text, text
) to service_role;

-- ---------------------------------------------------------------------
-- 2) office_get_applicant_detail — progress_percentage is a named
--    return-table column here, so removing it is a return-type change
--    and requires drop+create, not create or replace. Every other
--    column/behavior is preserved byte-for-byte from 20260818090000.
-- ---------------------------------------------------------------------
drop function public.office_get_applicant_detail(uuid);

create function public.office_get_applicant_detail(
  p_applicant_id uuid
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
  if not exists (
    select 1
    from public.applicants a
    join public.applicant_profiles p on p.applicant_id = a.id
    where a.id = p_applicant_id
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

revoke all on function public.office_get_applicant_detail(uuid) from public;
revoke all on function public.office_get_applicant_detail(uuid) from anon;
revoke all on function public.office_get_applicant_detail(uuid) from authenticated;
grant execute on function public.office_get_applicant_detail(uuid) to service_role;

-- ---------------------------------------------------------------------
-- 3) Drop the column and its CHECK constraint. The constraint is
--    dropped automatically with the column, but is listed explicitly
--    here for the same reason every other migration in this project
--    documents its drops explicitly rather than relying on implicit
--    cascade behavior.
-- ---------------------------------------------------------------------
alter table public.applicants
  drop constraint applicants_progress_percentage_check;

alter table public.applicants
  drop column progress_percentage;
