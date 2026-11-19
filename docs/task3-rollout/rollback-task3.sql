-- TASK3 rollback (functions and guards only).
-- Run with: psql -1 -v ON_ERROR_STOP=1 -v confirm_task3_rollback=1 -f rollback-task3.sql
--
-- Restores the exact function bodies that were in production BEFORE the TASK3 migrations
-- (verified identical to the repository state without TASK3 by a read-only md5 comparison of
-- every public function, table signature and trigger on 2026-11-18) and removes the TASK3 guards
-- and functions. It deliberately KEEPS the TASK3 tables (applicant_operational_outcomes,
-- applicant_operational_events, applicant_archives, applicant_archive_events,
-- applicant_lifecycle_settings, applicant_lifecycle_job_runs): they hold business decisions and
-- audit history. Dropping them is a separate, explicitly approved step (see the rollout doc).
--
-- Order matters: first stop the timer and set auto_archive_enabled = 'false' (see the doc).

-- SAFETY: this is a manual, psql-only script.
--   * It lives in docs/, never in supabase/migrations, so no migration runner, seed or CI job picks it up.
--   * It uses psql meta-commands, so any other executor fails to parse it instead of running it.
--   * It does nothing unless you explicitly pass  -v confirm_task3_rollback=1
--   * It refuses to run while the automatic archive is enabled.
--   * It never drops a TASK3 table and never deletes or updates data.
-- Tested only on a scratch database (never on production); see docs/task3-rollout/README.md.
\if :{?confirm_task3_rollback}
\else
  \echo 'Refusing to run: this rolls back TASK3 functions. Re-run with -v confirm_task3_rollback=1 if you really mean it.'
  \quit
\endif

do $guard$
begin
  if to_regclass('public.applicant_lifecycle_settings') is not null
     and exists (select 1 from public.applicant_lifecycle_settings where key = 'auto_archive_enabled' and value = 'true') then
    raise exception 'auto_archive_enabled is true: stop the timer and set it to false first';
  end if;
end
$guard$;

drop trigger if exists guard_zvoove_export_attempt_no_outcome on public.applicant_zvoove_export_attempts;
drop trigger if exists guard_export_history_no_outcome on public.applicant_export_history;
drop function if exists public.guard_applicant_operational_outcome_not_set();

drop function if exists public.internal_run_applicant_auto_archive(integer, timestamptz, uuid[]);
drop function if exists public.internal_applicants_due_for_auto_archive(timestamptz, integer, uuid[]);
drop function if exists public.office_list_archived_applicants(text, text, integer, integer, public.branch_enum);
drop function if exists public.office_get_archive_states(uuid[], public.branch_enum);
drop function if exists public.office_restore_applicant(uuid, uuid, public.branch_enum);
drop function if exists public.internal_archive_applicant(uuid, text, uuid);
drop function if exists public.office_get_applicant_operational_states(uuid[], public.branch_enum);
drop function if exists public.office_set_applicant_operational_outcome(uuid, text, text, uuid, public.branch_enum);
drop function if exists public.internal_applicant_export_state(uuid);
drop function if exists public.internal_applicant_has_unresolved_partial_export(uuid);

drop function if exists public.office_list_applicants(
  text, public.applicant_status_enum, public.current_status_enum, integer, integer, text, text, text[], public.branch_enum, text
);

-- office_list_applicants(text,applicant_status_enum,current_status_enum,integer,integer,text,text,text[],branch_enum)
CREATE OR REPLACE FUNCTION public.office_list_applicants(p_search text DEFAULT NULL::text, p_status applicant_status_enum DEFAULT NULL::applicant_status_enum, p_current_status current_status_enum DEFAULT NULL::current_status_enum, p_page integer DEFAULT 1, p_page_size integer DEFAULT 25, p_sort_by text DEFAULT 'last_activity'::text, p_sort_dir text DEFAULT 'desc'::text, p_workflow_status text[] DEFAULT NULL::text[], p_office_branch branch_enum DEFAULT NULL::branch_enum)
 RETURNS TABLE(items jsonb, total_count bigint)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
$function$

;

-- office_get_dashboard_summary(branch_enum)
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
$function$

;

-- office_get_document_update_queue(branch_enum)
CREATE OR REPLACE FUNCTION public.office_get_document_update_queue(p_office_branch branch_enum DEFAULT NULL::branch_enum)
 RETURNS TABLE(applicant_id uuid, first_name text, last_name text, needs_review boolean, notification_failed boolean, last_activity_at timestamp with time zone, documents jsonb, workflow_status text, information_responses jsonb)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
