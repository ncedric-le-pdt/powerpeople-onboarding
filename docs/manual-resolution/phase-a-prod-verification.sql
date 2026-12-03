-- Manual resolution & operational-outcome lifecycle: READ-ONLY production verification.
-- Aggregate counts only; no names, ids, e-mail addresses or free text are selected. Run AFTER the Lohn workflow restructure (PR #196, migration 20261206090000) and BEFORE
-- this work's migrations (20261206095000, 20261206100000): it uses only objects that exist then (the Lohn work states of #196, lifecycle v2).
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

-- 3. affected applicants that are currently NOT archived, by owner, and how the outcome rule treats each of them.
--    Owner: "lohn" = in a Lohn queue (exported to Lohn: internal_lohn_work_states, PR #196), else "office".
--    Office-owned: eligible when the decision clock + archive days has passed.
--    Lohn-owned: additionally Lohn "Erledigt" (state completed), no open Office work, and the days count from the later of
--    the decision and the Lohn completion. A Lohn-owned applicant that Lohn has not completed is never archived by this rule.
with s as (
  select coalesce((select value::integer from public.applicant_lifecycle_settings where key = 'office_inactivity_archive_days'), 5) as arch_days,
         coalesce((select value::integer from public.applicant_lifecycle_settings where key = 'retention_handoff_days'), 30) as ret_days
), base as (
  select a.id,
         case when o.applicant_id is not null then 'post_submission_outcome' else 'pre_submission_mark' end as representation,
         coalesce(o.outcome, 'nicht_angetreten') as outcome,
         coalesce(o.decided_at, sup.suppressed_at) as closure_at,
         a.status::text as applicant_status,
         p.branch as branch
  from public.applicants a
  left join public.applicant_operational_outcomes o on o.applicant_id = a.id
  left join public.applicant_onboarding_suppressions sup on sup.applicant_id = a.id
  left join public.applicant_profiles p on p.applicant_id = a.id
  where (o.applicant_id is not null or sup.applicant_id is not null)
    and not exists (select 1 from public.applicant_archives ar where ar.applicant_id = a.id)
), clocked as (
  select b.*,
         (select ls.state from public.internal_lohn_work_states(b.branch, array[b.id]) ls) as lohn_state,
         greatest(b.closure_at, public.internal_applicant_qualifying_activity(b.id)) as clock,
         greatest(b.closure_at, public.internal_applicant_qualifying_activity(b.id), public.internal_lohn_completed_since(b.id)) as lohn_clock,
         public.internal_applicant_has_unresolved_partial_export(b.id) as partial_export,
         public.internal_applicant_has_open_office_work(b.id) as open_work
  from base b
), classified as (
  select c.*,
         case when c.lohn_state is null then 'office' else 'lohn' end as owner,
         case
           when c.applicant_status = 'archived' then 'legacy_status_archived'
           when c.branch is null then 'no_branch'
           when c.partial_export then 'unresolved_partial_export'
           when c.lohn_state is not null and c.lohn_state <> 'completed' then 'lohn_not_completed'
           when c.lohn_state = 'completed' and c.open_work then 'lohn_open_office_work'
           when c.lohn_state is null and c.clock + make_interval(hours => (select arch_days from s) * 24) > now() then 'holding_period'
           when c.lohn_state = 'completed' and c.lohn_clock + make_interval(hours => (select arch_days from s) * 24) > now() then 'holding_period'
           else 'eligible_now'
         end as bucket
  from clocked c
)
select '3 non-archived concluded by owner' as section, representation, outcome, owner,
       count(*) as non_archived,
       count(*) filter (where bucket = 'legacy_status_archived') as legacy_status_archived_excluded,
       count(*) filter (where bucket = 'no_branch') as no_branch_excluded,
       count(*) filter (where bucket = 'unresolved_partial_export') as unresolved_partial_export_excluded,
       count(*) filter (where bucket = 'lohn_not_completed') as lohn_not_completed_excluded,
       count(*) filter (where bucket = 'lohn_open_office_work') as lohn_open_work_excluded,
       count(*) filter (where bucket = 'holding_period') as still_holding,
       count(*) filter (where bucket = 'eligible_now') as archive_eligible_now
from classified
group by 2, 3, 4
order by 2, 3, 4;

-- 4. applicants that would be archived by the next run, and the stage they would be in afterwards.
--    The Archiv clock of an outcome archive is the archive time (inactive_since = archive time - archive days), exactly
--    like every automatic archive since the Lohn workflow restructure, so nobody is archived straight into a later stage:
--    immediate_later_stage is computed from the settings and is 0 as long as retention_handoff_days > 0.
with s as (
  select coalesce((select value::integer from public.applicant_lifecycle_settings where key = 'office_inactivity_archive_days'), 5) as arch_days,
         coalesce((select value::integer from public.applicant_lifecycle_settings where key = 'retention_handoff_days'), 30) as ret_days
), base as (
  select a.id, p.branch,
         greatest(coalesce(o.decided_at, sup.suppressed_at), public.internal_applicant_qualifying_activity(a.id)) as clock
  from public.applicants a
  left join public.applicant_operational_outcomes o on o.applicant_id = a.id
  left join public.applicant_onboarding_suppressions sup on sup.applicant_id = a.id
  join public.applicant_profiles p on p.applicant_id = a.id and p.branch is not null
  where (o.applicant_id is not null or sup.applicant_id is not null)
    and a.status <> 'archived'
    and not exists (select 1 from public.applicant_archives ar where ar.applicant_id = a.id)
    and not public.internal_applicant_has_unresolved_partial_export(a.id)
), due as (
  select b.id,
         (select ls.state from public.internal_lohn_work_states(b.branch, array[b.id]) ls) as lohn_state,
         b.clock, public.internal_lohn_completed_since(b.id) as completed_since,
         public.internal_applicant_has_open_office_work(b.id) as open_work
  from base b
)
select '4 eligible now and resulting stage' as section,
       count(*) filter (where (lohn_state is null and clock + make_interval(hours => (select arch_days from s) * 24) <= now())
                           or (lohn_state = 'completed' and not open_work
                               and greatest(clock, completed_since) + make_interval(hours => (select arch_days from s) * 24) <= now())) as archive_eligible_now,
       count(*) filter (where lohn_state is null
                          and clock + make_interval(hours => (select arch_days from s) * 24) <= now()) as office_owned,
       count(*) filter (where lohn_state = 'completed' and not open_work
                          and greatest(clock, completed_since) + make_interval(hours => (select arch_days from s) * 24) <= now()) as lohn_owned,
       (select case when ret_days <= 0 then 'later stage immediately' else 'none: Archiv for the full retention_handoff_days from the archive time' end from s) as stage_after_archive,
       (select (ret_days <= 0)::int from s) * count(*) as immediate_later_stage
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
