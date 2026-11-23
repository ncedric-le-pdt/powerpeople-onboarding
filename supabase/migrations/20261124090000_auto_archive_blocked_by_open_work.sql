-- Automatic archive: unresolved Office work blocks it.
--
-- Until now missing documents and open Office issues never blocked automatic archiving
-- (20261122090000_archive_retention_review.sql said so explicitly). A production preview showed the
-- consequence: of 47 eligible applicants, 31 still had unresolved document issues and archiving them would
-- have removed them from the Aktualisierung queue. The decision is reversed here, and only here.
--
-- Rule added to internal_applicants_due_for_auto_archive (everything else unchanged: the 5-day inactivity
-- rule, current export, ambiguity, partial export, batch limit, job body, in-flight and lock checks):
--   an applicant with open Office work is not due. Open Office work is
--     * an issue from internal_office_open_issues, the one definition of "unresolved issue" shared by Archiv,
--       Retention and the deletion gate: a missing / requested / rejected / awaiting-review document
--       (internal_office_document_issue_rows, which already applies applicability, Nicht erforderlich and
--       Erledigt) or an information request that was answered and not yet resolved by Office;
--     * an information request still awaiting the applicant's answer (the existing 'awaiting' state of
--       office_get_applicant_information_requests: answered_at null, resolved_at null);
--     * the Aktualisierung queue's own workflow predicate for submitted applicants: workflow status
--       missing_info_requested or supplied.
--   Resolving the work (Erledigt, Nicht erforderlich, a review, resolving the request) makes the applicant
--   due again, 5 inactive days permitting; nothing is archived or changed here.
--
-- internal_office_lifecycle_preview now reports the same rule: a new bucket excluded_open_work (checked after
-- the inactivity window, so excluded_recent_activity keeps its meaning) and eligible counts only applicants
-- the job would really archive. eligible_with_unresolved_document_issues stays as an invariant (always 0).
--
-- No setting is changed: auto_archive_enabled, retention_handoff_enabled and retention_deletion_enabled stay as
-- they are (off by default). Retention and deletion logic are untouched.

create function public.internal_applicant_has_open_office_work(p_applicant_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select
    exists (
      select 1 from public.internal_office_open_issues(array[p_applicant_id], false)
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

revoke all on function public.internal_applicant_has_open_office_work(uuid) from public, anon, authenticated, service_role;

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
           public.internal_office_activity_ambiguous(e.applicant_id) as ambiguous,
           public.internal_office_last_activity(e.applicant_id) as last_activity,
           coalesce((select s.in_flight from public.internal_applicant_export_state(e.applicant_id) s), false) as in_flight,
           public.internal_applicant_export_currency(e.applicant_id) as currency,
           public.internal_applicant_has_open_office_work(e.applicant_id) as open_work
    from exported e
    where e.completed_at is not null
  ),
  classified as (
    select ex.*,
      case
        when ex.archived then 'already_archived'
        when ex.ambiguous then 'ambiguous_activity'
        when ex.in_flight then 'export_in_flight'
        when ex.currency <> 'current' then 'export_not_current'
        when greatest(ex.completed_at, coalesce(ex.last_activity, ex.completed_at)) + make_interval(days => v_days) > p_now then 'recent_activity'
        when ex.open_work then 'open_work'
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
    'excluded_open_work', (select count(*) from classified where bucket = 'open_work'),
    'excluded_export_not_current', (select count(*) from classified where bucket = 'export_not_current'),
    'ambiguous_activity', (select count(*) from classified where bucket = 'ambiguous_activity'),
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
