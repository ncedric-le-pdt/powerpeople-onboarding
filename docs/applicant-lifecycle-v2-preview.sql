-- Read-only impact preview for applicant lifecycle v2. Runs on the CURRENT production schema (before the
-- migration 20261125090000), uses only functions that exist there, and writes nothing.
-- Run: psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f docs/applicant-lifecycle-v2-preview.sql
-- Read-only guard: the whole script runs in a read-only transaction.
begin read only;

with params as (
  select now() as now_ts, 5 as arch_days, 35 as total_days
),
base as (
  select a.id as applicant_id,
         (select max(t.resolved_at) from public.applicant_zvoove_export_attempts t
           where t.applicant_id = a.id and t.status in ('success','already_current') and t.resolved_at is not null) as exported_at,
         ar.applicant_id is not null as archived,
         ar.archived_at
  from public.applicants a
  left join public.applicant_archives ar on ar.applicant_id = a.id
),
ev as (
  select b.*,
    exists (select 1 from public.internal_office_open_issues(array[b.applicant_id], true))
      or exists (select 1 from public.applicant_information_requests r where r.applicant_id = b.applicant_id and r.resolved_at is null)
      or exists (select 1 from public.applicants x join public.applicant_office_workflow w on w.applicant_id = x.id
                  where x.id = b.applicant_id and x.status = 'submitted' and w.status in ('missing_info_requested','supplied')) as open_work,
    exists (select 1 from public.applicant_retention_holds h where h.applicant_id = b.applicant_id and h.released_at is null)
      or public.internal_applicant_has_unresolved_partial_export(b.applicant_id) as obligation,
    coalesce((select s.in_flight from public.internal_applicant_export_state(b.applicant_id) s), false) as in_flight,
    -- archived rows: what the reconciliation stores (never later than the archive); active: greatest(export, last activity)
    -- qualifying activity: submission, applicant uploads, applicant answers, applicant-originated ledger events,
    -- explicit restores / reactivations (Office-side work and exports do not count)
    case when b.archived then least(b.archived_at, q.t) else q.t end as since,
    (b.exported_at is not null
      and not public.internal_applicant_has_unresolved_partial_export(b.applicant_id)
      and public.internal_applicant_export_currency(b.applicant_id) = 'current'
      ) as archivable
  from base b
  cross join lateral (select greatest(
    (select x.submitted_at from public.applicants x where x.id = b.applicant_id),
    (select max(d.uploaded_at) from public.applicant_documents d where d.applicant_id = b.applicant_id),
    (select max(ir.answered_at) from public.applicant_information_requests ir where ir.applicant_id = b.applicant_id),
    (select max(e.occurred_at) from public.applicant_office_activity_events e
      where e.applicant_id = b.applicant_id and e.event_type in ('document_uploaded', 'applicant_data_correction', 'restored')),
    (select max(ev.created_at) from public.applicant_archive_events ev
      where ev.applicant_id = b.applicant_id and ev.event_type in ('restored', 'reactivated'))) as t) q
),
proj as (
  select ev.*, p.*,
    case
      when not ev.archived and not (ev.archivable and not ev.in_flight and ev.since + make_interval(hours => p.arch_days * 24) <= p.now_ts) then 'active'
      when ev.since + make_interval(hours => p.total_days * 24) > p.now_ts then 'archive'
      when ev.open_work or ev.obligation or ev.in_flight then 'retention'
      else 'deletion_review'
    end as projected
  from ev cross join params p
)
select
  count(*)                                                        as applicants_total,
  count(*) filter (where exported_at is not null)                 as exported,
  count(*) filter (where exported_at is null and not archived)    as never_exported_stay_active,
  count(*) filter (where archived)                                as currently_archived,
  count(*) filter (where not archived and projected <> 'active')  as newly_archived_by_the_corrected_rule,
  count(*) filter (where projected = 'active')                    as projected_bewerberinnen,
  count(*) filter (where projected = 'archive')                   as projected_archiv,
  count(*) filter (where projected = 'retention')                 as projected_aufbewahrung,
  count(*) filter (where projected = 'deletion_review')           as projected_loeschpruefung,
  count(*) filter (where open_work)                               as with_open_office_work,
  count(*) filter (where open_work and projected <> 'active')     as with_open_work_not_active_after_change
from proj;

rollback;
