-- Operational outcomes in the applicant lifecycle: "Nicht angetreten" and "Manuell erledigt".
--
-- Problem: an applicant with an operational outcome left Bewerber:innen and the dashboard at once, was reachable only
-- through the small "Verlauf" link, and never reached Archiv: automatic archiving needs a successful direct zvoove
-- export, which "Manuell erledigt" excludes by definition and "Nicht angetreten" usually lacks.
--
-- Two representations of "Nicht angetreten" exist and both are handled:
--   * applicant_operational_outcomes  (post-submission "Nicht angetreten" and "Manuell erledigt")
--   * applicant_onboarding_suppressions (older, pre-submission "Nicht angetreten": the applicant never submitted;
--     a submission deletes the row, which makes the applicant active again)
--
-- What this migration does (nothing is deleted, restored or modified for any existing applicant by applying it):
--  1  internal_applicant_closure_at / _outcome_clock / _effective_outcome: ONE definition of "concluded", its
--     decision timestamp, and the inactivity clock of a concluded applicant (the decision or later applicant-
--     originated activity / restore, whichever is later).
--  2  Automatic archive path 'auto_outcome', reusing the existing machinery (internal_run_applicant_auto_archive,
--     internal_archive_applicant, applicant_archives, lifecycle stages, retention): an applicant is due when the
--     inactivity clock + office_inactivity_archive_days (5) has passed. Safeguards: not archived, still concluded
--     (re-checked under the applicant lock), a profile with a branch (otherwise Archiv could never show the row),
--     no unresolved partial export, no export in flight. The setting values are not changed.
--  3  internal_applicants_due_for_auto_archive (the export-based rule) is NOT redefined. The job simply leaves
--     concluded applicants to the outcome rule, so their holding period starts at the decision, not at an older
--     export. Applicants without an outcome are processed exactly as before.
--  4  Ownership. Office-owned concluded applicants (not in a Lohn queue) are due at decision + archive days. Lohn-owned
--     ones (exported, in a Lohn queue) additionally need the Lohn rule: Lohn "Erledigt", no open Office work, and the
--     archive days counted from the later of decision and Lohn completion. Nobody bypasses Lohn's archive eligibility.
--  4b inactive_since of an 'auto_outcome' row = archive time - archive days, the same archive clock as every automatic
--     archive after the Lohn workflow restructure: Archiv lasts 30 days from the archive timestamp. No historical
--     credit, so no existing applicant is moved to a later stage by this migration.
--  5  Archiv, Aufbewahrung, Löschprüfung show and filter the effective outcome (both representations); the
--     Bewerber list accepts the outcomes as explicit views (p_operational_view 'nicht_angetreten' |
--     'manuell_erledigt'); an archived applicant is never returned by any of them.
--  6  Deployment guard: while auto_archive_enabled = 'true' and applicants would be archived by the next run, the
--     migration refuses to apply unless lifecycle.ack_outcome_archive = 'yes' is set for the migration session.
--     No timer or setting has to be changed; retention_handoff_enabled and retention_deletion_enabled are untouched.

-- ---------------------------------------------------------------------
-- 1) Concluded applicants
-- ---------------------------------------------------------------------
-- The outcome decision timestamp: the post-submission outcome's decided_at, else the pre-submission mark's
-- suppressed_at, else null (not concluded).
create function public.internal_applicant_closure_at(p_applicant_id uuid)
returns timestamptz
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(
    (select o.decided_at from public.applicant_operational_outcomes o where o.applicant_id = p_applicant_id),
    (select s.suppressed_at from public.applicant_onboarding_suppressions s where s.applicant_id = p_applicant_id)
  );
$$;

-- 'nicht_angetreten' | 'manuell_erledigt' | null.
create function public.internal_applicant_effective_outcome(p_applicant_id uuid)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(
    (select o.outcome from public.applicant_operational_outcomes o where o.applicant_id = p_applicant_id),
    case when exists (select 1 from public.applicant_onboarding_suppressions s where s.applicant_id = p_applicant_id)
         then 'nicht_angetreten' end
  );
$$;

-- Start of the inactivity of a concluded applicant: the decision, or later qualifying activity (applicant-
-- originated activity, explicit restore or reactivation), whichever is later. Null when not concluded.
create function public.internal_applicant_outcome_clock(p_applicant_id uuid)
returns timestamptz
language sql
stable
security definer
set search_path = ''
as $$
  select case
    when public.internal_applicant_closure_at(p_applicant_id) is null then null
    else greatest(public.internal_applicant_closure_at(p_applicant_id), public.internal_applicant_qualifying_activity(p_applicant_id))
  end;
$$;

