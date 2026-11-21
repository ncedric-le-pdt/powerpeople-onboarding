-- Package 1b: Archive / Retention review workflow.
--
-- Additive on top of 20261121090000_office_activity_archive_lifecycle.sql.
-- Nothing here deletes data, enables a job or turns on a flag: the three
-- lifecycle flags stay 'false' and a retention review needs no flag to be
-- VISIBLE (counts and tables are live reads); only the persisted review row
-- and its system hold are written by the retention job once that is enabled.
--
-- Rules implemented
--   * Automatic archiving is unchanged: missing documents / open Office issues
--     never block it (no change to internal_applicants_due_for_auto_archive).
--   * An archived applicant whose CURRENT archive period reached the retention
--     threshold (setting retention_handoff_days, default 30, counted from the
--     archive row's own archived_at) AND who still has an unresolved issue is in
--     "Retention": a subset of Archiv, never separate storage.
--   * Unresolved issue = a missing / requested / rejected / awaiting-review
--     document (existing applicability, waiver and Erledigt rules, via
--     internal_office_document_issue_rows) or an answered information request
--     that Office has not resolved. A workflow status alone is not an issue.
--   * "Prüfung abschließen" is an explicit recorded Office decision (actor, time,
--     mandatory note). It removes the applicant from the outstanding Retention
--     queue, keeps it in Archiv and releases ONLY the system hold of that review.
--     It never releases a legal hold and never authorizes deletion.
--   * Restore / reactivation closes the review of that period and releases only
--     its system hold; all rows stay as history. A later archive is a new period.

-- =======================================================================
-- 1) Holds: system retention-review holds are distinguishable from legal holds
-- =======================================================================
alter table public.applicant_retention_holds
  add column kind text not null default 'legal'
    constraint applicant_retention_holds_kind_check check (kind in ('legal', 'retention_review')),
  add column period_archived_at timestamptz;

alter table public.applicant_retention_holds
  add constraint applicant_retention_holds_review_period
  check (kind <> 'retention_review' or period_archived_at is not null);

create unique index uq_retention_holds_review_period
  on public.applicant_retention_holds (applicant_id, period_archived_at)
  where kind = 'retention_review';

-- =======================================================================
-- 2) Retention reviews (one per applicant and archive period)
-- =======================================================================
create table public.applicant_retention_reviews (
  id uuid primary key default gen_random_uuid(),
  applicant_id uuid not null references public.applicants (id) on delete cascade,
  period_archived_at timestamptz not null,
  status text not null default 'open'
    check (status in ('open', 'resolved', 'closed_by_restore')),
  opened_at timestamptz not null default now(),
  -- what was unresolved when the review was opened / last assessed (display + audit)
  issues_snapshot jsonb not null default '[]'::jsonb,
  hold_id uuid,
  resolution_kind text check (resolution_kind in ('office', 'system')),
  resolved_by uuid references auth.users (id) on delete set null,
  resolved_at timestamptz,
  resolution_note text,
  closed_at timestamptz,
  unique (applicant_id, period_archived_at),
  constraint retention_review_resolution_complete check (
    status <> 'resolved'
    or (resolved_at is not null and resolution_kind is not null
        and resolution_note is not null and btrim(resolution_note) <> '' and closed_at is not null)
  ),
  constraint retention_review_closed_has_time check (status = 'open' or closed_at is not null)
);

create index idx_retention_reviews_applicant on public.applicant_retention_reviews (applicant_id, period_archived_at desc);

alter table public.applicant_retention_reviews enable row level security;
revoke all on table public.applicant_retention_reviews from public, anon, authenticated, service_role;
grant select on public.applicant_retention_reviews to service_role;

-- A closed review is history: it can no longer change (only the hold pointer may
-- be nulled when a hold row is removed together with its applicant).
create function public.guard_retention_review_transition()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if old.status <> 'open' then
    if (to_jsonb(new) - 'hold_id') is distinct from (to_jsonb(old) - 'hold_id') then
      raise exception 'a closed retention review cannot change' using errcode = 'P0003';
    end if;
    return new;
  end if;
  if new.applicant_id <> old.applicant_id
     or new.period_archived_at <> old.period_archived_at
     or new.opened_at <> old.opened_at then
    raise exception 'retention review identity cannot change' using errcode = 'P0003';
  end if;
  return new;
end;
$$;

revoke all on function public.guard_retention_review_transition() from public, anon, authenticated, service_role;

create trigger guard_retention_review_transition
before update on public.applicant_retention_reviews
for each row execute function public.guard_retention_review_transition();