#variable_conflict use_column
begin
  if p_office_branch is null then
    raise exception 'office branch is required' using errcode = 'P0004';
  end if;

  return query
  with items as (
    select
      a.id as applicant_id,
      p.first_name,
      p.last_name,
      req.id as requirement_id,
      req.document_type,
      cur.status as cur_status,
      cur.uploaded_at as cur_uploaded_at,
      cur.rejected_at as cur_rejected_at,
      rq.created_at as request_at,
      rq.status as request_status,
      rq.last_attempt_at as request_attempt_at,
      pred.rejected_at as pred_rejected_at,
      public.internal_requirement_manually_closed(req.id) as manually_closed
    from public.applicants a
    join public.applicant_profiles p on p.applicant_id = a.id
    join public.applicant_document_requirements req on req.applicant_id = a.id
    left join lateral (
      select
        case when d.status = 'verified' and ck.decision = 'rejected' then 'rejected'::public.document_status_enum
             else d.status end as status,
        d.uploaded_at,
        case when d.status = 'verified' and ck.decision = 'rejected' then ck.checked_at
             else d.rejected_at end as rejected_at
      from public.applicant_documents d
      left join public.lohn_document_checks ck on ck.applicant_document_id = d.id
      where d.requirement_id = req.id
        and d.status in ('uploaded', 'rejected', 'verified')
      order by d.uploaded_at desc, d.created_at desc
      limit 1
    ) cur on true
    left join lateral (
      select r.created_at, r.status, r.last_attempt_at
      from public.applicant_document_reminders r
      where r.applicant_id = a.id
        and r.reminder_type = 'office_missing_documents_request'
        and req.document_type = any(r.missing_document_types)
      order by r.created_at desc
      limit 1
    ) rq on true
    left join lateral (
      select max(d.rejected_at) as rejected_at
      from public.applicant_documents d
      where d.requirement_id = req.id
        and d.status = 'superseded'
        and d.rejected_at is not null
    ) pred on true
    where a.status = 'submitted'
      and p.branch = p_office_branch
      and not public.is_retired_document_type(req.document_type)
      and cur.status is distinct from 'verified'
  ),
  classified as (
    select
      i.*,
      case
        when i.cur_status = 'rejected' then 'waiting'
        when i.cur_status is null and i.request_at is not null then 'waiting'
        when i.cur_status = 'uploaded'
             and (i.request_at < i.cur_uploaded_at or i.pred_rejected_at is not null)
          then 'submitted'
        else null
      end as state
    from items i
  ),
  listed as (
    select
      c.*,
      (c.state = 'waiting'
        and (c.request_status = 'failed'
             or (c.request_status = 'claimed'
                 and c.request_attempt_at < now() - interval '30 minutes'))) as failed,
      case
        when c.state = 'submitted' then c.cur_uploaded_at
        else greatest(c.cur_rejected_at, c.request_at)
      end as since
    from classified c
    where c.state is not null
      -- Office closed this Nachreichung by hand: it is no longer outstanding.
      and not (c.state = 'waiting' and c.manually_closed)
  ),
  agg as (
    select
      l.applicant_id,
      l.first_name,
      l.last_name,
      bool_or(l.state = 'submitted') as needs_review,
      bool_or(l.failed) as notification_failed,
      max(l.since) as last_activity_at,
      jsonb_agg(
        jsonb_build_object(
          'requirement_id', l.requirement_id,
          'document_type', l.document_type,
          'state', l.state,
          'notification_failed', l.failed,
          'since', l.since
        )
        order by (l.state = 'submitted') desc, l.since desc nulls last, l.document_type
      ) as documents
    from listed l
    group by l.applicant_id, l.first_name, l.last_name
  ),
  manual as (
    select a.id as applicant_id, p.first_name, p.last_name,
           w.status::text as status, w.updated_at
    from public.applicants a
    join public.applicant_profiles p on p.applicant_id = a.id
    join public.applicant_office_workflow w on w.applicant_id = a.id
    where a.status = 'submitted'
      and p.branch = p_office_branch
      and w.status in ('missing_info_requested', 'supplied')
  ),
  base as (
    select
      coalesce(g.applicant_id, m.applicant_id) as applicant_id,
      coalesce(g.first_name, m.first_name) as first_name,
      coalesce(g.last_name, m.last_name) as last_name,
      coalesce(g.needs_review, false) or coalesce(m.status = 'supplied', false) as needs_review,
      coalesce(g.notification_failed, false) as notification_failed,
      greatest(g.last_activity_at, m.updated_at) as last_activity_at,
      coalesce(g.documents, '[]'::jsonb) as documents,
      m.status as workflow_status
    from agg g
    full join manual m on m.applicant_id = g.applicant_id
  ),
  responses as (
    select
      a.id as applicant_id,
      p.first_name,
      p.last_name,
      max(r.answered_at) as last_answered_at,
      jsonb_agg(
        jsonb_build_object('request_id', r.id, 'answered_at', r.answered_at)
        order by r.answered_at desc, r.id
      ) as items
    from public.applicant_information_requests r
    join public.applicants a on a.id = r.applicant_id
    join public.applicant_profiles p on p.applicant_id = a.id
    where a.status = 'submitted'
      and p.branch = p_office_branch
      and r.answered_at is not null
      and r.resolved_at is null
    group by a.id, p.first_name, p.last_name
  )
  select q.*
  from (
    select
      coalesce(b.applicant_id, s.applicant_id) as applicant_id,
      coalesce(b.first_name, s.first_name) as first_name,
      coalesce(b.last_name, s.last_name) as last_name,
      coalesce(b.needs_review, false) or s.applicant_id is not null as needs_review,
      coalesce(b.notification_failed, false) as notification_failed,
      greatest(b.last_activity_at, s.last_answered_at) as last_activity_at,
      coalesce(b.documents, '[]'::jsonb) as documents,
      b.workflow_status,
      coalesce(s.items, '[]'::jsonb) as information_responses
    from base b
    full join responses s on s.applicant_id = b.applicant_id
  ) q
  order by q.needs_review desc,
           q.notification_failed desc,
           q.last_activity_at desc nulls last,
           q.applicant_id;
