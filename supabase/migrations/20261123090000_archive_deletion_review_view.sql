-- Package 1c: third Archive box "Löschprüfung".
--
-- Additive on top of 20261122090000_archive_retention_review.sql. Functions only
-- (no table or column changes); all three lifecycle flags stay 'false' and nothing
-- here deletes anything, adds a deletion action or authorizes a deletion.
--
-- "Löschprüfung" = archived applicants whose retention handoff for the CURRENT
-- archive period is ready_for_review AND who, right now, have no unresolved issue,
-- no active hold (legal or system) and no export in flight. ready_for_review is
-- review material for Office, never authorization to delete: the deletion gate is
-- unchanged and still needs retention_deletion_enabled (off).
--
-- Freshness. A handoff row is written by the retention job (flag-gated), so with
-- the job off the box is empty. The persisted status was only ever refreshed out of
-- a blocked state, never into one, so a hold or issue appearing after
-- ready_for_review left a stale "ready". Two guards:
--   1) the box re-validates every condition live on each read, so it can never
--      show a stale or incorrectly eligible applicant;
--   2) the job now refreshes the persisted status in both directions.

-- =======================================================================
-- 1) Live candidates for the Löschprüfung view
-- =======================================================================
create function public.internal_deletion_review_candidates(
  p_branch public.branch_enum,
  p_now timestamptz default now()
)
returns table (applicant_id uuid, period_archived_at timestamptz)
language sql
stable
security definer
set search_path = ''
as $$
  with ready as (
    select ar.applicant_id, ar.archived_at
    from public.applicant_archives ar
    join public.applicant_profiles p on p.applicant_id = ar.applicant_id
    join public.applicant_retention_handoffs h
      on h.applicant_id = ar.applicant_id
     and h.period_archived_at = ar.archived_at
     and h.status = 'ready_for_review'
     and h.period_closed_at is null
    where p.branch = p_branch
      and ar.archived_at + make_interval(days => public.internal_retention_threshold_days()) <= p_now
  ),
  with_issues as (
    select distinct i.applicant_id
    from public.internal_office_open_issues((select coalesce(array_agg(r.applicant_id), '{}'::uuid[]) from ready r), true) i
  )
  select r.applicant_id, r.archived_at
  from ready r
  where not exists (select 1 from with_issues w where w.applicant_id = r.applicant_id)
    and not exists (
      select 1 from public.applicant_retention_holds hd
      where hd.applicant_id = r.applicant_id and hd.released_at is null
    )
    and not coalesce((select s.in_flight from public.internal_applicant_export_state(r.applicant_id) s), false);
$$;

revoke all on function public.internal_deletion_review_candidates(public.branch_enum, timestamptz) from public, anon, authenticated, service_role;

-- =======================================================================
-- 2) One scope for all three boxes and tables
-- =======================================================================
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
  with cand as (
    select c.applicant_id, c.period_archived_at
    from public.internal_retention_review_candidates(p_branch, p_now) c
    where p_view = 'retention'
    union all
    select d.applicant_id, d.period_archived_at
    from public.internal_deletion_review_candidates(p_branch, p_now) d
    where p_view = 'deletion_review'
  )
  select ar.applicant_id, ar.archived_at
  from public.applicant_archives ar
  join public.applicants a on a.id = ar.applicant_id
  join public.applicant_profiles p on p.applicant_id = a.id
  left join public.applicant_operational_outcomes o on o.applicant_id = a.id
  left join cand c on c.applicant_id = ar.applicant_id and c.period_archived_at = ar.archived_at
  where p.branch = p_branch
    and (p_view = 'archive' or c.applicant_id is not null)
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