-- =======================================================================
-- 3) Shared definitions: threshold, open issues, outstanding reviews
-- =======================================================================
create function public.internal_retention_threshold_days()
returns integer
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce((select s.value::integer from public.applicant_lifecycle_settings s where s.key = 'retention_handoff_days'), 30);
$$;

revoke all on function public.internal_retention_threshold_days() from public, anon, authenticated, service_role;

-- One definition of "unresolved issue" for Archiv, Retention, the job and the
-- deletion gate. A null / empty id list means nobody (never "everybody").
create function public.internal_office_open_issues(
  p_applicant_ids uuid[],
  p_include_archived boolean default true
)
returns table (
  applicant_id uuid,
  source text,
  document_type text,
  state text,
  reason text,
  since timestamptz,
  request_id uuid
)
language sql
stable
security definer
set search_path = ''
as $$
  select i.applicant_id, 'document'::text, i.document_type, i.state, i.reason, i.since, null::uuid
  from (select b from unnest(enum_range(null::public.branch_enum)) b) br
  cross join lateral public.internal_office_document_issue_rows(
    br.b, coalesce(p_applicant_ids, '{}'::uuid[]), p_include_archived) i
  union all
  select r.applicant_id, 'information_request'::text, null::text, 'answered'::text, 'answered_unresolved'::text,
         r.answered_at, r.id
  from public.applicant_information_requests r
  join public.applicants a on a.id = r.applicant_id
  where r.applicant_id = any(coalesce(p_applicant_ids, '{}'::uuid[]))
    and r.answered_at is not null
    and r.resolved_at is null
    and a.status = 'submitted'
    and not exists (select 1 from public.applicant_operational_outcomes oo where oo.applicant_id = a.id)
    and (p_include_archived or not exists (select 1 from public.applicant_archives ar where ar.applicant_id = a.id));
$$;

revoke all on function public.internal_office_open_issues(uuid[], boolean) from public, anon, authenticated, service_role;

-- Archived applicants of a branch that are in the outstanding Retention queue:
-- current period past the threshold, an unresolved issue, review not resolved.
-- Works with every flag off (live read); `persisted` says whether the job
-- already wrote the review row.
create function public.internal_retention_review_candidates(
  p_branch public.branch_enum,
  p_now timestamptz default now()
)
returns table (applicant_id uuid, period_archived_at timestamptz, review_id uuid, persisted boolean)
language sql
stable
security definer
set search_path = ''
as $$
  with past as (
    select ar.applicant_id, ar.archived_at
    from public.applicant_archives ar
    join public.applicant_profiles p on p.applicant_id = ar.applicant_id
    where p.branch = p_branch
      and ar.archived_at + make_interval(days => public.internal_retention_threshold_days()) <= p_now
  ),
  with_issues as (
    select distinct i.applicant_id
    from public.internal_office_open_issues((select coalesce(array_agg(pa.applicant_id), '{}'::uuid[]) from past pa), true) i
  )
  select pa.applicant_id, pa.archived_at, r.id, r.id is not null
  from past pa
  join with_issues wi on wi.applicant_id = pa.applicant_id
  left join public.applicant_retention_reviews r
    on r.applicant_id = pa.applicant_id and r.period_archived_at = pa.archived_at
  where r.id is null or r.status = 'open';
$$;

revoke all on function public.internal_retention_review_candidates(public.branch_enum, timestamptz) from public, anon, authenticated, service_role;

-- Single-applicant form (deletion gate, resolve action).
create function public.internal_retention_review_outstanding(
  p_applicant_id uuid,
  p_now timestamptz default now()
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
      select 1 from public.applicant_archives ar
      where ar.applicant_id = p_applicant_id
        and ar.archived_at + make_interval(days => public.internal_retention_threshold_days()) <= p_now
    )
    and exists (select 1 from public.internal_office_open_issues(array[p_applicant_id], true))
    and not exists (
      select 1
      from public.applicant_retention_reviews r
      join public.applicant_archives ar on ar.applicant_id = r.applicant_id and ar.archived_at = r.period_archived_at
      where r.applicant_id = p_applicant_id and r.status = 'resolved'
    );
$$;

revoke all on function public.internal_retention_review_outstanding(uuid, timestamptz) from public, anon, authenticated, service_role;

