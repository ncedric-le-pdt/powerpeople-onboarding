-- Applicant lifecycle v2: Bewerber:innen -> Archiv -> Aufbewahrung | Löschprüfung.
--
-- Corrects the Gate B behaviour (20261124090000) and extends it with one canonical lifecycle location per
-- applicant. Additive except for the specific rules reversed below. Nothing here deletes data, adds a deletion
-- path or enables a job: the new routing job is OFF (setting lifecycle_routing_enabled = 'false'), the historical
-- reconciliation is a manual owner step, and retention_deletion_enabled is untouched.
--
-- What changes
--  1  Unresolved Office work no longer blocks automatic archiving (internal_applicants_due_for_auto_archive).
--     Export safeguards stay: a current successful export, no unresolved partial export, no in-flight export
--     (checked again by internal_archive_applicant). The inactivity clock is qualifying activity only (see below).
--  2  One canonical location. Absence of an applicant_archives row = active (Bewerber:innen). A row carries
--     lifecycle_stage: archive | retention | deletion_review. No second record is created anywhere.
--  3  Historical inactivity credit. The row stores inactive_since, the start of the continuous inactivity that
--     qualified the applicant. Archive ends and the destination is decided at inactive_since + 35 days
--     (office_inactivity_archive_days 5 + retention_handoff_days 30), not archived_at + 30 days, so an
--     applicant inactive for 50 days is not made to wait again. Timestamps and exact interval comparisons only.
--  4  Destination at 35 days: unresolved Office work, an unreleased hold or an unresolved partial export ->
--     retention; otherwise -> deletion_review. Both are review destinations; deletion stays impossible.
--  5  Storage and issue visibility are independent: the Aktualisierung queue lists every applicant with an open
--     issue whatever the lifecycle location, and returns the location for display.
--  6  Office-side resolution (approve / reject / request, Lohn rejection, Office data correction) no longer lifts
--     an archived applicant back to Bewerber:innen. Only applicant-originated activity (document upload, answer
--     to an information request) reactivates; Office restore stays explicit. The applicant row itself is only
--     read when Office opens a record, so passive views change nothing.
--
-- Activity definition (the single clock, one rule for every stage).
--   inactive_since = internal_applicant_qualifying_activity(applicant), capped at the evaluation time, where
--   qualifying activity is only what the applicant does or what Office explicitly decides to restart:
--     * submission (the floor, so a quiet applicant has a start),
--     * a document upload by the applicant,
--     * the applicant's answer to an Office information request,
--     * a ledger event that reactivates (document_uploaded, applicant_data_correction),
--     * an explicit Office restore (Wiederherstellen) and any reactivation recorded in the archive history.
--   NOT qualifying, before or after archiving: Office reviews / approvals / rejections / requests, Lohn decisions,
--   Office data corrections, manual document-export reconciliation, exports (re-exports included), automatic
--   reminders, Belehrungen, OSH sync, polling, page views, stage changes. The export is a safeguard (a current
--   successful export must exist before archiving), not the start of the clock. Archived rows store the value in
--   inactive_since; it only changes through a reactivation (the row is removed) or a restore.
--   internal_office_last_activity (all ledger events incl. Office work) is kept for the Office activity history but
--   no longer drives any lifecycle decision.

-- =======================================================================
-- 0) Deployment guard
-- =======================================================================
-- This migration replaces internal_applicants_due_for_auto_archive, the function the ACTIVE archive timer uses. With
-- auto_archive_enabled = 'true' the next timer run would archive every applicant the corrected rule makes eligible
-- (open Office work no longer blocks), possibly before the application, the preview and the reconciliation were
-- checked. So the migration refuses to run while the timer can archive, unless the operator acknowledges it:
--   either   update public.applicant_lifecycle_settings set value = 'false' where key = 'auto_archive_enabled';
--   or       set the session variable  lifecycle.ack_archive_rule_change = 'yes'  for the migration session.
-- A fresh database (CI, local reset) has the setting 'false' and is not affected.
do $guard$
begin
  if coalesce((select s.value from public.applicant_lifecycle_settings s where s.key = 'auto_archive_enabled'), 'false') = 'true'
     and coalesce(current_setting('lifecycle.ack_archive_rule_change', true), '') <> 'yes' then
    raise exception 'applicant lifecycle v2: auto_archive_enabled is true. Set it to false before applying this migration (or acknowledge with lifecycle.ack_archive_rule_change = yes). See docs/applicant-lifecycle-v2.md.'
      using errcode = 'P0001';
  end if;
end
$guard$;

-- =======================================================================
-- 1) Settings, schema
-- =======================================================================
insert into public.applicant_lifecycle_settings (key, value) values
  ('lifecycle_routing_enabled', 'false')
on conflict (key) do nothing;

alter table public.applicant_archives
  add column inactive_since timestamptz,
  add column lifecycle_stage text not null default 'archive'
    constraint applicant_archives_lifecycle_stage_check check (lifecycle_stage in ('archive', 'retention', 'deletion_review')),
  add column stage_changed_at timestamptz not null default now();

create index idx_applicant_archives_stage on public.applicant_archives (lifecycle_stage);

alter table public.applicant_archive_events
  add column from_stage text,
  add column to_stage text;

alter table public.applicant_archive_events drop constraint applicant_archive_events_event_type_check;
alter table public.applicant_archive_events
  add constraint applicant_archive_events_event_type_check
  check (event_type in ('archived', 'restored', 'reactivated', 'stage_changed', 'inactivity_credited'));

alter table public.applicant_lifecycle_job_runs drop constraint applicant_lifecycle_job_runs_job_check;
alter table public.applicant_lifecycle_job_runs
  add constraint applicant_lifecycle_job_runs_job_check check (job in ('auto_archive', 'retention_handoff', 'lifecycle_routing'));
