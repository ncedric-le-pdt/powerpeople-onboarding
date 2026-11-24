-- Applicant lifecycle v2: recovery script (roll-forward oriented). Nothing here deletes data and nothing here is a
-- blanket reset of stages. Run in ONE transaction with psql; read the report before committing.
--
-- What it does
--   1. switches lifecycle routing off (no further stage moves);
--   2. restores the Gate B archive eligibility function and the Gate B reactivation classification, so a previous
--      application build behaves as before (open Office work blocks archiving again, Office-side events reactivate);
--   3. reports what routing moved;
--   4. ONLY when the session variable lifecycle.rewind_since is set: moves back to 'archive' exactly the rows whose
--      routing move happened at or after that time, one audit event each (trigger_event 'rollback'). Without the
--      variable nothing is moved. Rows archived or moved before that time, and every audit event, are untouched.
-- What it deliberately does NOT do: drop the new columns / events / functions (the previous build ignores them, and
-- dropping would lose audit history), re-create archive rows, or touch retention_deletion_enabled.
--
-- Usage (example: undo the moves of the last 24 hours)
--   begin;
--   select set_config('lifecycle.rewind_since', (now() - interval '24 hours')::text, true);
--   \i docs/applicant-lifecycle-v2-rollback.sql
--   -- inspect the report, then: commit;   (or rollback;)

update public.applicant_lifecycle_settings set value = 'false', updated_at = now() where key = 'lifecycle_routing_enabled';

-- Gate B eligibility (20261124090000): open Office work blocks, the clock is export / Office activity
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
    and not public.internal_office_activity_ambiguous(a.id)
    and not public.internal_applicant_has_open_office_work(a.id)
    and greatest(x.completed_at, coalesce(public.internal_office_last_activity(a.id), x.completed_at))
          + make_interval(days => p_days) <= p_now
  order by x.completed_at, a.id;
$$;

revoke all on function public.internal_applicants_due_for_auto_archive(timestamptz, integer, uuid[]) from public, anon, authenticated, service_role;

-- Gate B reactivation classification
update public.applicant_office_activity_event_types
set reactivates = true
where event_type in ('office_document_approved', 'office_document_rejected', 'lohn_document_rejected',
                     'office_document_requested', 'office_data_correction');

-- Report: stage moves made by the routing job (read-only)
select e.applicant_id, e.from_stage, e.to_stage, e.created_at as moved_at
from public.applicant_archive_events e
where e.event_type = 'stage_changed' and e.trigger_event = 'lifecycle_routing'
order by e.created_at;

-- Targeted rewind, only with lifecycle.rewind_since
do $rewind$
declare
  v_since timestamptz := nullif(current_setting('lifecycle.rewind_since', true), '')::timestamptz;
  v_row record;
  v_count integer := 0;
begin
  if v_since is null then
    raise notice 'lifecycle.rewind_since not set: no stage was moved back';
    return;
  end if;
  for v_row in
    select ar.applicant_id, ar.archived_at, ar.lifecycle_stage
    from public.applicant_archives ar
    where ar.lifecycle_stage <> 'archive'
      and exists (select 1 from public.applicant_archive_events e
                   where e.applicant_id = ar.applicant_id and e.period_archived_at = ar.archived_at
                     and e.event_type = 'stage_changed' and e.trigger_event = 'lifecycle_routing')
      -- the first routing move of the CURRENT period is not older than the cut-off
      and (select min(e.created_at) from public.applicant_archive_events e
            where e.applicant_id = ar.applicant_id and e.period_archived_at = ar.archived_at
              and e.event_type = 'stage_changed' and e.trigger_event = 'lifecycle_routing') >= v_since
    order by ar.archived_at, ar.applicant_id
    for update of ar
  loop
    update public.applicant_archives set lifecycle_stage = 'archive', stage_changed_at = now() where applicant_id = v_row.applicant_id;
    insert into public.applicant_archive_events (applicant_id, event_type, period_archived_at, from_stage, to_stage, trigger_event, reason)
    values (v_row.applicant_id, 'stage_changed', v_row.archived_at, v_row.lifecycle_stage, 'archive', 'rollback',
            'Zurückgesetzt durch Wiederherstellungsskript (Routing seit ' || v_since::text || ')');
    v_count := v_count + 1;
  end loop;
  raise notice 'rewound % archive rows to stage archive', v_count;
end
$rewind$;
