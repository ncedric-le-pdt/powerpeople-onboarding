-- TASK3-PR2: dashboard "Zuletzt exportiert".
--
-- Replaces the unlimited "Exportiert" list (workflow status 'exported', sorted by
-- the workflow row's updated_at, which is not an export-completion time) with
-- the six most recent applicants by authoritative successful direct zvoove
-- export completion (applicant_zvoove_export_attempts.resolved_at).
-- Filtering and limiting happen in SQL, after branch scoping. Signature and
-- return shape are unchanged; only the exported_applicants list changes.
-- Nothing is archived or deleted by leaving this list.

create or replace function public.office_get_dashboard_summary(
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
      and not exists (select 1 from public.applicant_operational_outcomes oo where oo.applicant_id = a.id)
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
      and not exists (select 1 from public.applicant_operational_outcomes oo where oo.applicant_id = a.id)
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
      and not exists (select 1 from public.applicant_operational_outcomes oo where oo.applicant_id = a.id)
      and p.branch = p_office_branch
    order by w.updated_at desc
  ),
  exported as (
    -- "Zuletzt exportiert": at most six applicants, newest successful DIRECT
    -- zvoove export first. The completion timestamp is the attempt's own
    -- resolved_at (set when the attempt is finalized as success /
    -- already_current); pending, failed and uncertain (verification_failed)
    -- attempts never count. One entry per applicant (latest success).
    -- Applicants with an operational outcome are excluded like everywhere
    -- else in the active views; older exports stay in the export history
    -- and the applicant list.
    select
      x.applicant_id,
      p.first_name,
      p.last_name,
      x.exported_at
    from (
      select t.applicant_id, max(t.resolved_at) as exported_at
      from public.applicant_zvoove_export_attempts t
      where t.status in ('success', 'already_current')
        and t.resolved_at is not null
      group by t.applicant_id
    ) x
    join public.applicants a on a.id = x.applicant_id
    join public.applicant_profiles p on p.applicant_id = x.applicant_id
    where a.status = 'submitted'
      and p.branch = p_office_branch
      and not exists (select 1 from public.applicant_operational_outcomes oo where oo.applicant_id = a.id)
    order by x.exported_at desc, x.applicant_id
    limit 6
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
