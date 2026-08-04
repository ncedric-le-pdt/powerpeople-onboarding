-- Grants service_role the column-level SELECT privilege it needs to read
-- applicants.phone for the Address step's phone-prefill fallback
-- (Ticket 5.11.1).
--
-- Root cause: no prior migration ever granted service_role SELECT on
-- applicants.phone — 20260728142500_grant_applicants_select_service_role.sql
-- explicitly documents that "email, phone, and every other applicant
-- field remain inaccessible to service_role via direct SELECT", and no
-- later migration widened that. loadAddressDraft
-- (lib/applicants/profile-service.ts) now needs to read phone alongside
-- email to prefill contact_phone when it is still null — without this
-- grant, that query fails with insufficient_privilege (42501), the same
-- class of error every other missing-grant fix in this project's history
-- has hit first.
--
-- Scope is deliberately the single column this ticket needs. No table
-- structure changes, no RPC changes — phone remains write-once via
-- create_applicant_session; this grant only adds read access for the
-- already-existing profile loader.

grant select (
  phone
)
on public.applicants
to service_role;
