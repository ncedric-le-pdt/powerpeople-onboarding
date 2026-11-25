-- Rollback of 20261128110000_lohn_archive_management.sql: Lohn has no archive write functions again.
-- Archive rows and events created through them (archived_by / actor = a Lohn user id) stay: they are history.
begin;
drop function public.lohn_archive_applicant(uuid, uuid, text);
drop function public.lohn_restore_applicant(uuid, uuid);
drop function public.lohn_resolve_retention_review(uuid, uuid, text);
commit;