revoke all on function public.internal_applicant_closure_at(uuid) from public, anon, authenticated, service_role;
revoke all on function public.internal_applicant_effective_outcome(uuid) from public, anon, authenticated, service_role;
revoke all on function public.internal_applicant_outcome_clock(uuid) from public, anon, authenticated, service_role;

-- ---------------------------------------------------------------------
-- 2) Archive source
-- ---------------------------------------------------------------------
alter table public.applicant_archives drop constraint applicant_archives_source_check;
alter table public.applicant_archives
  add constraint applicant_archives_source_check check (source in ('auto_export', 'manual', 'auto_outcome'));

-- Archiving: same refusals as before, plus the 'auto_outcome' source (results: archived | already_archived |
-- export_in_flight | not_found | not_closed).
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
  if p_applicant_id is null or p_source is null or p_source not in ('auto_export', 'manual', 'auto_outcome') then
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

  if p_source = 'auto_outcome' then
    -- Re-checked under the applicant lock: the outcome (or pre-submission "Nicht angetreten") must still stand.
    -- A submission removes the pre-submission mark; that applicant is active again and is never archived here.
    if public.internal_applicant_closure_at(p_applicant_id) is null then
      return 'not_closed';
    end if;
    -- Same archive clock as every other automatic archive since the Lohn workflow restructure: Archiv lasts 30 days
    -- from the archive timestamp (inactive_since = archive time - archive days). The decision only decides WHEN the
    -- applicant becomes eligible, never how much Archiv time is credited: nobody jumps to a later stage.
    v_since := p_now - make_interval(days => public.internal_lifecycle_archive_days());
  else
    v_since := coalesce(public.internal_applicant_inactive_since(p_applicant_id, p_now), p_now);
  end if;

  insert into public.applicant_archives (applicant_id, source, archived_by, reason, inactive_since)
  values (p_applicant_id, p_source, p_actor, v_reason, v_since)
  returning archived_at into v_archived_at;

  insert into public.applicant_archive_events (applicant_id, event_type, source, actor, period_archived_at, reason)
  values (p_applicant_id, 'archived', p_source, p_actor, v_archived_at, v_reason);

  return 'archived';
end;
$$;

-- ---------------------------------------------------------------------
-- 3) Eligibility of concluded applicants: Office-owned vs Lohn-owned
-- ---------------------------------------------------------------------
-- The Lohn state of an applicant (internal_lohn_work_states: exported | recent | pending | completed), or null when the
-- applicant is not in a Lohn queue (never exported to Lohn, or archived). Not in a Lohn queue = Office-owned.
create function public.internal_applicant_lohn_state(p_applicant_id uuid)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select ls.state
  from public.applicant_profiles p
  cross join lateral public.internal_lohn_work_states(p.branch, array[p_applicant_id]) ls
  where p.applicant_id = p_applicant_id and p.branch is not null;
$$;

revoke all on function public.internal_applicant_lohn_state(uuid) from public, anon, authenticated, service_role;

-- Office-owned (not in a Lohn queue): due when the decision clock + archive days has passed.
-- Lohn-owned (exported, in a Lohn queue): the Lohn archive rule applies on top: Lohn must have completed the applicant
-- ("Erledigt": nothing to review, nothing outstanding), no open Office work, and the five days count from the later of
-- the decision and the Lohn completion (internal_lohn_completed_since also carries the rule's effective-date floor and
-- applicant-originated activity). A Lohn-owned applicant therefore cannot be archived early or while work is open.
create function public.internal_applicants_due_for_outcome_archive(
  p_now timestamptz,
  p_days integer,
  p_applicant_ids uuid[] default null
)
returns table (applicant_id uuid, closure_at timestamptz)
language sql
stable
security definer
set search_path = ''
as $$
  select a.id, public.internal_applicant_closure_at(a.id)
  from public.applicants a
  cross join lateral (select public.internal_applicant_lohn_state(a.id) as lohn_state) o
  where public.internal_applicant_closure_at(a.id) is not null
    and (p_applicant_ids is null or a.id = any(p_applicant_ids))
    and a.status <> 'archived'
    and not exists (select 1 from public.applicant_archives ar where ar.applicant_id = a.id)
    -- Archiv lists only applicants with a profile branch: an archive row without one could never be found again.
    and exists (select 1 from public.applicant_profiles p where p.applicant_id = a.id and p.branch is not null)
    and not public.internal_applicant_has_unresolved_partial_export(a.id)
    and (
      (o.lohn_state is null
        and public.internal_applicant_outcome_clock(a.id) + make_interval(hours => p_days * 24) <= p_now)
      or
      (o.lohn_state = 'completed'
        and not public.internal_applicant_has_open_office_work(a.id)
        and greatest(public.internal_applicant_outcome_clock(a.id), public.internal_lohn_completed_since(a.id))
            + make_interval(hours => p_days * 24) <= p_now)
    )
  order by public.internal_applicant_closure_at(a.id), a.id;