-- =======================================================================
-- 3) The three count boxes (and the sidebar badge, called without filters)
-- =======================================================================
drop function public.office_get_archive_overview(public.branch_enum, text, text);
create function public.office_get_archive_overview(
  p_office_branch public.branch_enum,
  p_search text default null,
  p_operational_outcome text default null
)
returns table (archive_total bigint, retention_total bigint, deletion_review_total bigint)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_search text := nullif(btrim(p_search), '');
begin
  if p_office_branch is null then
    raise exception 'office branch is required' using errcode = 'P0004';
  end if;
  if p_operational_outcome is not null and p_operational_outcome not in ('active', 'nicht_angetreten', 'manuell_erledigt') then
    raise exception 'unsupported operational_outcome value' using errcode = 'P0004';
  end if;

  return query
  select
    (select count(*) from public.internal_archive_scope(p_office_branch, v_search, p_operational_outcome, 'archive', now())),
    (select count(*) from public.internal_archive_scope(p_office_branch, v_search, p_operational_outcome, 'retention', now())),
    (select count(*) from public.internal_archive_scope(p_office_branch, v_search, p_operational_outcome, 'deletion_review', now()));
end;
$$;

revoke all on function public.office_get_archive_overview(public.branch_enum, text, text) from public, anon, authenticated;
grant execute on function public.office_get_archive_overview(public.branch_enum, text, text) to service_role;

-- =======================================================================
-- 4) The list: p_view accepts 'deletion_review'; adds handoff fields
-- =======================================================================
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
  v_days integer := public.internal_retention_threshold_days();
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
      (ar.archived_at + make_interval(days => v_days)) as retention_review_due_at,
      case
        when h.status = 'ready_for_review' then 'handed_off'
        when h.status is not null then h.status
        when ar.archived_at + make_interval(days => v_days) <= now() then 'due'
        else 'archived_waiting'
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
        when ar.archived_at + make_interval(days => v_days) <= now()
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

revoke all on function public.office_list_archived_applicants(text, text, integer, integer, public.branch_enum, text) from public, anon, authenticated;
grant execute on function public.office_list_archived_applicants(text, text, integer, integer, public.branch_enum, text) to service_role;

-- =======================================================================
-- 5) The retention job refreshes the persisted handoff status in both directions
-- =======================================================================
create or replace function public.internal_run_applicant_retention_handoff(
  p_batch_size integer default 100,
  p_now timestamptz default now(),
  p_applicant_ids uuid[] default null
)
returns table (run_id uuid, mode text, evaluated integer, handed_off integer, skipped_other integer, failed integer)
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
  v_handed integer := 0;
  v_other integer := 0;
  v_failed integer := 0;
  v_row record;
  v_assessment jsonb;
  v_status text;
  v_existing text;
  v_issues jsonb;
  v_review public.applicant_retention_reviews%rowtype;
  v_hold uuid;