-- =======================================================================
-- 4) Restore / reactivation closes the review and its system hold
-- =======================================================================
create or replace function public.internal_close_archive_period(
  p_applicant_id uuid,
  p_event_type text,
  p_actor uuid,
  p_trigger_event text
)
returns timestamptz
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_period timestamptz;
begin
  if p_event_type not in ('restored', 'reactivated') then
    raise exception 'invalid archive period event' using errcode = 'P0004';
  end if;

  delete from public.applicant_archives ar
  where ar.applicant_id = p_applicant_id
  returning ar.archived_at into v_period;

  if v_period is null then
    return null;
  end if;

  insert into public.applicant_archive_events (applicant_id, event_type, source, actor, period_archived_at, trigger_event)
  values (p_applicant_id, p_event_type, null, p_actor, v_period, p_trigger_event);

  update public.applicant_retention_handoffs h
  set period_closed_at = now()
  where h.applicant_id = p_applicant_id
    and h.period_archived_at = v_period
    and h.period_closed_at is null;

  -- the review of this period ends with the period; only ITS system hold is released
  update public.applicant_retention_reviews r
  set status = 'closed_by_restore', closed_at = now()
  where r.applicant_id = p_applicant_id
    and r.period_archived_at = v_period
    and r.status = 'open';

  update public.applicant_retention_holds h
  set released_at = now(), released_by = p_actor
  where h.applicant_id = p_applicant_id
    and h.kind = 'retention_review'
    and h.period_archived_at = v_period
    and h.released_at is null;

  return v_period;
end;
$$;

-- =======================================================================
-- 5) Retention job: persists the review and its system hold (flag-gated)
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
        elsif v_existing like 'blocked%' and v_existing <> v_status then
          -- a blocker cleared (or appeared): re-assess the same handoff, never duplicate it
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

-- =======================================================================
-- 6) Deletion gate: an outstanding review fails closed, job or not
-- =======================================================================
create or replace function public.internal_retention_deletion_gate(p_applicant_id uuid)
returns table (permitted boolean, reason text)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_handoff text;
begin
  if not exists (select 1 from public.applicant_archives ar where ar.applicant_id = p_applicant_id) then
    return query select false, 'not_archived'::text;
    return;
  end if;

  -- live check: does not depend on the job having created a review or a hold
  if public.internal_retention_review_outstanding(p_applicant_id) then
    return query select false, 'retention_review_open'::text;
    return;
  end if;

  select h.status into v_handoff
  from public.applicant_retention_handoffs h
  join public.applicant_archives ar on ar.applicant_id = h.applicant_id and ar.archived_at = h.period_archived_at
  where h.applicant_id = p_applicant_id and h.period_closed_at is null;

  if v_handoff is null then
    return query select false, 'no_handoff'::text;
  elsif exists (select 1 from public.applicant_retention_holds h where h.applicant_id = p_applicant_id and h.released_at is null) then
    return query select false, 'legal_hold'::text;
  elsif public.internal_retention_assessment(p_applicant_id) ->> 'export_in_flight' = 'true' then
    return query select false, 'export_in_flight'::text;
  elsif not coalesce((select s.value = 'true' from public.applicant_lifecycle_settings s where s.key = 'retention_deletion_enabled'), false) then
    return query select false, 'deletion_not_authorized'::text;
  else
    return query select true, 'permitted'::text;
  end if;
end;
$$;

-- =======================================================================
-- 7) "Prüfung abschließen"
-- =======================================================================
-- Outcomes: resolved | already_resolved | not_outstanding | not_archived.
-- Branch mismatch / unknown applicant raise P0002; a missing or over-long note P0004.
-- Serialized per applicant by the row lock, so concurrent completions record once.
create function public.office_resolve_retention_review(
  p_applicant_id uuid,
  p_office_user_id uuid,
  p_office_branch public.branch_enum,
  p_note text
)
returns table (outcome text)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_note text := nullif(btrim(p_note), '');
  v_period timestamptz;
  v_snapshot jsonb;