end;
$function$

;

-- zvoove_invitation_reconcile()
CREATE OR REPLACE FUNCTION public.zvoove_invitation_reconcile()
 RETURNS TABLE(id uuid)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
  return query
  insert into public.applicant_invitations (zvoove_inbound_candidate_id, applicant_id, status)
  select zic.id, zic.applicant_id, 'pending'
  from public.zvoove_inbound_candidates zic
  join public.applicants a on a.id = zic.applicant_id
  where zic.status = 'imported'
    and zic.applicant_id is not null
    and a.status = 'in_progress'
    and not exists (
      select 1 from public.applicant_onboarding_suppressions sup where sup.applicant_id = zic.applicant_id
    )
  on conflict (zvoove_inbound_candidate_id) do nothing
  returning applicant_invitations.id;
end;
$function$

;

-- claim_zvoove_invitation(uuid)
CREATE OR REPLACE FUNCTION public.claim_zvoove_invitation(p_id uuid)
 RETURNS TABLE(id uuid, zvoove_inbound_candidate_id uuid, applicant_id uuid, status text, claim_token uuid, claimed_at timestamp with time zone, attempt_count integer, last_attempted_at timestamp with time zone, last_error_code text, sent_at timestamp with time zone, created_at timestamp with time zone, updated_at timestamp with time zone)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
  return query
  update public.applicant_invitations ai
  set status = 'claimed', claim_token = gen_random_uuid(), claimed_at = now()
  where ai.id = p_id
    and (
      ai.status = 'pending'
      or (ai.status = 'failed' and ai.last_attempted_at < now() - public.zvoove_invitation_failed_backoff_threshold())
      or (ai.status = 'claimed' and ai.claimed_at < now() - public.zvoove_invitation_claim_staleness_threshold())
    )
    and exists (
      select 1 from public.applicants a
      where a.id = ai.applicant_id
        and a.status = 'in_progress'
    )
    and not exists (
      select 1 from public.applicant_onboarding_suppressions sup where sup.applicant_id = ai.applicant_id
    )
  returning ai.id, ai.zvoove_inbound_candidate_id, ai.applicant_id, ai.status, ai.claim_token, ai.claimed_at,
    ai.attempt_count, ai.last_attempted_at, ai.last_error_code, ai.sent_at, ai.created_at, ai.updated_at;
end;
$function$

;

-- verify_zvoove_invitation_attempt_ownership(uuid,uuid,uuid)
CREATE OR REPLACE FUNCTION public.verify_zvoove_invitation_attempt_ownership(p_invitation_id uuid, p_claim_token uuid, p_attempt_id uuid)
 RETURNS TABLE(owned boolean, eligible boolean)
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select
    exists (
      select 1
      from public.applicant_invitations ai
      join public.applicant_invitation_attempts att
        on att.invitation_id = ai.id
      where ai.id = p_invitation_id
        and ai.claim_token = p_claim_token
        and ai.status = 'claimed'
        and att.id = p_attempt_id
        and att.status = 'pending'
    ) as owned,
    coalesce(
      (
        select a.status = 'in_progress'
          and not exists (
            select 1 from public.applicant_onboarding_suppressions sup where sup.applicant_id = a.id
          )
        from public.applicant_invitations ai
        join public.applicants a on a.id = ai.applicant_id
        where ai.id = p_invitation_id
      ),
      false
    ) as eligible;
