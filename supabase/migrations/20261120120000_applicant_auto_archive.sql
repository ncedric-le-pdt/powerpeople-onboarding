-- TASK3-PR4: automatic archive 10 calendar days after a successful export.
--
-- internal_run_applicant_auto_archive is the job body. It archives (through
-- the PR3 internal_archive_applicant, so every archive is audited and
-- idempotent) every applicant whose latest SUCCESSFUL direct zvoove export
-- (applicant_zvoove_export_attempts.resolved_at, status success /
-- already_current) completed at least N calendar days ago, N = 10 by default.
--
--   * Calendar days are counted on the Europe/Berlin date: an export completed
--     on 18 November becomes eligible on 28 November (from 00:00 Berlin).
--   * Never while an export is pending or uncertain (internal_archive_applicant
--     refuses), never for an already archived applicant.
--   * A restored applicant is not archived again until N calendar days after
--     the restore, so Wiederherstellen is not immediately undone; the new
--     archive then starts a new continuous archive period.
--   * Bounded batches, row locks with SKIP LOCKED plus a transaction-level
--     advisory lock make overlapping runs safe; reruns are idempotent.
--   * The job is OFF by default: with auto_archive_enabled = 'false' it only
--     EVALUATES (counts what it would archive) and archives nothing. Enabling
--     is a deliberate database-owner change, see the runbook.
--   * p_applicant_ids optionally restricts a run to specific applicants (used by
--     the tests so they never act on other data; the timer passes nothing).
--   * Every run is recorded in applicant_lifecycle_job_runs (counts only; no
--     applicant data).

create table public.applicant_lifecycle_settings (
  key text primary key,
  value text not null,
  updated_at timestamptz not null default now()
);

insert into public.applicant_lifecycle_settings (key, value) values
  ('auto_archive_enabled', 'false'),
  ('export_archive_days', '10');

create table public.applicant_lifecycle_job_runs (
  id uuid primary key default gen_random_uuid(),
  job text not null check (job in ('auto_archive')),
  mode text not null check (mode in ('evaluate', 'archive', 'locked')),
  started_at timestamptz not null default now(),
  evaluated integer not null default 0,
  archived integer not null default 0,
  skipped_in_flight integer not null default 0,
  skipped_other integer not null default 0,
  failed integer not null default 0
);

create index idx_applicant_lifecycle_job_runs_started on public.applicant_lifecycle_job_runs (job, started_at desc);

alter table public.applicant_lifecycle_settings enable row level security;
alter table public.applicant_lifecycle_job_runs enable row level security;
revoke all on table public.applicant_lifecycle_settings from public, anon, authenticated, service_role;
revoke all on table public.applicant_lifecycle_job_runs from public, anon, authenticated, service_role;
grant select on public.applicant_lifecycle_settings to service_role;
grant select on public.applicant_lifecycle_job_runs to service_role;

-- Applicants due for automatic archiving at p_now (read-only helper).
create function public.internal_applicants_due_for_auto_archive(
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
    and (x.completed_at at time zone 'Europe/Berlin')::date + p_days <= (p_now at time zone 'Europe/Berlin')::date
    and not exists (
      select 1 from public.applicant_archive_events e
      where e.applicant_id = a.id
        and e.event_type = 'restored'
        and (e.created_at at time zone 'Europe/Berlin')::date + p_days > (p_now at time zone 'Europe/Berlin')::date
    )
  order by x.completed_at, a.id;
$$;

revoke all on function public.internal_applicants_due_for_auto_archive(timestamptz, integer, uuid[]) from public, anon, authenticated, service_role;

create function public.internal_run_applicant_auto_archive(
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
  select coalesce((select s.value::integer from public.applicant_lifecycle_settings s where s.key = 'export_archive_days'), 10)
    into v_days;
  if v_days < 1 then
    raise exception 'export_archive_days must be >= 1' using errcode = 'P0004';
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
        -- Lock the applicant (skipping one a concurrent restore or export
        -- holds) and re-check eligibility under the lock, so a restore that
        -- commits between selection and archiving is never undone.
        perform 1 from public.applicants a where a.id = v_row.applicant_id for update skip locked;
        if not found
          or not exists (
            select 1 from public.internal_applicants_due_for_auto_archive(p_now, v_days, array[v_row.applicant_id])
          )
        then
          v_other := v_other + 1;
          continue;
        end if;
        v_result := public.internal_archive_applicant(v_row.applicant_id, 'auto_export', null);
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

revoke all on function public.internal_run_applicant_auto_archive(integer, timestamptz, uuid[]) from public, anon, authenticated;
grant execute on function public.internal_run_applicant_auto_archive(integer, timestamptz, uuid[]) to service_role;