begin
  if p_applicant_id is null or p_office_user_id is null or p_office_branch is null then
    raise exception 'applicant, office user and office branch are required' using errcode = 'P0004';
  end if;
  if v_note is null then
    raise exception 'a note is required' using errcode = 'P0004';
  end if;
  if length(v_note) > 500 then
    raise exception 'note too long' using errcode = 'P0004';
  end if;

  if not exists (select 1 from public.office_users u where u.id = p_office_user_id and u.branch = p_office_branch) then
    raise exception 'applicant not found' using errcode = 'P0002';
  end if;

  perform 1
  from public.applicants a
  join public.applicant_profiles p on p.applicant_id = a.id
  where a.id = p_applicant_id and p.branch = p_office_branch
  for update of a;
  if not found then
    raise exception 'applicant not found' using errcode = 'P0002';
  end if;

  select ar.archived_at into v_period from public.applicant_archives ar where ar.applicant_id = p_applicant_id;
  if v_period is null then
    outcome := 'not_archived';
    return next;
    return;
  end if;

  if exists (
    select 1 from public.applicant_retention_reviews r
    where r.applicant_id = p_applicant_id and r.period_archived_at = v_period and r.status = 'resolved'
  ) then
    outcome := 'already_resolved';
    return next;
    return;
  end if;

  if not public.internal_retention_review_outstanding(p_applicant_id) then
    outcome := 'not_outstanding';
    return next;
    return;
  end if;

  select coalesce(jsonb_agg(jsonb_build_object(
           'source', i.source, 'document_type', i.document_type, 'state', i.state, 'reason', i.reason)
           order by i.source, i.document_type), '[]'::jsonb)
    into v_snapshot
  from public.internal_office_open_issues(array[p_applicant_id], true) i;

  insert into public.applicant_retention_reviews as r
    (applicant_id, period_archived_at, status, issues_snapshot, resolution_kind, resolved_by, resolved_at, resolution_note, closed_at)
  values
    (p_applicant_id, v_period, 'resolved', v_snapshot, 'office', p_office_user_id, now(), v_note, now())
  on conflict (applicant_id, period_archived_at) do update
    set status = 'resolved', issues_snapshot = excluded.issues_snapshot, resolution_kind = 'office',
        resolved_by = excluded.resolved_by, resolved_at = excluded.resolved_at,
        resolution_note = excluded.resolution_note, closed_at = excluded.closed_at
    where r.status = 'open';

  -- only the system hold of THIS review; legal holds are never touched
  update public.applicant_retention_holds h
  set released_at = now(), released_by = p_office_user_id
  where h.applicant_id = p_applicant_id
    and h.kind = 'retention_review'
    and h.period_archived_at = v_period
    and h.released_at is null;

  outcome := 'resolved';
  return next;
end;
$$;

revoke all on function public.office_resolve_retention_review(uuid, uuid, public.branch_enum, text) from public, anon, authenticated;
grant execute on function public.office_resolve_retention_review(uuid, uuid, public.branch_enum, text) to service_role;

-- =======================================================================
-- 8) Archiv / Retention: one scope, shared by counts and tables
-- =======================================================================
create function public.internal_archive_scope(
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

revoke all on function public.internal_archive_scope(public.branch_enum, text, text, text, timestamptz) from public, anon, authenticated, service_role;

-- The two count boxes (and the sidebar badge, called without filters). The same
-- scope as the tables, so a box always equals the rows its table lists.
create function public.office_get_archive_overview(
  p_office_branch public.branch_enum,
  p_search text default null,
  p_operational_outcome text default null
)
returns table (archive_total bigint, retention_total bigint)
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
    (select count(*) from public.internal_archive_scope(p_office_branch, v_search, p_operational_outcome, 'retention', now()));
end;
$$;

revoke all on function public.office_get_archive_overview(public.branch_enum, text, text) from public, anon, authenticated;
grant execute on function public.office_get_archive_overview(public.branch_enum, text, text) to service_role;

-- The list gains p_view ('archive' default | 'retention'); old five-argument
-- callers keep working through the default. New fields per applicant: days in
-- archive, open issues, the current review and the review history.
drop function public.office_list_archived_applicants(text, text, integer, integer, public.branch_enum);
create function public.office_list_archived_applicants(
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
  if p_view is null or p_view not in ('archive', 'retention') then
    raise exception 'unsupported view value' using errcode = 'P0004';
  end if;

  return query
  with scope as (
    select * from public.internal_archive_scope(p_office_branch, v_search, p_operational_outcome, p_view, now())
  ),
  page_ids as (
    select s.applicant_id, s.archived_at
    from scope s
    order by case when p_view = 'retention' then extract(epoch from s.archived_at) else -extract(epoch from s.archived_at) end,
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
               case when p_view = 'retention' then extract(epoch from listed.archived_at) else -extract(epoch from listed.archived_at) end,
               listed.applicant_id) from listed), '[]'::jsonb),
    (select count(*) from scope);
end;
$$;

revoke all on function public.office_list_archived_applicants(text, text, integer, integer, public.branch_enum, text) from public, anon, authenticated;
grant execute on function public.office_list_archived_applicants(text, text, integer, integer, public.branch_enum, text) to service_role;
