-- Least-privilege hardening for applicant_nachreichung_completions.
--
-- 20261012090000_nachreichung_completion.sql enabled RLS and granted
-- SELECT to service_role, but never revoked the privileges that database
-- default privileges hand to anon / authenticated (and service_role) on
-- every new public table. RLS with no policies already denies client
-- rows, yet the table-level grants should not exist at all (see the
-- explicit revokes in 20261011090000_office_einladungen.sql).
--
-- That migration is already merged but not yet applied anywhere that
-- matters, so history is left untouched and the fix is additive.
--
-- Access model: the table is reached only through the SECURITY DEFINER
-- functions below, which run as the table owner. The server calls those
-- two RPCs with the service-role client and never reads or writes the
-- table directly, so NO role needs a direct table privilege.
--
-- No behavior change: tables, functions, bodies and RPC grants to
-- service_role are unchanged; the function grants are only re-asserted.

revoke all on table public.applicant_nachreichung_completions from public;
revoke all on table public.applicant_nachreichung_completions from anon;
revoke all on table public.applicant_nachreichung_completions from authenticated;
revoke all on table public.applicant_nachreichung_completions from service_role;

-- Re-assert function EXECUTE explicitly (idempotent).
revoke all on function public.internal_nachreichung_activity_at(uuid) from public;
revoke all on function public.internal_nachreichung_activity_at(uuid) from anon;
revoke all on function public.internal_nachreichung_activity_at(uuid) from authenticated;
revoke all on function public.internal_nachreichung_activity_at(uuid) from service_role;

revoke all on function public.get_applicant_nachreichung_state(uuid) from public;
revoke all on function public.get_applicant_nachreichung_state(uuid) from anon;
revoke all on function public.get_applicant_nachreichung_state(uuid) from authenticated;
grant execute on function public.get_applicant_nachreichung_state(uuid) to service_role;

revoke all on function public.complete_applicant_nachreichung(uuid) from public;
revoke all on function public.complete_applicant_nachreichung(uuid) from anon;
revoke all on function public.complete_applicant_nachreichung(uuid) from authenticated;
grant execute on function public.complete_applicant_nachreichung(uuid) to service_role;
