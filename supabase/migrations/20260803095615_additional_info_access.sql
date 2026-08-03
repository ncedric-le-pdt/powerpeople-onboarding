-- Weitere Angaben (Additional Information) step: read access for the
-- profile loader, and an atomic update function for saving the form
-- (Ticket 5.7).
--
-- Scope is exactly the ten columns already defined in the original
-- schema migration and approved for this step: health_insurance_type,
-- health_insurance_provider_name (Health Insurance); emergency_first_name,
-- emergency_last_name, emergency_relationship, emergency_phone (Emergency
-- Contact); is_eu_citizen, has_residence_permit, has_work_permit,
-- permit_valid_until (Residence and Work Permission). No columns are
-- added or altered, and no enum type is altered — this migration only
-- adds a grant and an RPC.
--
-- Declarations (information_correct, privacy_notice_acknowledged,
-- document_authenticity_confirmed, required_consent_given,
-- privacy_notice_version, declarations_confirmed_at) are explicitly out
-- of scope — those belong to the future Review/Submit step, per the
-- approved wizard structure, and are neither granted nor updated here.
--
-- The configured step is lib/onboarding/steps.ts's future "Weitere
-- Angaben" entry, approved as step number 6 (steps.ts itself is not
-- modified by this migration). The progress bump below uses that
-- approved number (6) directly.
--
-- 1) Column-level SELECT grant on public.applicant_profiles, mirroring
--    every prior step's access migration: enabling RLS does not itself
--    grant anything, so service_role needs an explicit grant to run the
--    direct SELECT in a future profile-service loader. Only the ten
--    approved columns (plus applicant_id, needed for the WHERE filter)
--    are granted — every other applicant_profiles column (personal-data,
--    address, employment, tax, bank details, and all six declaration
--    fields) stays inaccessible to service_role via direct SELECT,
--    exactly as before.
--
-- 2) public.update_additional_info(...) atomically updates exactly the
--    ten approved columns on applicant_profiles, and advances
--    applicants.current_step using greatest(current_step, 6) — step 6
--    ("Weitere Angaben") is now done, not merely "reached", same
--    monotonic definition as every other step-update function.
--    last_activity_at is bumped too. Same security posture as the other
--    step-update functions: SECURITY DEFINER, search_path pinned to '',
--    schema-qualified objects, fixed typed scalar parameters (no jsonb —
--    a caller cannot update arbitrary columns), EXECUTE revoked from
--    PUBLIC/anon/authenticated and granted only to service_role. No
--    direct UPDATE grant is given to service_role on either table — all
--    writes go through this function.
--
-- health_insurance_type is accepted as a plain text parameter and cast
-- explicitly inside the function body
-- (p_health_insurance_type::public.health_insurance_type_enum) rather
-- than relying on implicit text-to-enum casting — an invalid value
-- raises a real Postgres casting error, causing the whole call to fail
-- (and roll back) instead of silently coercing or partially applying.
-- The four boolean/date permit and emergency-contact parameters use
-- their native Postgres types directly — no enum involved. No business
-- validation (required provider name, required emergency-contact
-- fields, EU-citizen conditional behavior, permit dependencies, permit
-- expiry rules) is added here — those belong to the future Zod schema.
-- No phone or text normalization is performed here either.

grant select (
  applicant_id,
  health_insurance_type,
  health_insurance_provider_name,
  emergency_first_name,
  emergency_last_name,
  emergency_relationship,
  emergency_phone,
  is_eu_citizen,
  has_residence_permit,
  has_work_permit,
  permit_valid_until
)
on public.applicant_profiles
to service_role;

create or replace function public.update_additional_info(
  p_applicant_id uuid,
  p_health_insurance_type text,
  p_health_insurance_provider_name text,
  p_emergency_first_name text,
  p_emergency_last_name text,
  p_emergency_relationship text,
  p_emergency_phone text,
  p_is_eu_citizen boolean,
  p_has_residence_permit boolean,
  p_has_work_permit boolean,
  p_permit_valid_until date
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.applicant_profiles
  set
    health_insurance_type = p_health_insurance_type::public.health_insurance_type_enum,
    health_insurance_provider_name = p_health_insurance_provider_name,
    emergency_first_name = p_emergency_first_name,
    emergency_last_name = p_emergency_last_name,
    emergency_relationship = p_emergency_relationship,
    emergency_phone = p_emergency_phone,
    is_eu_citizen = p_is_eu_citizen,
    has_residence_permit = p_has_residence_permit,
    has_work_permit = p_has_work_permit,
    permit_valid_until = p_permit_valid_until
  where public.applicant_profiles.applicant_id = p_applicant_id;

  if not found then
    raise exception 'applicant profile not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  update public.applicants
  set
    current_step = greatest(public.applicants.current_step, 6),
    last_activity_at = now()
  where public.applicants.id = p_applicant_id;

  if not found then
    raise exception 'applicant not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  return p_applicant_id;
end;
$$;

revoke all on function public.update_additional_info(
  uuid, text, text, text, text, text, text, boolean, boolean, boolean, date
) from public;
revoke all on function public.update_additional_info(
  uuid, text, text, text, text, text, text, boolean, boolean, boolean, date
) from anon;
revoke all on function public.update_additional_info(
  uuid, text, text, text, text, text, text, boolean, boolean, boolean, date
) from authenticated;

grant execute on function public.update_additional_info(
  uuid, text, text, text, text, text, text, boolean, boolean, boolean, date
) to service_role;
