-- Employment step: read access for the profile loader, and an atomic
-- update function for saving the form (Ticket 5.6).
--
-- Scope is exactly the six existing employment/status columns already
-- defined in the original schema migration: current_status,
-- other_current_status, preferred_employment_type, desired_start_date,
-- weekly_hours, employment_priority. No columns are added or altered,
-- and no enum type is altered — this migration only adds a grant and
-- an RPC.
--
-- 1) Column-level SELECT grant on public.applicant_profiles, mirroring
--    every prior step's access migration: enabling RLS does not itself
--    grant anything, so service_role needs an explicit grant to run the
--    direct SELECT in a future profile-service loader. Only the six
--    employment columns (plus applicant_id, needed for the WHERE
--    filter) are granted — every other applicant_profiles column
--    (personal-data, address, bank/tax, health insurance, emergency
--    contact, permit, declaration) stays inaccessible to service_role
--    via direct SELECT, exactly as before.
--
-- 2) public.update_employment(...) atomically updates exactly the six
--    employment columns on applicant_profiles, and advances
--    applicants.current_step using greatest(current_step, 4) — step 4
--    ("employment") is now done, not merely "reached", same monotonic
--    definition as every other step-update function. last_activity_at
--    is bumped too. Same security posture as the other step-update
--    functions: SECURITY DEFINER, search_path pinned to '',
--    schema-qualified objects, fixed typed scalar parameters (no jsonb
--    — a caller cannot update arbitrary columns), EXECUTE revoked from
--    PUBLIC/anon/authenticated and granted only to service_role. No
--    direct UPDATE grant is given to service_role on either table —
--    all writes go through this function.
--
-- Enum-backed values (current_status, preferred_employment_type,
-- employment_priority) are accepted as plain text parameters and cast
-- explicitly inside the function body (p_current_status::public.
-- current_status_enum, etc.) rather than relying on implicit
-- text-to-enum casting — an invalid value raises a real Postgres
-- casting error, causing the whole call to fail (and roll back)
-- instead of silently coercing or partially applying. weekly_hours
-- relies on the existing applicant_profiles_weekly_hours_check
-- constraint (1-80) for its range enforcement; no additional
-- validation, normalization, or business rule (e.g. conditional
-- other_current_status requirements, future-date checks) is added
-- here — those belong to the future Zod schema.

grant select (
  applicant_id,
  current_status,
  other_current_status,
  preferred_employment_type,
  desired_start_date,
  weekly_hours,
  employment_priority
)
on public.applicant_profiles
to service_role;

create or replace function public.update_employment(
  p_applicant_id uuid,
  p_current_status text,
  p_other_current_status text,
  p_preferred_employment_type text,
  p_desired_start_date date,
  p_weekly_hours numeric,
  p_employment_priority text
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.applicant_profiles
  set
    current_status = p_current_status::public.current_status_enum,
    other_current_status = p_other_current_status,
    preferred_employment_type = p_preferred_employment_type::public.employment_type_enum,
    desired_start_date = p_desired_start_date,
    weekly_hours = p_weekly_hours,
    employment_priority = p_employment_priority::public.employment_priority_enum
  where public.applicant_profiles.applicant_id = p_applicant_id;

  if not found then
    raise exception 'applicant profile not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  update public.applicants
  set
    current_step = greatest(public.applicants.current_step, 4),
    last_activity_at = now()
  where public.applicants.id = p_applicant_id;

  if not found then
    raise exception 'applicant not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  return p_applicant_id;
end;
$$;

revoke all on function public.update_employment(
  uuid, text, text, text, date, numeric, text
) from public;
revoke all on function public.update_employment(
  uuid, text, text, text, date, numeric, text
) from anon;
revoke all on function public.update_employment(
  uuid, text, text, text, date, numeric, text
) from authenticated;

grant execute on function public.update_employment(
  uuid, text, text, text, date, numeric, text
) to service_role;