alter table public.applicant_lifecycle_job_runs drop constraint applicant_lifecycle_job_runs_mode_check;
alter table public.applicant_lifecycle_job_runs
  add constraint applicant_lifecycle_job_runs_mode_check check (mode in ('evaluate', 'archive', 'handoff', 'route', 'locked'));
alter table public.applicant_lifecycle_job_runs add column routed integer not null default 0;

-- =======================================================================
-- 2) Reactivation is applicant-originated only
-- =======================================================================
update public.applicant_office_activity_event_types
set reactivates = false
where event_type in ('office_document_approved', 'office_document_rejected', 'lohn_document_rejected',
                     'office_document_requested', 'office_data_correction');

-- =======================================================================
-- 3) Inactivity helpers
-- =======================================================================
create function public.internal_lifecycle_archive_days()
returns integer
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce((select s.value::integer from public.applicant_lifecycle_settings s where s.key = 'office_inactivity_archive_days'), 5);
$$;

create function public.internal_lifecycle_total_days()
returns integer
language sql
stable
security definer
set search_path = ''
as $$
  select public.internal_lifecycle_archive_days()
       + coalesce((select s.value::integer from public.applicant_lifecycle_settings s where s.key = 'retention_handoff_days'), 30);
$$;

-- The latest qualifying activity of an applicant (see the activity definition above). Pure read.
create function public.internal_applicant_qualifying_activity(p_applicant_id uuid)
returns timestamptz
language sql
stable
security definer
set search_path = ''
as $$
  select greatest(
    (select a.submitted_at from public.applicants a where a.id = p_applicant_id),
    (select max(d.uploaded_at) from public.applicant_documents d where d.applicant_id = p_applicant_id),
    (select max(ir.answered_at) from public.applicant_information_requests ir where ir.applicant_id = p_applicant_id),
    (select max(e.occurred_at)
       from public.applicant_office_activity_events e
       join public.applicant_office_activity_event_types t on t.event_type = e.event_type
      where e.applicant_id = p_applicant_id and (t.reactivates or e.event_type = 'restored')),
    (select max(ev.created_at) from public.applicant_archive_events ev
      where ev.applicant_id = p_applicant_id and ev.event_type in ('restored', 'reactivated'))
  );
$$;

-- Start of the continuous inactivity of an applicant. Without any qualifying activity the result is p_now
-- (nothing to credit).
create function public.internal_applicant_inactive_since(p_applicant_id uuid, p_now timestamptz default now())
returns timestamptz
language sql
stable
security definer
set search_path = ''
as $$
  select least(p_now, public.internal_applicant_qualifying_activity(p_applicant_id));
$$;

-- What the historical reconciliation would store for an applicant that is already archived: the same
-- definition, but never later than the archive itself (activity after archiving is not inactivity credit).
create function public.internal_reconciled_inactive_since(p_applicant_id uuid)
returns timestamptz
language sql
stable
security definer
set search_path = ''
as $$
  select least(ar.archived_at, coalesce(public.internal_applicant_inactive_since(p_applicant_id, ar.archived_at), ar.archived_at))
  from public.applicant_archives ar
  where ar.applicant_id = p_applicant_id;
$$;

-- The arithmetic of the lifecycle in one pure function.
--   credited_archive_days   = max(0, inactivity_days - archive_days)
--   remaining_archive_days  = max(0, total_days - inactivity_days)
--   phase: active (< archive_days) | archive (< total_days) | post_archive (>= total_days)
-- Phase uses exact interval comparison on the timestamps, the day figures are for display and audit.
create function public.internal_lifecycle_inactivity(p_inactive_since timestamptz, p_now timestamptz default now())
returns table (inactivity_days numeric, credited_archive_days numeric, remaining_archive_days numeric, phase text)
language sql
stable
security definer
set search_path = ''
as $$
  select
    round((extract(epoch from (p_now - p_inactive_since)) / 86400.0)::numeric, 4),
    round(greatest(0, extract(epoch from (p_now - p_inactive_since)) / 86400.0 - public.internal_lifecycle_archive_days())::numeric, 4),
    round(greatest(0, public.internal_lifecycle_total_days() - extract(epoch from (p_now - p_inactive_since)) / 86400.0)::numeric, 4),
    case
      when p_inactive_since + make_interval(hours => public.internal_lifecycle_archive_days() * 24) > p_now then 'active'
      when p_inactive_since + make_interval(hours => public.internal_lifecycle_total_days() * 24) > p_now then 'archive'
      else 'post_archive'
    end;
$$;

revoke all on function public.internal_lifecycle_archive_days() from public, anon, authenticated, service_role;
revoke all on function public.internal_lifecycle_total_days() from public, anon, authenticated, service_role;
revoke all on function public.internal_applicant_qualifying_activity(uuid) from public, anon, authenticated, service_role;
revoke all on function public.internal_applicant_inactive_since(uuid, timestamptz) from public, anon, authenticated, service_role;
revoke all on function public.internal_reconciled_inactive_since(uuid) from public, anon, authenticated, service_role;
revoke all on function public.internal_lifecycle_inactivity(timestamptz, timestamptz) from public, anon, authenticated, service_role;

