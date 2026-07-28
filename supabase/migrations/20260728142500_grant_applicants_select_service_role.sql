-- Grants service_role the column-level SELECT privilege it needs to run
-- the session-verification query in lib/applicants/session-verification.ts
-- (Ticket 4.2.1).
--
-- Root cause: no prior migration ever granted service_role any privilege
-- on public.applicants directly — enabling Row Level Security on a table
-- does not itself grant anything; RLS only restricts rows for roles that
-- already hold the underlying table/column privilege, and it does not
-- apply at all to the query owner of a SECURITY DEFINER function (which
-- is how the earlier applicant-creation INSERT succeeds without this
-- grant). A direct, non-DEFINER query — like the SELECT this ticket adds
-- — is evaluated under service_role's own privileges, and there was
-- simply no GRANT for it, so PostgreSQL correctly refused with
-- insufficient_privilege (42501). This is not a policy or RLS problem.
--
-- The verification query selects id, status, current_step, and filters
-- on resume_token_id and resume_token_hash (a WHERE clause requires
-- SELECT privilege on every column it reads, not just the ones returned).
-- Only those five columns are granted — email, phone, and every other
-- applicant field remain inaccessible to service_role via direct SELECT.

grant select (
  id,
  status,
  current_step,
  resume_token_id,
  resume_token_hash
)
on public.applicants
to service_role;
