-- Manual resolution & operational-outcome lifecycle: READ-ONLY production verification.
-- Aggregate counts only; no names, ids, e-mail addresses or free text are selected. Run BEFORE the migrations
-- (20261205120000, 20261205130000): it uses only objects that exist on production today (lifecycle v2 and earlier).
--
--   psql -v ON_ERROR_STOP=1 -X -q -f phase-a-prod-verification.sql        (inside the supabase-db container)
--
-- Every statement is a SELECT and the session is read-only. Each result starts with a `section` column.
-- Statements are separated by a semicolon at the end of a line; the repository test runs them one by one against
-- an isolated database (tests/integration/database/operational-outcome-lifecycle-preview.test.ts).

set default_transaction_read_only = on;

-- 1. effective lifecycle settings (context, not changed by this work)
select '1 settings' as section, key, value
from public.applicant_lifecycle_settings
order by key;

-- 2. concluded applicants: both storage mechanisms by outcome, branch, archive state and onboarding status
with concluded as (
  select a.id,
         case when o.applicant_id is not null then 'post_submission_outcome' else 'pre_submission_mark' end as representation,
         coalesce(o.outcome, 'nicht_angetreten') as outcome,
         p.branch::text as branch,
         (ar.applicant_id is not null) as archived,
         a.status::text as applicant_status
  from public.applicants a
  left join public.applicant_operational_outcomes o on o.applicant_id = a.id
  left join public.applicant_onboarding_suppressions sup on sup.applicant_id = a.id
  left join public.applicant_profiles p on p.applicant_id = a.id
  left join public.applicant_archives ar on ar.applicant_id = a.id
  where o.applicant_id is not null or sup.applicant_id is not null
)
select '2 concluded by storage' as section, representation, outcome, coalesce(branch, '(no branch)') as branch, archived, applicant_status, count(*) as applicants
from concluded
group by 2, 3, 4, 5, 6
order by 2, 3, 4, 5, 6;

-- 3. affected applicants that are currently NOT archived, and how the new 5-day rule treats each of them
with s as (
  select coalesce((select value::integer from public.applicant_lifecycle_settings where key = 'office_inactivity_archive_days'), 5) as arch_days,
         coalesce((select value::integer from public.applicant_lifecycle_settings where key = 'retention_handoff_days'), 30) as ret_days
), concluded as (
  select a.id,
         case when o.applicant_id is not null then 'post_submission_outcome' else 'pre_submission_mark' end as representation,
         coalesce(o.outcome, 'nicht_angetreten') as outcome,
         coalesce(o.decided_at, sup.suppressed_at) as closure_at,
         a.status::text as applicant_status,
         exists (select 1 from public.applicant_profiles p where p.applicant_id = a.id and p.branch is not null) as has_branch
  from public.applicants a
  left join public.applicant_operational_outcomes o on o.applicant_id = a.id
  left join public.applicant_onboarding_suppressions sup on sup.applicant_id = a.id
  where (o.applicant_id is not null or sup.applicant_id is not null)
    and not exists (select 1 from public.applicant_archives ar where ar.applicant_id = a.id)
), clocked as (
  select c.*,
         greatest(c.closure_at, public.internal_applicant_qualifying_activity(c.id)) as clock,
         public.internal_applicant_has_unresolved_partial_export(c.id) as partial_export
  from concluded c
)
select '3 non-archived concluded' as section, representation, outcome,
       count(*) as non_archived,
       count(*) filter (where applicant_status = 'archived') as legacy_status_archived_excluded,
       count(*) filter (where applicant_status <> 'archived' and not has_branch) as no_branch_excluded,
       count(*) filter (where applicant_status <> 'archived' and has_branch and partial_export) as unresolved_partial_export_excluded,
       count(*) filter (where applicant_status <> 'archived' and has_branch and not partial_export
                          and clock + make_interval(hours => (select arch_days from s) * 24) > now()) as still_holding,
       count(*) filter (where applicant_status <> 'archived' and has_branch and not partial_export
                          and clock + make_interval(hours => (select arch_days from s) * 24) <= now()) as archive_eligible_now
from clocked
group by 2, 3
order by 2, 3;

