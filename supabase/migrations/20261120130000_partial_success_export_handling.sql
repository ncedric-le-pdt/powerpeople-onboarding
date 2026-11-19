-- TASK3 follow-up: handle partial_success export attempts consistently.
--
-- Semantics (from the export itself, 20261006090000_zvoove_incremental_export.sql): a FULL-scope attempt
-- finalized 'partial_success' means the applicant/profile transfer reached zvoove (the workflow becomes
-- 'exported') but at least one eligible document failed or needs reconciliation. A later documents_only
-- attempt finalized 'success' means every document it looked at is exported.
--
-- Rule added here (additive; no attempt row is rewritten):
--   * A partial_success attempt P is UNRESOLVED unless one of these provably settles it, for the same applicant
--     and the SAME export context (resolved_resource_type and resolved_zvoove_resource_id equal and known; an
--     unknown context never matches, so the rule fails closed):
--       (a) a later FULL-scope attempt finalized success / already_current (a full success is only reported when
--           every eligible document also settled), or
--       (b) a later documents_only attempt finalized success AND P left at least one outstanding document
--           (a failed / reconciliation_required row in applicant_zvoove_document_exports linked to P) AND every
--           outstanding document is now settled: the latest row for that document identity (applicant document
--           or receipt) and target is 'success', or a failed row that Office reconciled manually
--           (reconciliation_resolved_at). If P has no outstanding document row, or any one is still open, a
--           documents_only success is not proof and does not clear the blocker.
--   * An unresolved partial_success is an archive blocker and, like pending / verification_failed, counts as
--     an unresolved export for the operational outcomes ("Nicht angetreten", "Manuell erledigt"):
--     internal_applicant_export_state.in_flight is true.
--   * A full-scope partial_success counts as "exported" (the applicant reached zvoove), so "Manuell erledigt"
--     is no longer offered for an applicant whose only attempt is a partial_success.
--   * "Zuletzt exportiert" and the automatic archive keep counting only success / already_current as the
--     export completion (documents_only successes included, unchanged) but skip an applicant whose export is
--     unresolved, so the dashboard and the archive stay consistent.
--   * failed, pending and verification_failed keep their existing rules, unchanged.

create function public.internal_applicant_has_unresolved_partial_export(p_applicant_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.applicant_zvoove_export_attempts p
    where p.applicant_id = p_applicant_id
      and p.status = 'partial_success'
      and not (
        -- (a) a later full-scope success / already_current for the same export context
        exists (
          select 1 from public.applicant_zvoove_export_attempts y
          where y.applicant_id = p.applicant_id
            and y.scope = 'full'
            and y.status in ('success', 'already_current')
            and y.created_at > p.created_at
            and y.resolved_resource_type = p.resolved_resource_type
            and y.resolved_zvoove_resource_id = p.resolved_zvoove_resource_id
        )
        or (
          -- (b) a later documents_only success that provably settles every outstanding document of p
          exists (
            select 1 from public.applicant_zvoove_export_attempts y
            where y.applicant_id = p.applicant_id
              and y.scope = 'documents_only'
              and y.status = 'success'
              and y.created_at > p.created_at
              and y.resolved_resource_type = p.resolved_resource_type
              and y.resolved_zvoove_resource_id = p.resolved_zvoove_resource_id
          )
          and exists (
            select 1 from public.applicant_zvoove_document_exports o
            where o.export_attempt_id = p.id and o.status in ('failed', 'reconciliation_required')
          )
          and not exists (
            select 1 from public.applicant_zvoove_document_exports o
            where o.export_attempt_id = p.id
              and o.status in ('failed', 'reconciliation_required')
              and not exists (
                select 1
                from (
                  select l.status, l.reconciliation_resolved_at
                  from public.applicant_zvoove_document_exports l
                  where l.applicant_document_id is not distinct from o.applicant_document_id
                    and l.submission_receipt_id is not distinct from o.submission_receipt_id
                    and l.resolved_resource_type = o.resolved_resource_type
                    and l.resolved_resource_id = o.resolved_resource_id
                    and l.created_at >= o.created_at
                  order by l.created_at desc, l.id desc
                  limit 1
                ) lat
                where lat.status = 'success'
                   or (lat.status = 'failed' and lat.reconciliation_resolved_at is not null)
              )
          )
        )
      )
  );