-- =======================================================================
-- 3b) Name search shared by Aktualisierung, Kommunikationsverlauf and Exportverlauf
-- =======================================================================
-- Case-insensitive, whitespace-tolerant (any run of blanks incl. no-break space), German characters folded
-- (ä ö ü ß = ae oe ue ss on both sides, so "Müller" and "Mueller" find each other). Every word of the term must
-- occur in "first last" or "last first", which covers partial names, full names and either name order.
create function public.internal_search_normalize(p_text text)
returns text
language sql
immutable
set search_path = ''
as $$
  select btrim(regexp_replace(
    replace(replace(replace(replace(replace(replace(replace(lower(coalesce(p_text, '')), 'ä', 'ae'), 'ö', 'oe'), 'ü', 'ue'), 'ß', 'ss'),
            chr(160), ' '), chr(8239), ' '), chr(9), ' '),
    '\s+', ' ', 'g'));
$$;

create function public.internal_name_search_match(p_first_name text, p_last_name text, p_term text)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select p_term is null
      or public.internal_search_normalize(p_term) = ''
      or not exists (
        select 1
        from unnest(string_to_array(public.internal_search_normalize(p_term), ' ')) t(token)
        where position(t.token in
          public.internal_search_normalize(coalesce(p_first_name, '') || ' ' || coalesce(p_last_name, '')) || ' ' ||
          public.internal_search_normalize(coalesce(p_last_name, '') || ' ' || coalesce(p_first_name, ''))) = 0
      );
$$;

revoke all on function public.internal_search_normalize(text) from public, anon, authenticated, service_role;
revoke all on function public.internal_name_search_match(text, text, text) from public, anon, authenticated, service_role;

-- =======================================================================
-- 4) Archive: stores the inactivity start. Same refusals as before.
-- =======================================================================
drop function public.internal_archive_applicant(uuid, text, uuid, text);
create function public.internal_archive_applicant(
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

revoke all on function public.internal_archive_applicant(uuid, text, uuid, text, timestamptz) from public, anon, authenticated, service_role;

-- The job body passes its evaluation time through, so the stored inactivity start matches the run.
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

-- Due for automatic archiving: the Gate B rule without the open-work block and with the qualifying-activity clock.
-- Safeguards that remain: a current successful export exists (an applicant that was never exported stays in
-- Bewerber:innen: their submitted data has not reached zvoove and is never archived away), no unresolved partial
-- export, current export data, and p_days full days since the last QUALIFYING activity (not since an export).
create or replace function public.internal_applicants_due_for_auto_archive(
  p_now timestamptz,
  p_days integer,
  p_applicant_ids uuid[] default null
)
returns table (applicant_id uuid, export_completed_at timestamptz)
language sql
stable
security definer
set search_path = ''
as $$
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
    and public.internal_applicant_export_currency(a.id) = 'current'
    and public.internal_applicant_qualifying_activity(a.id) + make_interval(hours => p_days * 24) <= p_now
  order by x.completed_at, a.id;
$$;

revoke all on function public.internal_applicants_due_for_auto_archive(timestamptz, integer, uuid[]) from public, anon, authenticated, service_role;

-- Open Office work, as the Aktualisierung queue and the destination see it. 20261124090000 defined this for
-- non-archived applicants only; the destination needs it for archived ones, so the archive filter becomes a
-- parameter (default: archived applicants count).
drop function public.internal_applicant_has_open_office_work(uuid);
create function public.internal_applicant_has_open_office_work(p_applicant_id uuid, p_include_archived boolean default true)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select
    exists (
      select 1 from public.internal_office_open_issues(array[p_applicant_id], p_include_archived)
    )
    or exists (
      select 1 from public.applicant_information_requests r
      where r.applicant_id = p_applicant_id and r.resolved_at is null
    )
    or exists (
      select 1
      from public.applicants a
      join public.applicant_office_workflow w on w.applicant_id = a.id
      where a.id = p_applicant_id
        and a.status = 'submitted'
        and w.status in ('missing_info_requested', 'supplied')
    );
$$;

revoke all on function public.internal_applicant_has_open_office_work(uuid, boolean) from public, anon, authenticated, service_role;

-- Open issues now include requests still awaiting the applicant (same function, same signature).
create or replace function public.internal_office_open_issues(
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
    and (p_include_archived or not exists (select 1 from public.applicant_archives ar where ar.applicant_id = a.id))
  union all
  -- an information request still waiting for the applicant's answer is open work too (it also keeps an applicant in
  -- Aufbewahrung), so Archiv / Aufbewahrung rows show it; it is not an Aktualisierung entry (nothing for Office to do yet)
  select r.applicant_id, 'information_request'::text, null::text, 'awaiting'::text, 'awaiting_applicant'::text,
         r.created_at, r.id
  from public.applicant_information_requests r
  join public.applicants a on a.id = r.applicant_id
  where r.applicant_id = any(coalesce(p_applicant_ids, '{}'::uuid[]))
    and r.answered_at is null
    and r.resolved_at is null
    and a.status = 'submitted'
    and not exists (select 1 from public.applicant_operational_outcomes oo where oo.applicant_id = a.id)
    and (p_include_archived or not exists (select 1 from public.applicant_archives ar where ar.applicant_id = a.id));
$$;

-- =======================================================================
-- 5) Destination and routing (Archiv -> Aufbewahrung | Löschprüfung)
-- =======================================================================
-- The destination an archived applicant belongs to at p_now. Pure read, no side effect.
--   inactivity < total days                         -> archive
--   open Office work | unreleased hold | partial    -> retention
--   otherwise                                       -> deletion_review
create function public.internal_applicant_lifecycle_destination(p_applicant_id uuid, p_now timestamptz default now())
returns text
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_ar public.applicant_archives%rowtype;
begin
  select * into v_ar from public.applicant_archives ar where ar.applicant_id = p_applicant_id;
  if not found then
    return null;
  end if;
  if coalesce(v_ar.inactive_since, v_ar.archived_at) + make_interval(hours => public.internal_lifecycle_total_days() * 24) > p_now then
    return 'archive';
  end if;
  if public.internal_applicant_has_open_office_work(p_applicant_id)
     or exists (select 1 from public.applicant_retention_holds h where h.applicant_id = p_applicant_id and h.released_at is null)
     or public.internal_applicant_has_unresolved_partial_export(p_applicant_id)
     or coalesce((select e.in_flight from public.internal_applicant_export_state(p_applicant_id) e), false)
  then
    return 'retention';
  end if;
  return 'deletion_review';