$function$

;

-- internal_list_automatic_reminder_candidates(text)
CREATE OR REPLACE FUNCTION public.internal_list_automatic_reminder_candidates(p_category text)
 RETURNS TABLE(applicant_id uuid, email text, current_status current_status_enum, is_eu_citizen boolean)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_threshold interval;
begin
  if p_category = 'standard' then
    v_threshold := interval '48 hours';
  elsif p_category = 'infection_protection' then
    v_threshold := interval '7 days';
  else
    raise exception 'invalid reminder category'
      using errcode = 'P0004';
  end if;

  return query
  select
    a.id as applicant_id,
    a.email,
    p.current_status,
    p.is_eu_citizen
  from public.applicants a
  join public.applicant_profiles p on p.applicant_id = a.id
  where (
      a.status = 'in_progress'
      or (
        a.status = 'submitted'
        and a.submitted_at >= now() - interval '14 days'
      )
    )
    and a.first_activity_at is not null
    and not exists (
      select 1 from public.applicant_onboarding_suppressions sup where sup.applicant_id = a.id
    )
    and a.first_activity_at <= now() - v_threshold
    and not exists (
      select 1
      from public.applicant_document_reminders r
      where r.applicant_id = a.id
        and r.reminder_type = 'automatic_reminder'
        and r.reminder_category = p_category
        and r.status in ('claimed', 'sent')
    );
end;
$function$

;

-- claim_automatic_document_reminder(uuid,text,text,text[])
CREATE OR REPLACE FUNCTION public.claim_automatic_document_reminder(p_applicant_id uuid, p_category text, p_recipient_email text, p_missing_document_types text[])
 RETURNS TABLE(reminder_id uuid)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_trimmed_email text;
  v_new_id uuid;
begin
  if p_category not in ('standard', 'infection_protection') then
    raise exception 'invalid reminder category'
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

  if not exists (select 1 from public.applicants where id = p_applicant_id) then
    raise exception 'applicant not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  -- Serialize against office_suppress_applicant_onboarding, which holds
  -- FOR UPDATE on this applicants row: KEY SHARE waits for an in-flight
  -- suppression to commit and does not block ordinary applicant updates.
  -- The check below is a separate statement, so it sees that commit.
  perform 1 from public.applicants where id = p_applicant_id for key share;

  if exists (
    select 1 from public.applicant_onboarding_suppressions sup where sup.applicant_id = p_applicant_id
  ) then
    return;
  end if;

  -- Office closed one of these documents by hand (Erledigt) after the caller
  -- computed its list: claim nothing. The next run recomputes without it, so
  -- no reminder is ever recorded or sent for a closed requirement.
  if exists (
    select 1
    from public.applicant_document_requirements req
    where req.applicant_id = p_applicant_id
      and req.document_type = any(p_missing_document_types)
      and public.internal_requirement_manually_closed(req.id)
  ) then
    return;
  end if;

  -- Reap scoped to this exact category — a stale 'standard' claim is
  -- never reaped (or prevented from reaping) by an 'infection_protection'
  -- claim attempt for the same applicant, and vice versa.
  update public.applicant_document_reminders
  set status = 'failed'
  where applicant_id = p_applicant_id
    and reminder_type = 'automatic_reminder'
    and reminder_category = p_category
    and status = 'claimed'
    and created_at < now() - public.automatic_reminder_claim_staleness_threshold();

  begin
    insert into public.applicant_document_reminders (
      applicant_id, sent_by, reminder_type, reminder_category, status, recipient_email, missing_document_types
    )
    values (
      p_applicant_id, null, 'automatic_reminder', p_category, 'claimed', v_trimmed_email, p_missing_document_types
    )
    returning id into v_new_id;
  exception
    when unique_violation then
      return;
  end;

  reminder_id := v_new_id;
  return next;
end;
$function$

;

-- office_list_applicants is re-created, so its privileges are restored explicitly.
revoke all on function public.office_list_applicants(
  text, public.applicant_status_enum, public.current_status_enum, integer, integer, text, text, text[], public.branch_enum
) from public, anon, authenticated;
grant execute on function public.office_list_applicants(
  text, public.applicant_status_enum, public.current_status_enum, integer, integer, text, text, text[], public.branch_enum
) to service_role;