$$;

revoke all on function public.internal_applicant_has_unresolved_partial_export(uuid) from public, anon, authenticated, service_role;

-- internal_applicant_export_state (same signature and shape)
CREATE OR REPLACE FUNCTION public.internal_applicant_export_state(p_applicant_id uuid)
 RETURNS TABLE(exported boolean, in_flight boolean)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select
    (
      exists (
        select 1 from public.applicant_zvoove_export_attempts x
        where x.applicant_id = p_applicant_id and x.status in ('success', 'already_current')
      )
      -- the applicant/profile transfer of a full-scope partial_success reached zvoove
      -- (the workflow is 'exported'), only documents are unresolved
      or exists (
        select 1 from public.applicant_zvoove_export_attempts x
        where x.applicant_id = p_applicant_id and x.status = 'partial_success' and x.scope = 'full'
      )
    ),
    (
      exists (
        select 1 from public.applicant_zvoove_export_attempts x
        where x.applicant_id = p_applicant_id and x.status = 'pending'
      )
      or exists (
        select 1 from public.applicant_zvoove_export_attempts x
        where x.applicant_id = p_applicant_id
          and x.status = 'verification_failed'
          and not exists (
            select 1 from public.applicant_zvoove_export_attempts y
            where y.applicant_id = p_applicant_id
              and y.status in ('success', 'already_current')
              and y.created_at > x.created_at
          )
      )
      or public.internal_applicant_has_unresolved_partial_export(p_applicant_id)
    );
$function$;

-- office_get_dashboard_summary (same signature)
CREATE OR REPLACE FUNCTION public.office_get_dashboard_summary(p_office_branch branch_enum DEFAULT NULL::branch_enum)
 RETURNS TABLE(count_new bigint, count_missing_info_requested bigint, count_supplied bigint, count_export_ready bigint, recently_submitted jsonb, export_ready_applicants jsonb, exported_applicants jsonb)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
      and not exists (select 1 from public.applicant_archives ar where ar.applicant_id = a.id)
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
      and not exists (select 1 from public.applicant_archives ar where ar.applicant_id = a.id)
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
      and not exists (select 1 from public.applicant_archives ar where ar.applicant_id = a.id)
      and p.branch = p_office_branch
    order by w.updated_at desc
  ),
  exported as (
    -- "Zuletzt exportiert": at most six applicants, newest successful DIRECT
    -- zvoove export first. The completion timestamp is the attempt's own
    -- resolved_at (set when the attempt is finalized as success /
    -- already_current); pending, failed and uncertain (verification_failed)
    -- attempts never count. One entry per applicant (latest success). An applicant whose
    -- latest document transfer ended partial_success (unresolved) is not listed until a
    -- later success / already_current resolves it.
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
      and not exists (select 1 from public.applicant_archives ar where ar.applicant_id = a.id)
      and not public.internal_applicant_has_unresolved_partial_export(x.applicant_id)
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
$function$;

-- internal_applicants_due_for_auto_archive (same signature)
CREATE OR REPLACE FUNCTION public.internal_applicants_due_for_auto_archive(p_now timestamp with time zone, p_days integer, p_applicant_ids uuid[] DEFAULT NULL::uuid[])
 RETURNS TABLE(applicant_id uuid, export_completed_at timestamp with time zone)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select a.id, x.completed_at
  from public.applicants a
  cross join lateral (
    select max(t.resolved_at) as completed_at
    from public.applicant_zvoove_export_attempts t
    where t.applicant_id = a.id
      and t.status in ('success', 'already_current')
      and t.resolved_at is not null
  ) x
  where x.completed_at is not null
    and (p_applicant_ids is null or a.id = any(p_applicant_ids))
    and not exists (select 1 from public.applicant_archives ar where ar.applicant_id = a.id)
    and not public.internal_applicant_has_unresolved_partial_export(a.id)
    and (x.completed_at at time zone 'Europe/Berlin')::date + p_days <= (p_now at time zone 'Europe/Berlin')::date
    and not exists (
      select 1 from public.applicant_archive_events e
      where e.applicant_id = a.id
        and e.event_type = 'restored'
        and (e.created_at at time zone 'Europe/Berlin')::date + p_days > (p_now at time zone 'Europe/Berlin')::date
    )
  order by x.completed_at, a.id;
$function$;
