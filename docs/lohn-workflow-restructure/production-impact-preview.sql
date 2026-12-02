-- READ-ONLY production impact preview for the Lohn workflow restructure (migration 20261206090000).
-- Runs BEFORE the migration: it uses only functions that exist today. Every statement is a SELECT, the whole script
-- runs in a read-only transaction. Run as the database owner on the application server, e.g.
--     psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f docs/lohn-workflow-restructure/production-impact-preview.sql
-- It prints counts and applicant ids only (no names, no documents). Nothing is written, nothing is sent.

begin read only;
set local statement_timeout = '120s';

\echo '== 0. Settings (they are not changed by the release) =='
select key, value from public.applicant_lifecycle_settings order by key;

\echo '== 1. Lohn states today (old definition): per branch =='
select p.branch, s.state, count(*) as applicants
from (select b from unnest(enum_range(null::public.branch_enum)) b) br
cross join lateral public.internal_lohn_review_states(br.b) s
join public.applicant_profiles p on p.applicant_id = s.applicant_id
group by 1, 2 order by 1, 2;

\echo '== 2. Applicants currently in Lohn Erledigt with outstanding requirements (they move to Nachreichung offen / Noch nicht hochgeladen) =='
with erledigt as (
  select s.applicant_id, br.b as branch
  from (select b from unnest(enum_range(null::public.branch_enum)) b) br
  cross join lateral public.internal_lohn_review_states(br.b) s
  where s.state = 'completed'
    and not exists (select 1 from public.applicant_archives ar where ar.applicant_id = s.applicant_id)
),
out_rows as (
  select e.branch, e.applicant_id, 'document' as kind, i.reason
  from erledigt e
  cross join lateral public.internal_office_document_issue_rows(e.branch, array[e.applicant_id], false) i
  where i.state in ('missing', 'waiting')
  union all
  select e.branch, e.applicant_id, 'information_request', 'awaiting_applicant'
  from erledigt e
  join public.applicant_information_requests r on r.applicant_id = e.applicant_id
  where r.answered_at is null and r.resolved_at is null
)
select (select count(*) from erledigt) as erledigt_total,
       (select count(distinct applicant_id) from out_rows) as erledigt_with_outstanding_applicants,
       (select count(*) from out_rows) as outstanding_items;
select branch, kind, reason, count(*) as items, count(distinct applicant_id) as applicants
from (
  select e.branch, e.applicant_id, 'document' as kind, i.reason
  from (select s.applicant_id, br.b as branch
        from (select b from unnest(enum_range(null::public.branch_enum)) b) br
        cross join lateral public.internal_lohn_review_states(br.b) s
        where s.state = 'completed') e
  cross join lateral public.internal_office_document_issue_rows(e.branch, array[e.applicant_id], false) i
  where i.state in ('missing', 'waiting')
  union all
  select e.branch, e.applicant_id, 'information_request', 'awaiting_applicant'
  from (select s.applicant_id, br.b as branch
        from (select b from unnest(enum_range(null::public.branch_enum)) b) br
        cross join lateral public.internal_lohn_review_states(br.b) s
        where s.state = 'completed') e
  join public.applicant_information_requests r on r.applicant_id = e.applicant_id
  where r.answered_at is null and r.resolved_at is null
) x group by 1, 2, 3 order by 1, 2, 3;

\echo '== 3. Applicants in Aufbewahrung (stage retention) and why =='
select p.branch,
       count(*) as in_retention,
       count(*) filter (where exists (select 1 from public.applicant_retention_holds h where h.applicant_id = ar.applicant_id and h.released_at is null)) as with_unreleased_hold,
       count(*) filter (where public.internal_applicant_has_open_office_work(ar.applicant_id)) as with_open_office_work,
       count(*) filter (where public.internal_applicant_has_unresolved_partial_export(ar.applicant_id)) as with_unresolved_partial_export,
       count(*) filter (where exists (select 1 from public.applicant_retention_reviews r where r.applicant_id = ar.applicant_id and r.status = 'open')) as with_open_retention_review,
       count(*) filter (where ar.source = 'auto_export') as source_auto_export,
       count(*) filter (where ar.source = 'manual') as source_manual
from public.applicant_archives ar
join public.applicant_profiles p on p.applicant_id = ar.applicant_id
where ar.lifecycle_stage = 'retention'
group by 1 order by 1;