end;
$$;

revoke all on function public.internal_applicant_lifecycle_destination(uuid, timestamptz) from public, anon, authenticated, service_role;

-- The stage an applicant is shown in. Moving INTO Löschprüfung is the job's decision, but the box that gates any
-- future deletion review is re-validated on every read: a stored deletion_review whose conditions no longer hold
-- (new hold, new unresolved issue, export in flight) is shown as retention at once, so Löschprüfung can never
-- list a stale or incorrectly eligible applicant. Moving out of Aufbewahrung is the job's decision (daily).
create function public.internal_effective_lifecycle_stage(p_applicant_id uuid, p_stored text, p_now timestamptz default now())
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select case
    when p_stored = 'deletion_review'
      then coalesce(nullif(public.internal_applicant_lifecycle_destination(p_applicant_id, p_now), 'archive'), 'deletion_review')
    else p_stored
  end;
$$;

revoke all on function public.internal_effective_lifecycle_stage(uuid, text, timestamptz) from public, anon, authenticated, service_role;

-- One audited transition. Idempotent (a second call finds the stage already set), serialized by the applicant
-- and archive row locks, never moves back to 'archive', never moves while an export is in flight.
-- Outcomes: moved | unchanged | export_in_flight | not_archived | not_found
create function public.internal_route_applicant_lifecycle(p_applicant_id uuid, p_now timestamptz default now())
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ar public.applicant_archives%rowtype;
  v_dest text;
begin
  perform 1 from public.applicants a where a.id = p_applicant_id for update;
  if not found then
    return 'not_found';
  end if;

  select * into v_ar from public.applicant_archives ar where ar.applicant_id = p_applicant_id for update;
  if not found then
    return 'not_archived';
  end if;

  v_dest := public.internal_applicant_lifecycle_destination(p_applicant_id, p_now);
  if v_dest is null or v_dest = 'archive' or v_dest = v_ar.lifecycle_stage then
    return 'unchanged';
  end if;

  if coalesce((select s.in_flight from public.internal_applicant_export_state(p_applicant_id) s), false) then
    return 'export_in_flight';
  end if;

  update public.applicant_archives ar
  set lifecycle_stage = v_dest, stage_changed_at = now()
  where ar.applicant_id = p_applicant_id;

  insert into public.applicant_archive_events (applicant_id, event_type, period_archived_at, from_stage, to_stage, trigger_event, reason)
  values (
    p_applicant_id, 'stage_changed', v_ar.archived_at, v_ar.lifecycle_stage, v_dest, 'lifecycle_routing',
    case v_dest
      when 'retention' then 'Aufbewahrung: offene Punkte, Sperre oder offener Export'
      else 'Löschprüfung: keine offenen Punkte und keine Aufbewahrungspflicht'
    end
  );

  return 'moved';
end;
$$;

revoke all on function public.internal_route_applicant_lifecycle(uuid, timestamptz) from public, anon, authenticated, service_role;

-- The routing job. OFF by default (lifecycle_routing_enabled): it then only counts what it would move.
-- Bounded, advisory-locked, SKIP LOCKED, re-evaluated under the lock, safe to rerun.
create function public.internal_run_applicant_lifecycle_routing(
  p_batch_size integer default 100,
  p_now timestamptz default now(),
  p_applicant_ids uuid[] default null
)
returns table (run_id uuid, mode text, evaluated integer, routed integer, skipped_in_flight integer, skipped_other integer, failed integer)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_enabled boolean;
  v_mode text;
  v_run uuid;
  v_evaluated integer := 0;
  v_routed integer := 0;
  v_in_flight integer := 0;
  v_other integer := 0;
  v_failed integer := 0;
  v_row record;
  v_result text;
  v_total integer;
begin
  if p_batch_size is null or p_batch_size < 1 or p_batch_size > 500 then
    raise exception 'batch size must be between 1 and 500' using errcode = 'P0004';
  end if;

  if not pg_try_advisory_xact_lock(hashtext('applicant_lifecycle_routing')) then
    insert into public.applicant_lifecycle_job_runs (job, mode) values ('lifecycle_routing', 'locked') returning id into v_run;
    return query select v_run, 'locked'::text, 0, 0, 0, 0, 0;
    return;
  end if;

  select coalesce((select s.value = 'true' from public.applicant_lifecycle_settings s where s.key = 'lifecycle_routing_enabled'), false)
    into v_enabled;
  v_mode := case when v_enabled then 'route' else 'evaluate' end;
  v_total := public.internal_lifecycle_total_days();

  for v_row in
    select ar.applicant_id
    from public.applicant_archives ar
    where (p_applicant_ids is null or ar.applicant_id = any(p_applicant_ids))
      and coalesce(ar.inactive_since, ar.archived_at) + make_interval(hours => v_total * 24) <= p_now
      and public.internal_applicant_lifecycle_destination(ar.applicant_id, p_now) is distinct from ar.lifecycle_stage
    order by ar.archived_at, ar.applicant_id
    limit p_batch_size
  loop
    v_evaluated := v_evaluated + 1;
    if v_mode = 'route' then
      begin
        perform 1 from public.applicants a where a.id = v_row.applicant_id for update skip locked;
        if not found then
          v_other := v_other + 1;
          continue;
        end if;
        v_result := public.internal_route_applicant_lifecycle(v_row.applicant_id, p_now);
        if v_result = 'moved' then
          v_routed := v_routed + 1;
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

  insert into public.applicant_lifecycle_job_runs (job, mode, evaluated, routed, skipped_in_flight, skipped_other, failed)
  values ('lifecycle_routing', v_mode, v_evaluated, v_routed, v_in_flight, v_other, v_failed)
  returning id into v_run;

  return query select v_run, v_mode, v_evaluated, v_routed, v_in_flight, v_other, v_failed;