begin
  if p_batch_size is null or p_batch_size < 1 or p_batch_size > 500 then
    raise exception 'batch size must be between 1 and 500' using errcode = 'P0004';
  end if;

  if not pg_try_advisory_xact_lock(hashtext('applicant_retention_handoff')) then
    insert into public.applicant_lifecycle_job_runs (job, mode) values ('retention_handoff', 'locked') returning id into v_run;
    return query select v_run, 'locked'::text, 0, 0, 0, 0;
    return;
  end if;

  select coalesce((select s.value = 'true' from public.applicant_lifecycle_settings s where s.key = 'retention_handoff_enabled'), false)
    into v_enabled;
  select coalesce((select s.value::integer from public.applicant_lifecycle_settings s where s.key = 'retention_handoff_days'), 30)
    into v_days;
  if v_days < 1 then
    raise exception 'retention_handoff_days must be >= 1' using errcode = 'P0004';
  end if;
  v_mode := case when v_enabled then 'handoff' else 'evaluate' end;

  for v_row in
    select d.applicant_id, d.period_archived_at
    from public.internal_applicants_due_for_retention_handoff(p_now, v_days, p_applicant_ids) d
    limit p_batch_size
  loop
    v_evaluated := v_evaluated + 1;
    if v_mode = 'handoff' then
      begin
        perform 1 from public.applicants a where a.id = v_row.applicant_id for update skip locked;
        -- re-check under the lock: still the same archive period
        if not found or not exists (
          select 1 from public.applicant_archives ar
          where ar.applicant_id = v_row.applicant_id and ar.archived_at = v_row.period_archived_at
        ) then
          v_other := v_other + 1;
          continue;
        end if;

        -- Retention review (Package 1b): unresolved issue after the threshold =>
        -- one persisted review and one system hold per archive period.
        select coalesce(jsonb_agg(jsonb_build_object(
                 'source', i.source, 'document_type', i.document_type, 'state', i.state, 'reason', i.reason)
                 order by i.source, i.document_type), '[]'::jsonb)
          into v_issues
        from public.internal_office_open_issues(array[v_row.applicant_id], true) i;

        select * into v_review
        from public.applicant_retention_reviews r
        where r.applicant_id = v_row.applicant_id and r.period_archived_at = v_row.period_archived_at;

        if v_issues <> '[]'::jsonb and (not found or v_review.status = 'open') then
          if not found then
            insert into public.applicant_retention_reviews (applicant_id, period_archived_at, issues_snapshot)
            values (v_row.applicant_id, v_row.period_archived_at, v_issues)
            on conflict (applicant_id, period_archived_at) do nothing;
          else
            update public.applicant_retention_reviews r set issues_snapshot = v_issues where r.id = v_review.id;
          end if;

          insert into public.applicant_retention_holds (applicant_id, reason, kind, period_archived_at)
          values (v_row.applicant_id, 'Aufbewahrungsprüfung: offene Unterlagen oder Anfragen', 'retention_review', v_row.period_archived_at)
          on conflict (applicant_id, period_archived_at) where kind = 'retention_review' do nothing;

          select h.id into v_hold from public.applicant_retention_holds h
          where h.applicant_id = v_row.applicant_id and h.kind = 'retention_review' and h.period_archived_at = v_row.period_archived_at;
          update public.applicant_retention_reviews r set hold_id = v_hold
          where r.applicant_id = v_row.applicant_id and r.period_archived_at = v_row.period_archived_at and r.hold_id is distinct from v_hold;
        elsif v_issues = '[]'::jsonb and found and v_review.status = 'open' then
          -- nothing unresolved any more: the system closes the review and releases its own hold
          update public.applicant_retention_reviews r
          set status = 'resolved', resolution_kind = 'system', resolved_at = now(), closed_at = now(),
              resolution_note = 'Automatisch geschlossen: keine offenen Unterlagen oder Anfragen mehr'
          where r.id = v_review.id;
          update public.applicant_retention_holds h
          set released_at = now()
          where h.applicant_id = v_row.applicant_id and h.kind = 'retention_review'
            and h.period_archived_at = v_row.period_archived_at and h.released_at is null;
        end if;

        v_assessment := public.internal_retention_assessment(v_row.applicant_id);
        v_status := case
          when (v_assessment ->> 'active_holds')::integer > 0 then 'blocked_hold'
          when (v_assessment ->> 'export_in_flight')::boolean then 'blocked_export'
          else 'ready_for_review'
        end;

        select h.status into v_existing
        from public.applicant_retention_handoffs h
        where h.applicant_id = v_row.applicant_id and h.period_archived_at = v_row.period_archived_at;

        if v_existing is null then
          insert into public.applicant_retention_handoffs (applicant_id, period_archived_at, status, assessment)
          values (v_row.applicant_id, v_row.period_archived_at, v_status, v_assessment)
          on conflict (applicant_id, period_archived_at) do nothing;
          v_handed := v_handed + 1;
        elsif v_existing <> v_status then
          -- the assessment changed (a blocker cleared OR appeared, including after ready_for_review):
          -- re-assess the same handoff, never duplicate it
          update public.applicant_retention_handoffs h
          set status = v_status, assessment = v_assessment, assessed_at = now()
          where h.applicant_id = v_row.applicant_id and h.period_archived_at = v_row.period_archived_at;
        else
          v_other := v_other + 1;
        end if;
      exception when others then
        v_failed := v_failed + 1;
      end;
    end if;
  end loop;

  insert into public.applicant_lifecycle_job_runs (job, mode, evaluated, handed_off, skipped_other, failed)
  values ('retention_handoff', v_mode, v_evaluated, v_handed, v_other, v_failed)
  returning id into v_run;

  return query select v_run, v_mode, v_evaluated, v_handed, v_other, v_failed;
end;
$$;