$$;

revoke all on function public.internal_applicants_due_for_outcome_archive(timestamptz, integer, uuid[]) from public, anon, authenticated, service_role;


-- ---------------------------------------------------------------------
-- 4) The automatic archive job processes both rules
-- ---------------------------------------------------------------------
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
    -- concluded applicants (outcome or pre-submission mark) are archived by the outcome rule below, from the decision
    where public.internal_applicant_effective_outcome(d.applicant_id) is null
    limit p_batch_size
  loop
    v_evaluated := v_evaluated + 1;
    if v_mode = 'archive' then
      begin
        -- Lock the applicant (skipping one a concurrent activity recorder, restore or export holds) and
        -- re-check eligibility under the lock.
        perform 1 from public.applicants a where a.id = v_row.applicant_id for update skip locked;
        if not found
          or public.internal_applicant_effective_outcome(v_row.applicant_id) is not null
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

  -- Applicants with an operational outcome ("Nicht angetreten" / "Manuell erledigt", incl. the pre-submission mark):
  -- a separate eligibility rule (the outcome decision + the same archive period). Same locking, same audited
  -- archive function; the export-based rule above no longer selects these applicants.
  for v_row in
    select d.applicant_id
    from public.internal_applicants_due_for_outcome_archive(p_now, v_days, p_applicant_ids) d
    limit p_batch_size
  loop
    v_evaluated := v_evaluated + 1;
    if v_mode = 'archive' then
      begin
        perform 1 from public.applicants a where a.id = v_row.applicant_id for update skip locked;
        if not found
          or not exists (
            select 1 from public.internal_applicants_due_for_outcome_archive(p_now, v_days, array[v_row.applicant_id])
          )
        then
          v_other := v_other + 1;
          continue;
        end if;
        v_result := public.internal_archive_applicant(
          v_row.applicant_id, 'auto_outcome', null,
          case public.internal_applicant_effective_outcome(v_row.applicant_id)
            when 'manuell_erledigt' then 'Automatisch archiviert: Manuell erledigt'
            else 'Automatisch archiviert: Nicht angetreten'
          end,
          p_now);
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

-- ---------------------------------------------------------------------
-- 5) Archiv / Aufbewahrung / Löschprüfung and Bewerber: effective outcome
-- ---------------------------------------------------------------------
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
  cross join lateral (select public.internal_effective_lifecycle_stage(ar.applicant_id, ar.lifecycle_stage, p_now) as stage) eff
  where p.branch = p_branch
    and eff.stage = case p_view
      when 'archive' then 'archive'
      when 'retention' then 'retention'
      else 'deletion_review'
    end
    and (p_outcome is null or coalesce(public.internal_applicant_effective_outcome(a.id), 'active') = p_outcome)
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
      coalesce(public.internal_applicant_effective_outcome(a.id), 'active') as operational_outcome,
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

-- Bewerber list: the same signature; p_operational_view also accepts the two outcomes as explicit views.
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

  if p_operational_view is null or p_operational_view not in ('active', 'history', 'nicht_angetreten', 'manuell_erledigt') then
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
        or (p_operational_view = 'history' and public.internal_applicant_effective_outcome(a.id) is not null)
        or (p_operational_view = 'nicht_angetreten' and public.internal_applicant_effective_outcome(a.id) = 'nicht_angetreten')
        or (p_operational_view = 'manuell_erledigt' and public.internal_applicant_effective_outcome(a.id) = 'manuell_erledigt')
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

-- ---------------------------------------------------------------------
-- 6) Deployment guard (no timer or setting has to change)
-- ---------------------------------------------------------------------
-- With the archive timer active, existing concluded applicants whose period has passed are archived by the next
-- run after this migration. The operator acknowledges that population (preview: docs/manual-resolution) by setting
--   lifecycle.ack_outcome_archive = 'yes'   for the migration session.
-- A fresh database (CI, local reset), a disabled job, or an empty population is not affected.
do $guard$
declare
  v_due integer;
begin
  if coalesce((select s.value from public.applicant_lifecycle_settings s where s.key = 'auto_archive_enabled'), 'false') = 'true'
     and coalesce(current_setting('lifecycle.ack_outcome_archive', true), '') <> 'yes' then
    select count(*) into v_due
    from public.internal_applicants_due_for_outcome_archive(now(), public.internal_lifecycle_archive_days());
    if v_due > 0 then
      raise exception 'operational outcome archive: % existing applicant(s) would be archived by the next auto-archive run. Review docs/manual-resolution/phase-a-prod-verification.sql and acknowledge with: set lifecycle.ack_outcome_archive = ''yes''', v_due
        using errcode = 'P0001';
    end if;
  end if;
end
$guard$;