\echo '== 4. Applicants that would be due for automatic archiving under the new rule =='
-- completed_since = latest of: Lohn completion, later Lohn decisions, requirement resolutions, applicant activity.
-- "unfloored" = what the new rule would archive at once WITHOUT the effective-date floor; the migration floors the clock
-- at its own apply time, so right after the release the immediately-archivable count is 0 and these applicants become
-- due five days after the release (if nothing changes).
with erledigt as (
  select s.applicant_id, br.b as branch
  from (select b from unnest(enum_range(null::public.branch_enum)) b) br
  cross join lateral public.internal_lohn_review_states(br.b) s
  where s.state = 'completed'
    and not exists (select 1 from public.applicant_archives ar where ar.applicant_id = s.applicant_id)
),
clock as (
  select e.applicant_id, e.branch,
    greatest(
      (select max(c.completed_at) from public.lohn_review_completions c where c.applicant_id = e.applicant_id),
      public.internal_applicant_qualifying_activity(e.applicant_id),
      (select max(ck.checked_at) from public.lohn_document_checks ck join public.applicant_documents d on d.id = ck.applicant_document_id where d.applicant_id = e.applicant_id),
      (select max(k.acknowledged_at) from public.lohn_acknowledged_documents k where k.applicant_id = e.applicant_id),
      (select max(w.waived_at) from public.applicant_document_requirement_waivers w where w.applicant_id = e.applicant_id),
      (select max(q.completed_at) from public.applicant_document_requirement_completions q where q.applicant_id = e.applicant_id),
      (select max(r.resolved_at) from public.applicant_information_requests r where r.applicant_id = e.applicant_id),
      (select max(r.answered_at) from public.applicant_information_requests r where r.applicant_id = e.applicant_id)
    ) as completed_since
  from erledigt e
),
eligible as (
  select c.*
  from clock c
  where not exists (select 1 from public.applicant_operational_outcomes oo where oo.applicant_id = c.applicant_id)
    and exists (select 1 from public.applicant_zvoove_export_attempts t where t.applicant_id = c.applicant_id and t.status in ('success', 'already_current') and t.resolved_at is not null)
    and not public.internal_applicant_has_unresolved_partial_export(c.applicant_id)
    and public.internal_applicant_export_currency(c.applicant_id) = 'current'
    and not coalesce((select e2.in_flight from public.internal_applicant_export_state(c.applicant_id) e2), false)
    and not public.internal_applicant_has_open_office_work(c.applicant_id)
)
select branch,
       count(*) as erledigt_without_open_work,
       count(*) filter (where completed_since + interval '5 days' <= now()) as would_be_due_immediately_without_floor,
       0 as immediately_due_with_floor,
       count(*) filter (where completed_since + interval '5 days' > now()) as due_later_by_own_clock
from eligible group by 1 order by 1;

\echo '== 5. Archived applicants that still appear in the active Lohn queues (defect fixed by the release) =='
select p.branch, s.state, count(*) as archived_but_listed
from (select b from unnest(enum_range(null::public.branch_enum)) b) br
cross join lateral public.internal_lohn_review_states(br.b) s
join public.applicant_profiles p on p.applicant_id = s.applicant_id
where exists (select 1 from public.applicant_archives ar where ar.applicant_id = s.applicant_id)
group by 1, 2 order by 1, 2;

\echo '== 6. Existing archive rows vs the new 30-day rule (informational: existing rows are NOT re-timed) =='
select ar.lifecycle_stage, ar.source,
       count(*) as rows,
       count(*) filter (where ar.archived_at + interval '30 days' <= now()) as archived_30_days_ago_or_more,
       count(*) filter (where coalesce(ar.inactive_since, ar.archived_at) + interval '35 days' <= now()) as past_their_own_35_day_boundary
from public.applicant_archives ar
group by 1, 2 order by 1, 2;

\echo '== 7. Orphaned or contradictory states (each should be 0 or understood) =='
select 'lohn completion for an applicant whose workflow is not exported' as check_name, count(distinct c.applicant_id) as n
from public.lohn_review_completions c
join public.applicant_office_workflow w on w.applicant_id = c.applicant_id
where w.status <> 'exported'
union all
select 'archived applicant with workflow status exported and open Lohn review (state exported)', count(*)
from (select b from unnest(enum_range(null::public.branch_enum)) b) br
cross join lateral public.internal_lohn_review_states(br.b) s
where s.state = 'exported' and exists (select 1 from public.applicant_archives ar where ar.applicant_id = s.applicant_id)
union all
select 'requirement both waived and manually completed', count(*)
from public.applicant_document_requirement_waivers w
join public.applicant_document_requirement_completions c on c.requirement_id = w.requirement_id
union all
select 'information request resolved without an answer (new column semantics; must be 0 before the release)', count(*)
from public.applicant_information_requests r where r.resolved_at is not null and r.answered_at is null
union all
select 'Lohn-completed applicant without any successful export attempt', count(distinct c.applicant_id)
from public.lohn_review_completions c
where not exists (select 1 from public.applicant_zvoove_export_attempts t where t.applicant_id = c.applicant_id and t.status in ('success', 'already_current', 'partial_success'))
union all
select 'archived applicant in stage deletion_review that still has open Office work', count(*)
from public.applicant_archives ar
where ar.lifecycle_stage = 'deletion_review' and public.internal_applicant_has_open_office_work(ar.applicant_id)
union all
select 'archive row without a profile branch (invisible in Archiv)', count(*)
from public.applicant_archives ar
where not exists (select 1 from public.applicant_profiles p where p.applicant_id = ar.applicant_id and p.branch is not null);

rollback;
