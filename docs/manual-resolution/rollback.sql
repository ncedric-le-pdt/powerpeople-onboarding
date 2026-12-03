-- ROLLBACK of 20261206100000 (outcome lifecycle) and 20261206095000 (transfer-error resolution). MANUAL, never run by a deploy.
-- Restores the exact previous function bodies (the ones deployed before these migrations) and the previous constraints, drops the
-- objects these migrations created. Order inside this file: 20261206100000 first, then 20261206095000. Roll these back BEFORE any rollback of
-- PR #196 (the new outcome-archive functions call #196's Lohn functions).
--
-- Nothing is deleted silently: the script REFUSES (and changes nothing) when rolling back would lose or invalidate data:
--   * applicant_archives rows with source 'auto_outcome' exist (restoring the old source check would fail; decide what to do with them first),
--   * a ledger row has the status 'manually_resolved' (set it back by hand from belehrung_transfer_resolutions.previous_status first),
--   * belehrung_transfer_resolutions has rows (export the audit first, then drop the table by hand).
-- Execute in ONE transaction: psql -1 -X -v ON_ERROR_STOP=1 -f rollback.sql  (as the role that owns the objects; see the ownership preflight).

set local lock_timeout = '5s';

do $guard$
begin
  if exists (select 1 from public.applicant_archives where source = 'auto_outcome') then
    raise exception 'rollback refused: applicant_archives rows with source auto_outcome exist' using errcode = 'P0001';
  end if;
  if exists (select 1 from public.belehrung_osh_exports where status = 'manually_resolved')
     or exists (select 1 from public.belehrung_completion_exports where status = 'manually_resolved') then
    raise exception 'rollback refused: manually_resolved ledger rows exist' using errcode = 'P0001';
  end if;
  if exists (select 1 from public.belehrung_transfer_resolutions) then
    raise exception 'rollback refused: belehrung_transfer_resolutions has rows (export the audit first)' using errcode = 'P0001';
  end if;
end
$guard$;

-- ===== 20261206100000: previous definitions =====
create or replace function public.internal_archive_applicant(
  p_applicant_id uuid,
  p_source text,
  p_actor uuid default null,
  p_reason text default null,
  p_now timestamptz default now()
)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_in_flight boolean;
  v_archived_at timestamptz;
  v_reason text := nullif(btrim(p_reason), '');
  v_since timestamptz;
begin
  if p_applicant_id is null or p_source is null or p_source not in ('auto_export', 'manual') then
    raise exception 'invalid archive request' using errcode = 'P0004';
  end if;
  if v_reason is not null and length(v_reason) > 500 then
    raise exception 'reason too long' using errcode = 'P0004';
  end if;

  perform 1 from public.applicants a where a.id = p_applicant_id for update;
  if not found then
    return 'not_found';
  end if;

  if exists (select 1 from public.applicant_archives ar where ar.applicant_id = p_applicant_id) then
    return 'already_archived';
  end if;

  select s.in_flight into v_in_flight from public.internal_applicant_export_state(p_applicant_id) s;
  if v_in_flight then
    return 'export_in_flight';
  end if;

  if p_source = 'auto_export' and public.internal_applicant_export_currency(p_applicant_id) <> 'current' then
    return 'export_not_current';
  end if;

  v_since := coalesce(public.internal_applicant_inactive_since(p_applicant_id, p_now), p_now);

  insert into public.applicant_archives (applicant_id, source, archived_by, reason, inactive_since)
  values (p_applicant_id, p_source, p_actor, v_reason, v_since)
  returning archived_at into v_archived_at;

  insert into public.applicant_archive_events (applicant_id, event_type, source, actor, period_archived_at, reason)
  values (p_applicant_id, 'archived', p_source, p_actor, v_archived_at, v_reason);

  return 'archived';
end;
$$;

