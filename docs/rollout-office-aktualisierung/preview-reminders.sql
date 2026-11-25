-- Read-only preview for the automatic reminder schedule v2. Writes nothing.
--
--   psql "$DATABASE_URL" -f docs/rollout-office-aktualisierung/preview-reminders.sql
--   psql "$DATABASE_URL" -v from="'2026-11-20T00:00:00Z'" -f docs/rollout-office-aktualisierung/preview-reminders.sql
--
-- Without -v from=... the stored effective date applies (after the migration: the moment it ran). With it, the
-- candidate counts show what an earlier effective date would put on the schedule. The candidate function takes the
-- date as an optional argument for exactly this purpose and changes nothing.

\if :{?from}
\else
\set from NULL
\endif

begin read only;

\echo '== existing automatic reminder rows by category / schedule version / status'
select reminder_category, schedule_version, status, count(*)
from public.applicant_document_reminders
where reminder_type = 'automatic_reminder'
group by 1, 2, 3
order by 1, 2, 3;

\echo '== due now (Reminder 1: submission + 1 day; Reminder 2: successful Reminder 1 + 5 days)'
select 'standard' as step, count(*) as due_now
from public.internal_list_automatic_reminder_candidates('standard', :from)
union all
select 'infection_protection', count(*)
from public.internal_list_automatic_reminder_candidates('infection_protection', :from);

\echo '== submitted applicants in the 15 day window, split by the stored effective date'
select
  count(*) filter (where a.submitted_at >= s.v2_effective_from) as on_new_schedule,
  count(*) filter (where a.submitted_at < s.v2_effective_from) as before_cutover
from public.applicants a
cross join public.automatic_reminder_schedule s
where a.status = 'submitted' and a.submitted_at >= now() - interval '15 days';

rollback;
