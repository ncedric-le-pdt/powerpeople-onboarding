-- Personal-data step: read access for the profile loader, and an atomic
-- update function for saving the form (Ticket 5.2).
--
-- 1) Column-level SELECT grant on public.applicant_profiles, mirroring
--    20260728142500_grant_applicants_select_service_role.sql: enabling
--    RLS does not itself grant anything, so service_role needs an
--    explicit grant to run the direct SELECT in
--    lib/applicants/profile-service.ts. Only the personal-data columns
--    (plus applicant_id, needed for the WHERE filter) are granted —
--    address, employment, tax, bank, health insurance, emergency
--    contact, permit, and declaration columns all stay inaccessible to
--    service_role via direct SELECT.
--
-- 2) public.update_personal_data(...) atomically updates only the
--    personal-data columns on applicant_profiles, and advances
--    applicants.current_step using greatest(current_step, 2). One
--    consistent definition: current_step is the HIGHEST ONBOARDING STEP
--    THE APPLICANT HAS SUCCESSFULLY COMPLETED — so this bump means step
--    2 (personal-data) itself is now done, not merely "reached". Using
--    greatest() keeps this monotonic: it can never regress progress if
--    the applicant already completed a later step. last_activity_at is
--    bumped too, per its documented purpose in
--    20260728113200_add_applicant_session_metadata.sql.
--    Same security posture as create_applicant_session: SECURITY
--    DEFINER, search_path pinned to '', schema-qualified objects, fixed
--    typed scalar parameters (no jsonb — a caller cannot update
--    arbitrary columns), EXECUTE revoked from PUBLIC/anon/authenticated
--    and granted only to service_role.

grant select (
  applicant_id,
  first_name,
  last_name,
  date_of_birth,
  place_of_birth,
  country_of_birth,
  nationality,
  gender,
  marital_status
)
on public.applicant_profiles
to service_role;

create or replace function public.update_personal_data(
  p_applicant_id uuid,
  p_first_name text,
  p_last_name text,
  p_date_of_birth date,
  p_place_of_birth text,
  p_country_of_birth text,
  p_nationality text,
  p_gender text,
  p_marital_status text
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.applicant_profiles
  set
    first_name = p_first_name,
    last_name = p_last_name,
    date_of_birth = p_date_of_birth,
    place_of_birth = p_place_of_birth,
    country_of_birth = p_country_of_birth,
    nationality = p_nationality,
    gender = p_gender,
    marital_status = p_marital_status
  where public.applicant_profiles.applicant_id = p_applicant_id;

  if not found then
    raise exception 'applicant profile not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  update public.applicants
  set
    current_step = greatest(public.applicants.current_step, 2),
    last_activity_at = now()
  where public.applicants.id = p_applicant_id;

  if not found then
    raise exception 'applicant not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  return p_applicant_id;
end;
$$;

revoke all on function public.update_personal_data(
  uuid, text, text, date, text, text, text, text, text
) from public;
revoke all on function public.update_personal_data(
  uuid, text, text, date, text, text, text, text, text
) from anon;
revoke all on function public.update_personal_data(
  uuid, text, text, date, text, text, text, text, text
) from authenticated;

grant execute on function public.update_personal_data(
  uuid, text, text, date, text, text, text, text, text
) to service_role;