create or replace function public.internal_run_applicant_auto_archive(
  p_batch_size integer default 100,
  p_now timestamptz default now(),
  p_applicant_ids uuid[] default null
)
returns table (
  run_id uuid,
  mode text,
  evaluated integer,
  archived integer,
  skipped_in_flight integer,
  skipped_other integer,
  failed integer
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_enabled boolean;
  v_days integer;
  v_mode text;
  v_run uuid;
  v_evaluated integer := 0;
  v_archived integer := 0;
  v_in_flight integer := 0;
  v_other integer := 0;
  v_failed integer := 0;
  v_row record;
  v_result text;
begin
  if p_batch_size is null or p_batch_size < 1 or p_batch_size > 500 then
    raise exception 'batch size must be between 1 and 500' using errcode = 'P0004';
  end if;

  if not pg_try_advisory_xact_lock(hashtext('applicant_auto_archive')) then
    insert into public.applicant_lifecycle_job_runs (job, mode) values ('auto_archive', 'locked') returning id into v_run;
    return query select v_run, 'locked'::text, 0, 0, 0, 0, 0;
    return;
  end if;

  select coalesce((select s.value = 'true' from public.applicant_lifecycle_settings s where s.key = 'auto_archive_enabled'), false)
    into v_enabled;
  v_days := public.internal_lifecycle_archive_days();
  if v_days < 1 then
    raise exception 'office_inactivity_archive_days must be >= 1' using errcode = 'P0004';
  end if;
  v_mode := case when v_enabled then 'archive' else 'evaluate' end;

  for v_row in
    select d.applicant_id
    from public.internal_applicants_due_for_auto_archive(p_now, v_days, p_applicant_ids) d
    limit p_batch_size
  loop
    v_evaluated := v_evaluated + 1;
    if v_mode = 'archive' then
      begin
        -- Lock the applicant (skipping one a concurrent activity recorder, restore or export holds) and
        -- re-check eligibility under the lock.
        perform 1 from public.applicants a where a.id = v_row.applicant_id for update skip locked;
        if not found
          or not exists (
            select 1 from public.internal_applicants_due_for_auto_archive(p_now, v_days, array[v_row.applicant_id])
          )
        then
          v_other := v_other + 1;
          continue;
        end if;
        v_result := public.internal_archive_applicant(v_row.applicant_id, 'auto_export', null, 'Automatisch archiviert: keine Office-Aktivität', p_now);
        if v_result = 'archived' then
          v_archived := v_archived + 1;
        elsif v_result = 'export_in_flight' then
          v_in_flight := v_in_flight + 1;
        else
          v_other := v_other + 1;
        end if;
      exception when others then
        v_failed := v_failed + 1;
      end;
    end if;
  end loop;

  insert into public.applicant_lifecycle_job_runs (job, mode, evaluated, archived, skipped_in_flight, skipped_other, failed)
  values ('auto_archive', v_mode, v_evaluated, v_archived, v_in_flight, v_other, v_failed)
  returning id into v_run;

  return query select v_run, v_mode, v_evaluated, v_archived, v_in_flight, v_other, v_failed;
end;
$$;

create or replace function public.internal_archive_scope(
  p_branch public.branch_enum,
  p_search text,
  p_outcome text,
  p_view text,
  p_now timestamptz default now()
)
returns table (applicant_id uuid, archived_at timestamptz)
language sql
stable
security definer
set search_path = ''
as $$
  select ar.applicant_id, ar.archived_at
  from public.applicant_archives ar
  join public.applicants a on a.id = ar.applicant_id
  join public.applicant_profiles p on p.applicant_id = a.id
  left join public.applicant_operational_outcomes o on o.applicant_id = a.id
  cross join lateral (select public.internal_effective_lifecycle_stage(ar.applicant_id, ar.lifecycle_stage, p_now) as stage) eff
  where p.branch = p_branch
    and eff.stage = case p_view
      when 'archive' then 'archive'
      when 'retention' then 'retention'
      else 'deletion_review'
    end
    and (p_outcome is null or coalesce(o.outcome, 'active') = p_outcome)
    and (
      p_search is null
      or p.first_name ilike '%' || p_search || '%'
      or p.last_name ilike '%' || p_search || '%'
      or a.email ilike '%' || p_search || '%'
      or (coalesce(p.first_name, '') || ' ' || coalesce(p.last_name, '')) ilike '%' || p_search || '%'
      or (coalesce(p.last_name, '') || ' ' || coalesce(p.first_name, '')) ilike '%' || p_search || '%'
      or a.id::text ilike '%' || p_search || '%'
      or exists (
        select 1 from public.zvoove_links l
        where l.applicant_id = a.id and l.personalnummer ilike '%' || p_search || '%'
      )
    );
$$;

create or replace function public.office_list_archived_applicants(
  p_search text default null,
  p_operational_outcome text default null,
  p_page integer default 1,
  p_page_size integer default 25,
  p_office_branch public.branch_enum default null,
  p_view text default 'archive'
)
returns table (items jsonb, total_count bigint)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_search text := nullif(btrim(p_search), '');
  v_arch integer := public.internal_lifecycle_archive_days();
  v_total integer := public.internal_lifecycle_total_days();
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
  if p_operational_outcome is not null and p_operational_outcome not in ('active', 'nicht_angetreten', 'manuell_erledigt') then
    raise exception 'unsupported operational_outcome value' using errcode = 'P0004';
  end if;
  if p_view is null or p_view not in ('archive', 'retention', 'deletion_review') then
    raise exception 'unsupported view value' using errcode = 'P0004';
  end if;

  return query
  with scope as (
    select * from public.internal_archive_scope(p_office_branch, v_search, p_operational_outcome, p_view, now())
  ),
  page_ids as (
    select s.applicant_id, s.archived_at
    from scope s
    order by case when p_view <> 'archive' then extract(epoch from s.archived_at) else -extract(epoch from s.archived_at) end,
             s.applicant_id
    limit p_page_size offset (p_page - 1) * p_page_size
  ),
  issues as (
    select i.*
    from public.internal_office_open_issues((select coalesce(array_agg(pi.applicant_id), '{}'::uuid[]) from page_ids pi), true) i
  ),
  listed as (
    select
      a.id as applicant_id,
      p.first_name,
      p.last_name,
      a.email,
      p.branch,
      (select l.personalnummer from public.zvoove_links l where l.applicant_id = a.id order by l.created_at desc limit 1) as personalnummer,
      coalesce(o.outcome, 'active') as operational_outcome,
      ex.exported_at,
      (ex.exported_at is not null) as exported,
      ar.archived_at,
      ar.source as archive_source,
      ar.reason as archive_reason,
      (coalesce(ar.inactive_since, ar.archived_at) + make_interval(hours => v_total * 24)) as retention_review_due_at,
      st.stage as lifecycle_stage,
      ar.stage_changed_at,
      coalesce(ar.inactive_since, ar.archived_at) as inactive_since,
      round((extract(epoch from (now() - coalesce(ar.inactive_since, ar.archived_at))) / 86400.0)::numeric, 2) as inactivity_days,
      round(greatest(0, extract(epoch from (now() - coalesce(ar.inactive_since, ar.archived_at))) / 86400.0 - v_arch)::numeric, 2) as credited_archive_days,
      round(greatest(0, v_total - extract(epoch from (now() - coalesce(ar.inactive_since, ar.archived_at))) / 86400.0)::numeric, 2) as remaining_archive_days,
      case st.stage
        when 'archive' then 'archived_waiting'
        when 'retention' then 'due'
        else 'handed_off'
      end as retention_status,
      h.handed_off_at as retention_handed_off_at,
      h.status as handoff_status,
      h.assessed_at as handoff_assessed_at,
      (select count(*) from public.applicant_retention_holds hh
         where hh.applicant_id = a.id and hh.released_at is null)::integer as active_holds,
      floor(extract(epoch from (now() - ar.archived_at)) / 86400)::integer as days_archived,
      (select count(*) from public.applicant_archive_events ev
         where ev.applicant_id = a.id and ev.event_type in ('restored', 'reactivated'))::integer as reactivation_count,
      (select ev.event_type from public.applicant_archive_events ev
         where ev.applicant_id = a.id and ev.event_type in ('restored', 'reactivated')
         order by ev.created_at desc, ev.id desc limit 1) as last_reactivation_type,
      coalesce((select jsonb_agg(jsonb_build_object(
                  'source', i.source, 'document_type', i.document_type, 'state', i.state, 'reason', i.reason, 'since', i.since)
                  order by i.source, i.document_type)
                from issues i where i.applicant_id = a.id), '[]'::jsonb) as open_issues,
      -- review state of the CURRENT period: persisted status, else live "open" once the
      -- threshold is reached with an unresolved issue, else none
      case
        when cur.status is not null then cur.status
        when st.stage = 'retention'
             and exists (select 1 from issues i where i.applicant_id = a.id) then 'open'
        else 'none'
      end as review_status,
      (cur.id is not null) as review_persisted,
      coalesce((select jsonb_agg(jsonb_build_object(
                  'period_archived_at', r.period_archived_at,
                  'status', r.status,
                  'opened_at', r.opened_at,
                  'resolved_at', r.resolved_at,
                  'resolution_kind', r.resolution_kind,
                  'resolved_by_name', (select u.full_name from public.office_users u where u.id = r.resolved_by),
                  'note', r.resolution_note,
                  'issues', r.issues_snapshot)
                  order by r.period_archived_at desc)
                from public.applicant_retention_reviews r
                where r.applicant_id = a.id and r.status <> 'open'), '[]'::jsonb) as review_history
    from page_ids pi
    join public.applicant_archives ar on ar.applicant_id = pi.applicant_id
    cross join lateral (select public.internal_effective_lifecycle_stage(ar.applicant_id, ar.lifecycle_stage, now()) as stage) st
    join public.applicants a on a.id = ar.applicant_id
    join public.applicant_profiles p on p.applicant_id = a.id
    left join public.applicant_operational_outcomes o on o.applicant_id = a.id
    left join public.applicant_retention_handoffs h
      on h.applicant_id = ar.applicant_id and h.period_archived_at = ar.archived_at
    left join public.applicant_retention_reviews cur
      on cur.applicant_id = ar.applicant_id and cur.period_archived_at = ar.archived_at
    left join lateral (
      select max(t.resolved_at) as exported_at
      from public.applicant_zvoove_export_attempts t
      where t.applicant_id = a.id and t.status in ('success', 'already_current') and t.resolved_at is not null
    ) ex on true
  )
  select
    coalesce((select jsonb_agg(row_to_json(listed) order by
               case when p_view <> 'archive' then extract(epoch from listed.archived_at) else -extract(epoch from listed.archived_at) end,
               listed.applicant_id) from listed), '[]'::jsonb),
    (select count(*) from scope);
end;
$$;

create or replace function public.office_list_applicants(
  p_search text default null,
  p_status public.applicant_status_enum default null,
  p_current_status public.current_status_enum default null,
  p_page integer default 1,
  p_page_size integer default 25,
  p_sort_by text default 'last_activity',
  p_sort_dir text default 'desc',
  p_workflow_status text[] default null,
  p_office_branch public.branch_enum default null,
  p_operational_view text default 'active'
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

  if p_operational_view is null or p_operational_view not in ('active', 'history') then
    raise exception 'unsupported operational_view value' using errcode = 'P0004';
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
        (p_operational_view = 'active' and not exists (select 1 from public.applicant_operational_outcomes oo where oo.applicant_id = a.id))
        or (p_operational_view = 'history' and exists (select 1 from public.applicant_operational_outcomes oo where oo.applicant_id = a.id))
      )
      and not exists (select 1 from public.applicant_archives ar where ar.applicant_id = a.id)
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

alter table public.applicant_archives drop constraint applicant_archives_source_check;
alter table public.applicant_archives add constraint applicant_archives_source_check check (source in ('auto_export', 'manual'));

drop function public.internal_applicants_due_for_outcome_archive(timestamptz, integer, uuid[]);
drop function public.internal_applicant_lohn_state(uuid);
drop function public.internal_applicant_outcome_clock(uuid);
drop function public.internal_applicant_effective_outcome(uuid);
drop function public.internal_applicant_closure_at(uuid);

-- ===== 20261206095000: previous definitions =====
create or replace function public.internal_belehrung_dashboard_summary(p_branch public.branch_enum)
returns table (
  count_exportiert bigint,
  count_geschickt bigint,
  count_noch_offen bigint,
  count_abgegeben bigint,
  count_einladungen bigint,
  count_wartet_auf_mitarbeiter bigint,
  count_osh_fehler bigint
)
language sql
stable
security definer
set search_path = ''
as $$
  select
    (select count(*) from public.internal_belehrung_dashboard_base(p_branch) b where b.awaiting_first_invitation),
    (select count(*) from public.internal_belehrung_dashboard_base(p_branch) b where b.cycle_status = 'invited'),
    (select count(*) from public.internal_belehrung_dashboard_base(p_branch) b where b.cycle_status = 'in_progress'),
    (select count(*) from public.internal_belehrung_dashboard_base(p_branch) b where b.cycle_status = 'submitted'),
    (select count(*)
       from public.belehrung_invitations i
       join public.belehrung_cycles c on c.id = i.cycle_id
       join public.internal_belehrung_dashboard_base(p_branch) b on b.applicant_id = c.applicant_id),
    (select count(distinct o.applicant_id)
       from public.internal_belehrung_osh_monitor(p_branch) o
      where o.waiting_reason is not null and o.cycle_status = 'submitted'),
    (select count(*)
       from public.internal_belehrung_osh_monitor(p_branch) o
      where o.problem_reason is not null);
$$;

create or replace function public.internal_belehrung_dashboard_list(
  p_branch public.branch_enum,
  p_view text,
  p_page integer,
  p_page_size integer
)
returns table (
  items jsonb,
  total_count bigint
)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_offset integer;
begin
  if p_branch is null then
    raise exception 'branch is required' using errcode = 'P0004';
  end if;

  if p_view is null or p_view not in (
    'exportiert', 'geschickt', 'noch_offen', 'abgegeben',
    'einladungen', 'wartet_auf_mitarbeiter', 'osh_fehler'
  ) then
    raise exception 'invalid view' using errcode = 'P0004';
  end if;

  if p_page is null or p_page < 1 then
    raise exception 'page must be >= 1' using errcode = 'P0004';
  end if;

  if p_page_size is null or p_page_size < 1 or p_page_size > 100 then
    raise exception 'page_size must be between 1 and 100' using errcode = 'P0004';
  end if;

  v_offset := (p_page - 1) * p_page_size;

  if p_view in ('exportiert', 'geschickt', 'noch_offen', 'abgegeben') then
    return query
    with filtered as (
      select b.*
      from public.internal_belehrung_dashboard_base(p_branch) b
      where (p_view = 'exportiert' and b.awaiting_first_invitation)
         or (p_view = 'geschickt' and b.cycle_status = 'invited')
         or (p_view = 'noch_offen' and b.cycle_status = 'in_progress')
         or (p_view = 'abgegeben' and b.cycle_status = 'submitted')
    ),
    paged as (
      select f.* from filtered f
      order by f.exported_at desc, f.applicant_id
      limit p_page_size offset v_offset
    )
    select
      coalesce((select jsonb_agg(
        jsonb_build_object(
          'applicant_id', pg.applicant_id,
          'first_name', pg.first_name,
          'last_name', pg.last_name,
          'personalnummer', pg.personalnummer,
          'exported_at', pg.exported_at,
          'is_historical', public.internal_belehrung_is_historical(pg.exported_at),
          'cycle_status', pg.cycle_status,
          'invited_at', pg.invited_at,
          'folgebelehrung_completed_at', pg.folgebelehrung_completed_at,
          'sicherheitsbelehrung_completed_at', pg.sicherheitsbelehrung_completed_at,
          'submitted_at', pg.submitted_at,
          'next_renewal_due_on', pg.next_renewal_due_on
        ) order by pg.exported_at desc, pg.applicant_id
      ) from paged pg), '[]'::jsonb),
      (select count(*) from filtered);

  elsif p_view = 'einladungen' then
    return query
    with filtered as (
      select
        i.id as invitation_id,
        c.applicant_id,
        b.personalnummer,
        b.first_name,
        b.last_name,
        i.trigger,
        i.status as invitation_status,
        i.attempted_at,
        i.sent_at,
        i.revoked_at,
        i.error_code as invitation_error_code,
        c.cycle_number,
        ls.kind as send_kind,
        ls.status as send_status,
        ls.error_code as send_error_code,
        ls.resolved_at as send_resolved_at
      from public.belehrung_invitations i
      join public.belehrung_cycles c on c.id = i.cycle_id
      join public.internal_belehrung_dashboard_base(p_branch) b on b.applicant_id = c.applicant_id
      left join lateral (
        select s.kind, s.status, s.error_code, s.resolved_at
        from public.belehrung_invitation_sends s
        where s.invitation_id = i.id
        order by s.created_at desc, s.id desc
        limit 1
      ) ls on true
    ),
    paged as (
      select f.* from filtered f
      order by f.attempted_at desc, f.invitation_id
      limit p_page_size offset v_offset
    )
    select
      coalesce((select jsonb_agg(
        jsonb_build_object(
          'invitation_id', pg.invitation_id,
          'applicant_id', pg.applicant_id,
          'first_name', pg.first_name,
          'last_name', pg.last_name,
          'personalnummer', pg.personalnummer,
          'origin', pg.trigger,
          'invitation_state', pg.invitation_status,
          'attempted_at', pg.attempted_at,
          'sent_at', pg.sent_at,
          'revoked_at', pg.revoked_at,
          'cycle_number', pg.cycle_number,
          'send_kind', pg.send_kind,
          'send_status', pg.send_status,
          'send_resolved', pg.send_resolved_at is not null,
          'error_code', coalesce(pg.send_error_code, pg.invitation_error_code)
        ) order by pg.attempted_at desc, pg.invitation_id
      ) from paged pg), '[]'::jsonb),
      (select count(*) from filtered);

  elsif p_view = 'wartet_auf_mitarbeiter' then
    return query
    with filtered as (
      select
        o.applicant_id,
        min(o.personalnummer) as personalnummer,
        min(o.first_name) as first_name,
        min(o.last_name) as last_name,
        max(o.completed_at) as completed_at,
        min(o.waiting_reason) as reason,
        jsonb_agg(
          jsonb_build_object(
            'training', o.training,
            'status', o.status,
            'valid_from', o.valid_from,
            'valid_to', o.valid_to
          ) order by o.training
        ) as trainings
      from public.internal_belehrung_osh_monitor(p_branch) o
      where o.waiting_reason is not null and o.cycle_status = 'submitted'
      group by o.applicant_id
    ),
    paged as (
      select f.* from filtered f
      order by f.completed_at desc, f.applicant_id
      limit p_page_size offset v_offset
    )
    select
      coalesce((select jsonb_agg(
        jsonb_build_object(
          'applicant_id', pg.applicant_id,
          'first_name', pg.first_name,
          'last_name', pg.last_name,
          'personalnummer', pg.personalnummer,
          'completed_at', pg.completed_at,
          'reason', pg.reason,
          'trainings', pg.trainings
        ) order by pg.completed_at desc, pg.applicant_id
      ) from paged pg), '[]'::jsonb),
      (select count(*) from filtered);

  else
    return query
    with filtered as (
      select o.*
      from public.internal_belehrung_osh_monitor(p_branch) o
      where o.problem_reason is not null
    ),
    paged as (
      select f.* from filtered f
      order by f.completed_at desc, f.applicant_id, f.training
      limit p_page_size offset v_offset
    )
    select
      coalesce((select jsonb_agg(
        jsonb_build_object(
          'export_id', pg.export_id,
          'applicant_id', pg.applicant_id,
          'first_name', pg.first_name,
          'last_name', pg.last_name,
          'personalnummer', pg.personalnummer,
          'training', pg.training,
          'status', pg.status,
          'reason', pg.problem_reason,
          'error_code', pg.last_error_code,
          'attempts', pg.attempts,
          'identity_mismatch', pg.identity_mismatch,
          'block_reason', pg.block_reason,
          'completed_at', pg.completed_at,
          'valid_from', pg.valid_from,
          'valid_to', pg.valid_to
        ) order by pg.completed_at desc, pg.applicant_id, pg.training
      ) from paged pg), '[]'::jsonb),
      (select count(*) from filtered);
  end if;
end;
$$;

create or replace function public.office_list_belehrung_osh_exports(p_office_branch public.branch_enum)
returns table (
  export_id uuid,
  applicant_id uuid,
  first_name text,
  last_name text,
  personalnummer text,
  training text,
  status text,
  valid_from date,
  valid_to date,
  attempts integer,
  last_error_code text,
  block_reason text,
  zvoove_resource_type text
)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if p_office_branch is null then
    raise exception 'office branch is required' using errcode = 'P0004';
  end if;
  return query
  select e.id, e.applicant_id, p.first_name, p.last_name, c.personalnummer, e.training, e.status,
         e.valid_from, e.valid_to, e.attempts, e.last_error_code, e.block_reason, l.resource_type
    from public.belehrung_osh_exports e
    join public.internal_belehrung_confirmed_exports(p_office_branch) c on c.applicant_id = e.applicant_id
    join public.applicant_profiles p on p.applicant_id = e.applicant_id
    left join public.zvoove_links l on l.applicant_id = e.applicant_id
   where e.status <> 'exported'
   order by e.created_at asc
   limit 200;
end;
$$;

drop function public.office_list_belehrung_transfer_resolutions(uuid, public.branch_enum);
drop function public.office_resolve_belehrung_transfer_error(text, uuid, text, uuid, public.branch_enum);
drop function public.internal_belehrung_transfer_errors(public.branch_enum);
drop table public.belehrung_transfer_resolutions;
drop function public.guard_belehrung_transfer_resolution_immutable();

alter table public.belehrung_completion_exports drop constraint belehrung_completion_exports_block_reason_consistency;
alter table public.belehrung_completion_exports add constraint belehrung_completion_exports_block_reason_consistency check (
  (status in ('blocked_employee', 'blocked_identity')) = (block_reason is not null));
alter table public.belehrung_completion_exports drop constraint belehrung_completion_exports_status_check;
alter table public.belehrung_completion_exports add constraint belehrung_completion_exports_status_check
  check (status in ('pending', 'in_flight', 'exported', 'blocked_employee', 'blocked_identity', 'failed', 'reconciliation_required'));
alter table public.belehrung_osh_exports drop constraint belehrung_osh_exports_status_check;
alter table public.belehrung_osh_exports add constraint belehrung_osh_exports_status_check
  check (status in ('pending', 'in_flight', 'exported', 'failed', 'reconciliation_required'));
