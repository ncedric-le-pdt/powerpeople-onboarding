-- Read-only checks after applying 20261130000000_reminder2_archive_hold.sql. Prints counts and case numbers only.
begin transaction isolation level repeatable read read only;

\echo '== 1. properties (compare with the README)'
select p.proname, md5(pg_get_functiondef(p.oid)) as fingerprint, pg_get_userbyid(p.proowner) as owner,
       p.prosecdef as secdef, array_to_string(p.proconfig, ',') as config, p.proacl::text as privileges
from pg_proc p join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public'
  and p.proname in ('claim_automatic_document_reminder', 'internal_applicants_due_for_auto_archive', 'internal_applicant_reminder2_hold_until')
order by 1;

\echo '== 2. lifecycle settings (must be unchanged)'
select key, value from public.applicant_lifecycle_settings order by key;

\echo '== 3. applicants currently held, and whether the hold is what keeps them from being due now'
with held as (
  select a.id, a.submitted_at, public.internal_applicant_reminder2_hold_until(a.id) as hold_until
  from public.applicants a
  where a.status = 'submitted'
    and not exists (select 1 from public.applicant_archives ar where ar.applicant_id = a.id)
)
select row_number() over (order by h.hold_until, h.submitted_at, h.id) as case_no,
       to_char(h.submitted_at at time zone 'UTC', 'YYYY-MM-DD HH24:MI') as submitted_utc,
       to_char(h.hold_until at time zone 'UTC', 'YYYY-MM-DD HH24:MI') as hold_until_utc,
       public.internal_applicant_export_currency(h.id) as export,
       public.internal_applicant_qualifying_activity(h.id) + make_interval(hours => public.internal_lifecycle_archive_days() * 24) <= now() as five_days_passed
from held h
where h.hold_until > now()
order by 1;

rollback;