end;
$$;

revoke all on function public.internal_run_applicant_lifecycle_routing(integer, timestamptz, uuid[]) from public, anon, authenticated;
grant execute on function public.internal_run_applicant_lifecycle_routing(integer, timestamptz, uuid[]) to service_role;

-- =======================================================================
-- 6) Retention review + deletion gate follow the stage
-- =======================================================================
-- "Prüfung abschließen" is available to applicants in Aufbewahrung that still have an unresolved issue.
-- It records an Office decision; it never moves the applicant and never authorizes deletion.
create or replace function public.internal_retention_review_outstanding(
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
        and public.internal_effective_lifecycle_stage(ar.applicant_id, ar.lifecycle_stage, p_now) = 'retention'
    )
    and exists (select 1 from public.internal_office_open_issues(array[p_applicant_id], true))
    and not exists (
      select 1
      from public.applicant_retention_reviews r
      join public.applicant_archives ar on ar.applicant_id = r.applicant_id and ar.archived_at = r.period_archived_at
      where r.applicant_id = p_applicant_id and r.status = 'resolved'
    );
$$;

-- The only gate any future deletion step may consult. There is no deletion function: this returns
-- permitted = false unless every safeguard holds, and retention_deletion_enabled is 'false'.
create or replace function public.internal_retention_deletion_gate(p_applicant_id uuid)
returns table (permitted boolean, reason text)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_handoff text;
  v_stage text;
begin
  select public.internal_effective_lifecycle_stage(ar.applicant_id, ar.lifecycle_stage) into v_stage
  from public.applicant_archives ar where ar.applicant_id = p_applicant_id;
  if v_stage is null then
    return query select false, 'not_archived'::text;
    return;
  end if;

  select h.status into v_handoff
  from public.applicant_retention_handoffs h
  join public.applicant_archives ar on ar.applicant_id = h.applicant_id and ar.archived_at = h.period_archived_at
  where h.applicant_id = p_applicant_id and h.period_closed_at is null;

  -- specific refusals first (they say why), the stage and the flag last
  if public.internal_retention_review_outstanding(p_applicant_id) then
    return query select false, 'retention_review_open'::text;
  elsif exists (select 1 from public.applicant_retention_holds h where h.applicant_id = p_applicant_id and h.released_at is null) then
    return query select false, 'legal_hold'::text;
  elsif public.internal_retention_assessment(p_applicant_id) ->> 'export_in_flight' = 'true' then
    return query select false, 'export_in_flight'::text;
  elsif v_stage <> 'deletion_review' then
    return query select false, 'not_in_deletion_review'::text;
  elsif not coalesce((select s.value = 'true' from public.applicant_lifecycle_settings s where s.key = 'retention_deletion_enabled'), false) then
    return query select false, 'deletion_not_authorized'::text;
  elsif v_handoff is null then
    return query select false, 'no_handoff'::text;
  else
    return query select true, 'permitted'::text;
  end if;
end;
$$;

-- =======================================================================
-- 7) Archiv / Aufbewahrung / Löschprüfung = the stage, one scope for counts and tables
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

revoke all on function public.office_list_archived_applicants(text, text, integer, integer, public.branch_enum, text) from public, anon, authenticated;
grant execute on function public.office_list_archived_applicants(text, text, integer, integer, public.branch_enum, text) to service_role;

