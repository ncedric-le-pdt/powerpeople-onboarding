-- SEC-01 A: only the application server may execute four SECURITY DEFINER applicant functions.
--
-- A database created under the Supabase image's default privileges grants EXECUTE on new functions in `public`
-- to anon and authenticated. Where that grant survived, it is removed here. On a database built from these
-- migrations nothing changes. Privileges only: no function is redefined. Idempotent.
--
-- Apply in one transaction (psql -1 -v ON_ERROR_STOP=1). The final block rolls everything back unless the
-- resulting privileges are exactly as intended.

set local lock_timeout = '5s';

revoke all on function public.complete_documents_step(uuid) from public, anon, authenticated;
revoke all on function public.create_applicant_recovery_token(text, text, timestamptz) from public, anon, authenticated;
revoke all on function public.update_additional_info(uuid, text, text, text, date, date) from public, anon, authenticated;
revoke all on function public.update_address(uuid, text, text, text, text, text, text, text) from public, anon, authenticated;

grant execute on function public.complete_documents_step(uuid) to service_role;
grant execute on function public.create_applicant_recovery_token(text, text, timestamptz) to service_role;
grant execute on function public.update_additional_info(uuid, text, text, text, date, date) to service_role;
grant execute on function public.update_address(uuid, text, text, text, text, text, text, text) to service_role;

do $$
declare
  f regprocedure;
begin
  foreach f in array array[
    'public.complete_documents_step(uuid)'::regprocedure,
    'public.create_applicant_recovery_token(text,text,timestamptz)'::regprocedure,
    'public.update_additional_info(uuid,text,text,text,date,date)'::regprocedure,
    'public.update_address(uuid,text,text,text,text,text,text,text)'::regprocedure]
  loop
    if has_function_privilege('anon', f, 'execute') or has_function_privilege('authenticated', f, 'execute') then
      raise exception 'SEC-01A: a browser role can still execute %', f;
    end if;
    if not has_function_privilege('service_role', f, 'execute') then
      raise exception 'SEC-01A: service_role cannot execute %', f;
    end if;
  end loop;
end $$;
