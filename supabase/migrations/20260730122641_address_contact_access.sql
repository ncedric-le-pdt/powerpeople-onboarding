-- Address & Contact step: read access for the profile loader, and an
-- atomic update function for saving the form (Ticket 5.3).
--
-- contact_phone is a new, separate column from applicants.phone: phone
-- is the immutable number captured once at intake (Ticket 4.1), before
-- the applicant ever saw the wizard, and is never touched by this
-- migration. contact_phone is the applicant's current contact number as
-- of the Address & Contact step, and may later diverge from the intake
-- value. Nullable, matching every other progressively-filled
-- applicant_profiles column.
--
-- Email is deliberately NOT duplicated anywhere: it continues to live
-- only in applicants.email. This migration only grants service_role
-- read access to that existing column so a future profile-service
-- loader can display it (read-only) alongside the address fields — no
-- new column, no new source of truth.
--
-- 1) Column-level SELECT grants, mirroring
--    20260728161313_personal_data_access.sql: enabling RLS does not
--    itself grant anything, so service_role needs an explicit grant to
--    run the direct SELECT in a future profile-service loader. Only the
--    address columns (plus applicant_id, needed for the WHERE filter)
--    are granted on applicant_profiles; only email is granted on
--    applicants — every other column on both tables stays inaccessible
--    to service_role via direct SELECT, exactly as before.
--
-- 2) public.update_address(...) atomically updates only the address
--    columns on applicant_profiles, and advances applicants.current_step
--    using greatest(current_step, 3) — step 3 (address) is now done,
--    not merely "reached", same monotonic definition as
--    update_personal_data. last_activity_at is bumped too, per its
--    documented purpose in
--    20260728113200_add_applicant_session_metadata.sql. Same security
--    posture as update_personal_data: SECURITY DEFINER, search_path
--    pinned to '', schema-qualified objects, fixed typed scalar
--    parameters (no jsonb — a caller cannot update arbitrary columns),
--    EXECUTE revoked from PUBLIC/anon/authenticated and granted only to
--    service_role.

alter table public.applicant_profiles
  add column contact_phone text;

grant select (
  applicant_id,
  street,
  house_number,
  address_addition,
  postal_code,
  city,
  country,
  contact_phone
)
on public.applicant_profiles
to service_role;

grant select (
  email
)
on public.applicants
to service_role;

create or replace function public.update_address(
  p_applicant_id uuid,
  p_street text,
  p_house_number text,
  p_address_addition text,
  p_postal_code text,
  p_city text,
  p_country text,
  p_contact_phone text
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.applicant_profiles
  set
    street = p_street,
    house_number = p_house_number,
    address_addition = p_address_addition,
    postal_code = p_postal_code,
    city = p_city,
    country = p_country,
    contact_phone = p_contact_phone
  where public.applicant_profiles.applicant_id = p_applicant_id;

  if not found then
    raise exception 'applicant profile not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  update public.applicants
  set
    current_step = greatest(public.applicants.current_step, 3),
    last_activity_at = now()
  where public.applicants.id = p_applicant_id;

  if not found then
    raise exception 'applicant not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  return p_applicant_id;
end;
$$;

revoke all on function public.update_address(
  uuid, text, text, text, text, text, text, text
) from public;
revoke all on function public.update_address(
  uuid, text, text, text, text, text, text, text
) from anon;
revoke all on function public.update_address(
  uuid, text, text, text, text, text, text, text
) from authenticated;

grant execute on function public.update_address(
  uuid, text, text, text, text, text, text, text
) to service_role;