-- 4. of the applicants that are archive-eligible now: how many would immediately belong to a LATER stage
--    (inactivity since the decision already >= archive days + handoff days, credited like every archived applicant)
with s as (
  select coalesce((select value::integer from public.applicant_lifecycle_settings where key = 'office_inactivity_archive_days'), 5) as arch_days,
         coalesce((select value::integer from public.applicant_lifecycle_settings where key = 'retention_handoff_days'), 30) as ret_days
), eligible as (
  select a.id,
         greatest(coalesce(o.decided_at, sup.suppressed_at), public.internal_applicant_qualifying_activity(a.id)) as clock
  from public.applicants a
  left join public.applicant_operational_outcomes o on o.applicant_id = a.id
  left join public.applicant_onboarding_suppressions sup on sup.applicant_id = a.id
  where (o.applicant_id is not null or sup.applicant_id is not null)
    and a.status <> 'archived'
    and not exists (select 1 from public.applicant_archives ar where ar.applicant_id = a.id)
    and exists (select 1 from public.applicant_profiles p where p.applicant_id = a.id and p.branch is not null)
    and not public.internal_applicant_has_unresolved_partial_export(a.id)
), due as (
  select e.*, e.clock + make_interval(hours => ((select arch_days from s) + (select ret_days from s)) * 24) <= now() as later_stage
  from eligible e
  where e.clock + make_interval(hours => (select arch_days from s) * 24) <= now()
)
select '4 eligible now by stage' as section,
       count(*) as archive_eligible_now,
       count(*) filter (where not later_stage) as would_stay_in_archiv,
       count(*) filter (where later_stage and (public.internal_applicant_has_open_office_work(id, true)
                                               or exists (select 1 from public.applicant_retention_holds h where h.applicant_id = id and h.released_at is null)
                                               or public.internal_applicant_has_unresolved_partial_export(id)
                                               or coalesce((select x.in_flight from public.internal_applicant_export_state(id) x), false))) as later_stage_retention,
       count(*) filter (where later_stage and not (public.internal_applicant_has_open_office_work(id, true)
                                               or exists (select 1 from public.applicant_retention_holds h where h.applicant_id = id and h.released_at is null)
                                               or public.internal_applicant_has_unresolved_partial_export(id)
                                               or coalesce((select x.in_flight from public.internal_applicant_export_state(id) x), false))) as later_stage_loeschpruefung
from due;

-- 5. concluded applicants with a successful direct export that the EXISTING export rule would already archive on the
--    next run today (a precondition of the outcome rule taking over: these keep archiving, but from the decision)
select '5 export rule overlap' as section,
       count(*) as concluded_and_export_due_today
from public.applicants a
where (exists (select 1 from public.applicant_operational_outcomes o where o.applicant_id = a.id)
       or exists (select 1 from public.applicant_onboarding_suppressions s where s.applicant_id = a.id))
  and a.id in (
    select d.applicant_id
    from public.internal_applicants_due_for_auto_archive(
           now(),
           coalesce((select value::integer from public.applicant_lifecycle_settings where key = 'export_archive_days'), 10)) d
  );

-- 6. legacy: applicants whose status is 'archived' but that have no applicant_archives row (in neither Bewerber nor Archiv).
--    Reported separately; this work does not repair them.
select '6 legacy status archived without archive row' as section,
       count(*) as applicants,
       count(*) filter (where exists (select 1 from public.applicant_operational_outcomes o where o.applicant_id = a.id)
                           or exists (select 1 from public.applicant_onboarding_suppressions s where s.applicant_id = a.id)) as of_which_concluded
from public.applicants a
where a.status = 'archived' and not exists (select 1 from public.applicant_archives ar where ar.applicant_id = a.id);

-- 7. applicants no branch-scoped list can show (no profile, or a profile without a branch)
select '7 no profile or branch' as section,
       count(*) filter (where p.applicant_id is null) as no_profile,
       count(*) filter (where p.applicant_id is not null and p.branch is null) as profile_without_branch,
       count(*) filter (where (p.applicant_id is null or p.branch is null)
                          and (exists (select 1 from public.applicant_operational_outcomes o where o.applicant_id = a.id)
                               or exists (select 1 from public.applicant_onboarding_suppressions s where s.applicant_id = a.id))) as of_which_concluded
from public.applicants a
left join public.applicant_profiles p on p.applicant_id = a.id;

-- 8. already archived concluded applicants by archive source and stage (what the Archiv tabs show today)
select '8 archived concluded' as section, ar.source, ar.lifecycle_stage, count(*) as applicants
from public.applicant_archives ar
where exists (select 1 from public.applicant_operational_outcomes o where o.applicant_id = ar.applicant_id)
   or exists (select 1 from public.applicant_onboarding_suppressions s where s.applicant_id = ar.applicant_id)
group by 2, 3
order by 2, 3;

-- 9. Belehrungen OSH ledger by status and last error code
select '9 osh ledger' as section, status, coalesce(last_error_code, '-') as last_error_code, count(*) as records
from public.belehrung_osh_exports
group by 2, 3
order by 2, 3;

-- 10. Belehrungsnachweis (PE) ledger by status, block reason and last error code
select '10 completion ledger' as section, status, coalesce(block_reason, '-') as block_reason, coalesce(last_error_code, '-') as last_error_code, count(*) as records
from public.belehrung_completion_exports
group by 2, 3, 4
order by 2, 3, 4;

-- 11. current Übertragungsfehler counter per branch before the change (OSH rows only)
select '11 osh error counter today' as section, b::text as branch,
       (select count(*) from public.internal_belehrung_osh_monitor(b) m where m.problem_reason is not null) as count_osh_fehler
from unnest(enum_range(null::public.branch_enum)) as b;