-- Lifecycle location of an applicant, for the detail page and any list.
drop function public.office_get_archive_states(uuid[], public.branch_enum);
create function public.office_get_archive_states(
  p_applicant_ids uuid[],
  p_office_branch public.branch_enum
)
returns table (
  applicant_id uuid,
  archived_at timestamptz,
  archive_source text,
  archive_reason text,
  retention_status text,
  lifecycle_stage text,
  inactive_since timestamptz,
  inactivity_days numeric,
  credited_archive_days numeric,
  remaining_archive_days numeric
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
  select ar.applicant_id, ar.archived_at, ar.source, ar.reason,
    case st.stage when 'archive' then 'archived_waiting' when 'retention' then 'due' else 'handed_off' end,
    st.stage,
    coalesce(ar.inactive_since, ar.archived_at),
    i.inactivity_days, i.credited_archive_days, i.remaining_archive_days
  from public.applicant_archives ar
  join public.applicant_profiles p on p.applicant_id = ar.applicant_id
  cross join lateral public.internal_lifecycle_inactivity(coalesce(ar.inactive_since, ar.archived_at), now()) i
  cross join lateral (select public.internal_effective_lifecycle_stage(ar.applicant_id, ar.lifecycle_stage, now()) as stage) st
  where ar.applicant_id = any(p_applicant_ids) and p.branch = p_office_branch;
end;
$$;

revoke all on function public.office_get_archive_states(uuid[], public.branch_enum) from public, anon, authenticated;
grant execute on function public.office_get_archive_states(uuid[], public.branch_enum) to service_role;

-- =======================================================================
-- 8) Aktualisierung: issue visibility is independent of the lifecycle location
-- =======================================================================
drop function public.office_get_document_update_queue(public.branch_enum);
create function public.office_get_document_update_queue(
  p_office_branch public.branch_enum default null,
  p_search text default null
)
returns table (
  applicant_id uuid,
  first_name text,
  last_name text,
  needs_review boolean,
  notification_failed boolean,
  last_activity_at timestamptz,
  documents jsonb,
  workflow_status text,
  information_responses jsonb,
  exported boolean,
  lifecycle_stage text
)
language plpgsql
security definer
set search_path = ''
stable
as $$
#variable_conflict use_column
begin
  if p_office_branch is null then
    raise exception 'office branch is required' using errcode = 'P0004';
  end if;

  return query
  with listed as (
    select * from public.internal_office_document_issue_rows(p_office_branch, null, true)
  ),
  agg as (
    select
      l.applicant_id,
      l.first_name,
      l.last_name,
      bool_or(l.state = 'submitted') as needs_review,
      bool_or(l.notification_failed) as notification_failed,
      max(l.since) as last_activity_at,
      jsonb_agg(
        jsonb_build_object(
          'requirement_id', l.requirement_id,
          'document_type', l.document_type,
          'state', l.state,
          'reason', l.reason,
          'notification_failed', l.notification_failed,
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
      and not exists (select 1 from public.applicant_operational_outcomes oo where oo.applicant_id = a.id)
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
      and not exists (select 1 from public.applicant_operational_outcomes oo where oo.applicant_id = a.id)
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
      coalesce(s.items, '[]'::jsonb) as information_responses,
      exists (
        select 1 from public.applicant_zvoove_export_attempts t
        where t.applicant_id = coalesce(b.applicant_id, s.applicant_id)
          and t.status in ('success', 'already_current', 'partial_success')
          and t.resolved_at is not null
      ) as exported,
      (select public.internal_effective_lifecycle_stage(ar.applicant_id, ar.lifecycle_stage, now())
         from public.applicant_archives ar
        where ar.applicant_id = coalesce(b.applicant_id, s.applicant_id)) as lifecycle_stage
    from base b
    full join responses s on s.applicant_id = b.applicant_id
  ) q
  where public.internal_name_search_match(q.first_name, q.last_name, p_search)
  order by q.needs_review desc,
           q.notification_failed desc,
           q.last_activity_at desc nulls last,
           q.applicant_id;
end;
$$;

revoke all on function public.office_get_document_update_queue(public.branch_enum, text) from public;
revoke all on function public.office_get_document_update_queue(public.branch_enum, text) from anon;
revoke all on function public.office_get_document_update_queue(public.branch_enum, text) from authenticated;
grant execute on function public.office_get_document_update_queue(public.branch_enum, text) to service_role;

-- =======================================================================
-- 9) Historical reconciliation (manual, owner-run, idempotent)
-- =======================================================================
-- Credits the inactivity that preceded the archive to rows archived before this migration (inactive_since is
-- null). p_dry_run = true (default) only reports. The real run writes inactive_since once per row and one
-- 'inactivity_credited' audit event; rows that already have inactive_since are skipped, nothing is duplicated,
-- no archive row is created or removed, and the stage is not touched (the routing job does that, when enabled).
-- No API role may execute it.
create function public.internal_reconcile_applicant_lifecycle(
  p_dry_run boolean default true,
  p_applicant_ids uuid[] default null
)
returns table (applicant_id uuid, archived_at timestamptz, inactive_since timestamptz, credited_archive_days numeric, outcome text)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row record;
  v_since timestamptz;
  v_credit numeric;
begin
  for v_row in
    select ar.applicant_id as id, ar.archived_at as at
    from public.applicant_archives ar
    where ar.inactive_since is null
      and (p_applicant_ids is null or ar.applicant_id = any(p_applicant_ids))
    order by ar.archived_at, ar.applicant_id
  loop
    v_since := public.internal_reconciled_inactive_since(v_row.id);
    v_credit := round(greatest(0, extract(epoch from (v_row.at - v_since)) / 86400.0)::numeric, 2);
    if p_dry_run then
      applicant_id := v_row.id; archived_at := v_row.at; inactive_since := v_since; credited_archive_days := v_credit; outcome := 'would_credit';
      return next;
      continue;
    end if;

    perform 1 from public.applicants a where a.id = v_row.id for update;
    update public.applicant_archives ar set inactive_since = v_since
    where ar.applicant_id = v_row.id and ar.inactive_since is null and ar.archived_at = v_row.at;
    if found then
      insert into public.applicant_archive_events (applicant_id, event_type, period_archived_at, trigger_event, reason)
      values (v_row.id, 'inactivity_credited', v_row.at, 'reconcile',
              'Inaktivität vor der Archivierung angerechnet: seit ' || to_char(v_since at time zone 'Europe/Berlin', 'YYYY-MM-DD HH24:MI'));
      applicant_id := v_row.id; archived_at := v_row.at; inactive_since := v_since; credited_archive_days := v_credit; outcome := 'credited';
    else
      applicant_id := v_row.id; archived_at := v_row.at; inactive_since := null; credited_archive_days := 0; outcome := 'skipped';
    end if;
    return next;
  end loop;
end;
$$;

revoke all on function public.internal_reconcile_applicant_lifecycle(boolean, uuid[]) from public, anon, authenticated, service_role;

-- =======================================================================
-- 10) Read-only impact preview (counts only, no applicant data)
-- =======================================================================
create function public.internal_lifecycle_v2_preview(
  p_now timestamptz default now(),
  p_applicant_ids uuid[] default null
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_arch integer := public.internal_lifecycle_archive_days();
  v_total integer := public.internal_lifecycle_total_days();
  v_result jsonb;
begin
  with base as (
    select a.id as applicant_id,
           (select max(t.resolved_at) from public.applicant_zvoove_export_attempts t
             where t.applicant_id = a.id and t.status in ('success', 'already_current') and t.resolved_at is not null) as exported_at,
           ar.applicant_id is not null as archived,
           ar.lifecycle_stage as stage
    from public.applicants a
    left join public.applicant_archives ar on ar.applicant_id = a.id
    where p_applicant_ids is null or a.id = any(p_applicant_ids)
  ),
  ev as (
    select b.*,
      public.internal_applicant_has_open_office_work(b.applicant_id) as open_work,
      (exists (select 1 from public.applicant_retention_holds h where h.applicant_id = b.applicant_id and h.released_at is null)
        or public.internal_applicant_has_unresolved_partial_export(b.applicant_id)) as obligation,
      coalesce((select s.in_flight from public.internal_applicant_export_state(b.applicant_id) s), false) as in_flight,
      exists (select 1 from public.internal_applicants_due_for_auto_archive(p_now, v_arch, array[b.applicant_id])) as due,
      case when b.archived then public.internal_reconciled_inactive_since(b.applicant_id)
           else public.internal_applicant_inactive_since(b.applicant_id, p_now) end as since
    from base b
  ),
  proj as (
    select ev.*,
      case
        when not ev.archived and not (ev.due and not ev.in_flight) then 'active'
        when ev.since + make_interval(hours => v_total * 24) > p_now then 'archive'
        when ev.open_work or ev.obligation then 'retention'
        else 'deletion_review'
      end as projected
    from ev
  )
  select jsonb_build_object(
    'archive_days', v_arch,
    'total_days', v_total,
    'applicants_total', (select count(*) from proj),
    'never_exported_active', (select count(*) from proj where not archived and exported_at is null),
    'currently_archived', (select count(*) from proj where archived),
    'currently_by_stage', jsonb_build_object(
      'archive', (select count(*) from proj where stage = 'archive'),
      'retention', (select count(*) from proj where stage = 'retention'),
      'deletion_review', (select count(*) from proj where stage = 'deletion_review')),
    'newly_archivable_now', (select count(*) from proj where not archived and due and not in_flight),
    'projected', jsonb_build_object(
      'active', (select count(*) from proj where projected = 'active'),
      'archive', (select count(*) from proj where projected = 'archive'),
      'retention', (select count(*) from proj where projected = 'retention'),
      'deletion_review', (select count(*) from proj where projected = 'deletion_review')),
    'with_open_office_work', (select count(*) from proj where open_work),
    'with_open_office_work_projected_archived', (select count(*) from proj where open_work and projected <> 'active'),
    'archived_without_inactivity_credit', (select count(*) from public.applicant_archives ar
        where ar.inactive_since is null and (p_applicant_ids is null or ar.applicant_id = any(p_applicant_ids)))
  ) into v_result;
  return v_result;
end;
$$;

revoke all on function public.internal_lifecycle_v2_preview(timestamptz, uuid[]) from public, anon, authenticated;
grant execute on function public.internal_lifecycle_v2_preview(timestamptz, uuid[]) to service_role;

-- The Gate B preview without the open-work bucket: open Office work no longer excludes anyone.
create or replace function public.internal_office_lifecycle_preview(
  p_now timestamptz default now(),
  p_applicant_ids uuid[] default null
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_days integer;
  v_ret_days integer;
  v_result jsonb;
begin
  select coalesce((select s.value::integer from public.applicant_lifecycle_settings s where s.key = 'office_inactivity_archive_days'), 5) into v_days;
  select coalesce((select s.value::integer from public.applicant_lifecycle_settings s where s.key = 'retention_handoff_days'), 30) into v_ret_days;

  with exported as (
    select a.id as applicant_id,
           (select max(t.resolved_at) from public.applicant_zvoove_export_attempts t
             where t.applicant_id = a.id and t.status in ('success', 'already_current') and t.resolved_at is not null) as completed_at
    from public.applicants a
    where p_applicant_ids is null or a.id = any(p_applicant_ids)
  ),
  ex as (
    select e.applicant_id, e.completed_at,
           exists (select 1 from public.applicant_archives ar where ar.applicant_id = e.applicant_id) as archived,
           public.internal_applicant_qualifying_activity(e.applicant_id) as last_activity,
           coalesce((select s.in_flight from public.internal_applicant_export_state(e.applicant_id) s), false) as in_flight,
           public.internal_applicant_export_currency(e.applicant_id) as currency
    from exported e
    where e.completed_at is not null
  ),
  classified as (
    select ex.*,
      case
        when ex.archived then 'already_archived'
        when ex.in_flight then 'export_in_flight'
        when ex.currency <> 'current' then 'export_not_current'
        when coalesce(ex.last_activity, ex.completed_at) + make_interval(days => v_days) > p_now then 'recent_activity'
        else 'eligible'
      end as bucket
    from ex
  ),
  issues as (
    select distinct i.applicant_id
    from (select b from unnest(enum_range(null::public.branch_enum)) b) br
    cross join lateral public.internal_office_document_issue_rows(br.b, p_applicant_ids, true) i
  )
  select jsonb_build_object(
    'inactivity_days', v_days,
    'exported', (select count(*) from classified),
    'eligible', (select count(*) from classified where bucket = 'eligible'),
    'already_archived', (select count(*) from classified where bucket = 'already_archived'),
    'excluded_recent_activity', (select count(*) from classified where bucket = 'recent_activity'),
    'excluded_export_in_flight', (select count(*) from classified where bucket = 'export_in_flight'),
    'excluded_export_not_current', (select count(*) from classified where bucket = 'export_not_current'),
    'with_unresolved_document_issues', (select count(*) from classified c where c.applicant_id in (select applicant_id from issues)),
    'eligible_with_unresolved_document_issues',
      (select count(*) from classified c where c.bucket = 'eligible' and c.applicant_id in (select applicant_id from issues)),
    'retention_days', v_ret_days,
    'would_enter_retention_handoff', (
      select count(*) from public.applicant_archives ar
      where (p_applicant_ids is null or ar.applicant_id = any(p_applicant_ids))
        and ar.archived_at + make_interval(days => v_ret_days) <= p_now),
    'archived_total', (
      select count(*) from public.applicant_archives ar where p_applicant_ids is null or ar.applicant_id = any(p_applicant_ids))
  ) into v_result;

  return v_result;
end;
$$;

revoke all on function public.internal_office_lifecycle_preview(timestamptz, uuid[]) from public, anon, authenticated;
grant execute on function public.internal_office_lifecycle_preview(timestamptz, uuid[]) to service_role;

-- =======================================================================
-- 11) Name search for Kommunikationsverlauf and Exportverlauf (new optional last parameter)
-- =======================================================================
drop function public.office_list_export_activity(integer, integer, public.branch_enum);
create function public.office_list_export_activity(
  p_page integer default 1,
  p_page_size integer default 25,
  p_office_branch public.branch_enum default null,
  p_search text default null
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
  with entries as (
    select
      'zip'::text as kind,
      h.id as entry_id,
      h.applicant_id,
      h.generated_at as occurred_at,
      h.generated_by as actor_id,
      h.generated_filename,
      h.export_version,
      null::text as status,
      null::text as error_code,
      null::text as personalnummer,
      null::text[] as attempted_fields,
      null::text as scope
    from public.applicant_export_history h
    join public.applicant_profiles p on p.applicant_id = h.applicant_id
    where p.branch = p_office_branch
      and public.internal_name_search_match(p.first_name, p.last_name, p_search)

    union all

    select
      'zvoove'::text,
      a.id,
      a.applicant_id,
      a.created_at,
      a.initiated_by,
      null::text,
      null::integer,
      a.status,
      a.error_code,
      a.personalnummer,
      a.attempted_fields,
      a.scope
    from public.applicant_zvoove_export_attempts a
    join public.applicant_profiles p on p.applicant_id = a.applicant_id
    where p.branch = p_office_branch
      and public.internal_name_search_match(p.first_name, p.last_name, p_search)
  ),
  counted as (
    select count(*) as row_count from entries
  ),
  paged as (
    select e.*
    from entries e
    order by e.occurred_at desc, e.kind asc, e.entry_id desc
    limit p_page_size
    offset v_offset
  ),
  enriched as (
    select
      pg.kind,
      pg.entry_id,
      pg.occurred_at,
      jsonb_build_object(
        'kind', pg.kind,
        'entry_id', pg.entry_id,
        'applicant_id', pg.applicant_id,
        'first_name', p.first_name,
        'last_name', p.last_name,
        'occurred_at', pg.occurred_at,
        'actor_name', u.full_name,
        'generated_filename', pg.generated_filename,
        'export_version', pg.export_version,
        'status', pg.status,
        'scope', pg.scope,
        'error_code', pg.error_code,
        'personalnummer', pg.personalnummer,
        'attempted_fields', pg.attempted_fields,
        'documents_total', docs.documents_total,
        'documents_succeeded', docs.documents_succeeded,
        'documents_failed', docs.documents_failed,
        'documents_reconciliation_required', docs.documents_reconciliation_required
      ) as item
    from paged pg
    join public.applicant_profiles p on p.applicant_id = pg.applicant_id
    left join public.office_users u on u.id = pg.actor_id
    left join lateral (
      select
        count(*) as documents_total,
        count(*) filter (where d.status = 'success') as documents_succeeded,
        count(*) filter (where d.status = 'failed') as documents_failed,
        count(*) filter (where d.status = 'reconciliation_required') as documents_reconciliation_required
      from public.applicant_zvoove_document_exports d
      where d.export_attempt_id = pg.entry_id
    ) docs on pg.kind = 'zvoove'
  )
  select
    coalesce(
      (select jsonb_agg(en.item order by en.occurred_at desc, en.kind asc, en.entry_id desc) from enriched en),
      '[]'::jsonb
    ) as items,
    (select c.row_count from counted c) as total_count;
end;
$$;

revoke all on function public.office_list_export_activity(integer, integer, public.branch_enum, text) from public, anon, authenticated;
grant execute on function public.office_list_export_activity(integer, integer, public.branch_enum, text) to service_role;

drop function public.office_list_document_reminder_history(integer, integer, public.branch_enum);
create function public.office_list_document_reminder_history(
  p_page integer default 1,
  p_page_size integer default 25,
  p_office_branch public.branch_enum default null,
  p_search text default null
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
      and public.internal_name_search_match(p.first_name, p.last_name, p_search)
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
      coalesce(u.full_name, case when lu.id is not null then 'Lohn: ' || lu.full_name end) as sent_by_name,
      r.created_at,
      r.sent_at
    from public.applicant_document_reminders r
    join public.applicant_profiles p on p.applicant_id = r.applicant_id
    left join public.office_users u on u.id = r.sent_by
    left join public.lohn_users lu on lu.id = r.sent_by and r.source = 'lohn'
    where p.branch = p_office_branch
      and public.internal_name_search_match(p.first_name, p.last_name, p_search)
    order by r.created_at desc, r.id desc
    limit p_page_size
    offset v_offset
  )
  select
    coalesce((select jsonb_agg(row_to_json(paged)) from paged), '[]'::jsonb) as items,
    (select row_count from counted) as total_count;
end;
$$;

revoke all on function public.office_list_document_reminder_history(integer, integer, public.branch_enum, text) from public, anon, authenticated;
grant execute on function public.office_list_document_reminder_history(integer, integer, public.branch_enum, text) to service_role;
