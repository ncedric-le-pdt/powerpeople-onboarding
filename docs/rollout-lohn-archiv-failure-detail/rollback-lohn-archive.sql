-- ROLLBACK of 20261126090000_lohn_archive_views.sql (database functions only).
-- Run with: docker exec -i supabase-db psql -U postgres -At -1 -v ON_ERROR_STOP=1 -v confirm_lohn_archive_rollback=1 < rollback-lohn-archive.sql
--
-- Drops the four functions that migration created and nothing else: no table, no data, no grant of any other
-- object is touched (the migration created no table and changed no existing function).
-- Roll the APPLICATION back first (the build before the Lohn Archiv does not call these functions); with the new
-- build still running, the Lohn Archiv pages would show an error until the build is replaced.
--
-- SAFETY: manual, psql-only; lives in docs/, never in supabase/migrations; does nothing without
-- -v confirm_lohn_archive_rollback=1. Tested only on scratch databases (never on production).
\if :{?confirm_lohn_archive_rollback}
\else
  \echo 'Refusing to run: this drops the Lohn Archiv functions. Re-run with -v confirm_lohn_archive_rollback=1 if you really mean it.'
  \quit
\endif

drop function public.lohn_get_archived_applicant_detail(uuid, uuid);
drop function public.lohn_get_archive_overview(uuid, text, text);
drop function public.lohn_list_archived_applicants(uuid, text, text, integer, integer, text);
drop function public.internal_lohn_archive_item(jsonb);
