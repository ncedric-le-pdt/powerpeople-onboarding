-- Makes Steuer-ID (tax_id) optional throughout the active onboarding
-- flow (Ticket 5.11.5).
--
-- Scope is deliberately narrow: applicant_profiles.tax_id was already
-- nullable with no check constraint, and update_bank_details already
-- accepts a null p_tax_id with no internal validation blocking it —
-- confirmed by inspecting both the live column definition and the live
-- function body before writing this migration. Neither needs any
-- change, so this migration touches only submit_applicant_onboarding.
--
-- The only change to that function is removing `v_tax_id is null` from
-- the required-profile-completeness condition (section C). Every other
-- completeness check (first/last name, date of birth, address fields,
-- contact phone, employment fields, account_holder, iban, health
-- insurance fields, emergency-contact fields, is_eu_citizen, the
-- conditional other_current_status/residence-permit/work-permit
-- checks), the declaration validation block, the document-authenticity
-- non-blocking logic, idempotency on 'submitted', the 'in_progress'
-- status guard, current_step advancement to greatest(current_step, 8),
-- completed_at (never touched by this function, before or after),
-- SECURITY DEFINER, search_path pinned to '', full schema
-- qualification, and service_role-only EXECUTE are all copied
-- byte-for-byte from the live function
-- (20260803173000_submit_applicant_onboarding.sql, unmodified by any
-- later migration). v_tax_id itself stays declared and selected — only
-- its use in the completeness condition is removed, so the diff against
-- the live function is exactly one clause.
--
-- No signature change (still the same six parameters), so this uses
-- `create or replace function` directly, matching the precedent already
-- established by 20260805090000_school_university_certificates_optional.sql
-- for this exact kind of body-only change. No revoke/drop is needed for
-- that reason, but the existing grant is re-stated at the end anyway,
-- matching that same precedent.
create or replace function public.submit_applicant_onboarding(
  p_applicant_id uuid,
  p_information_correct boolean,
  p_privacy_notice_acknowledged boolean,
  p_document_authenticity_confirmed boolean,
  p_required_consent_given boolean,
  p_privacy_notice_version text
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_status public.applicant_status_enum;
  v_first_name text;
  v_last_name text;
  v_date_of_birth date;
  v_street text;
  v_house_number text;
  v_postal_code text;
  v_city text;
  v_country text;
  v_contact_phone text;
  v_current_status public.current_status_enum;
  v_other_current_status text;
  v_preferred_employment_type public.employment_type_enum;
  v_desired_start_date date;
  v_weekly_hours numeric;
  v_employment_priority public.employment_priority_enum;
  v_account_holder text;
  v_iban text;
  v_tax_id text;
  v_health_insurance_type public.health_insurance_type_enum;
  v_health_insurance_provider_name text;
  v_emergency_first_name text;
  v_emergency_last_name text;
  v_emergency_relationship text;
  v_emergency_phone text;
  v_is_eu_citizen boolean;
  v_has_residence_permit boolean;
  v_has_work_permit boolean;
  v_has_active_document boolean;
  v_trimmed_privacy_notice_version text;
begin
  -- A. Applicant existence/status. Idempotent on 'submitted': return
  -- immediately, before any further check or write. 'completed'/
  -- 'archived' are rejected — only 'in_progress' may perform a first
  -- submission.
  select status into v_status
  from public.applicants
  where id = p_applicant_id;

  if not found then
    raise exception 'applicant not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  if v_status = 'submitted' then
    return p_applicant_id;
  end if;

  if v_status <> 'in_progress' then
    raise exception 'applicant is not in progress'
      using errcode = 'P0003';
  end if;

  -- B. Applicant-profile existence, loading exactly the stored values
  -- needed for the completeness checks below. Nothing here trusts
  -- client input for what's "complete" — only the database row.
  select
    first_name, last_name, date_of_birth,
    street, house_number, postal_code, city, country, contact_phone,
    current_status, other_current_status, preferred_employment_type,
    desired_start_date, weekly_hours, employment_priority,
    account_holder, iban, tax_id,
    health_insurance_type, health_insurance_provider_name,
    emergency_first_name, emergency_last_name, emergency_relationship, emergency_phone,
    is_eu_citizen, has_residence_permit, has_work_permit
  into
    v_first_name, v_last_name, v_date_of_birth,
    v_street, v_house_number, v_postal_code, v_city, v_country, v_contact_phone,
    v_current_status, v_other_current_status, v_preferred_employment_type,
    v_desired_start_date, v_weekly_hours, v_employment_priority,
    v_account_holder, v_iban, v_tax_id,
    v_health_insurance_type, v_health_insurance_provider_name,
    v_emergency_first_name, v_emergency_last_name, v_emergency_relationship, v_emergency_phone,
    v_is_eu_citizen, v_has_residence_permit, v_has_work_permit
  from public.applicant_profiles
  where applicant_id = p_applicant_id;

  if not found then
    raise exception 'applicant profile not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  -- C. Required profile completeness. Ticket 5.11.5 removes tax_id
  -- from this condition — Steuer-ID is now optional throughout the
  -- flow, including at final submission. Every other field approved
  -- for this ticket is unchanged. Generic P0004 for every
  -- incompleteness reason; never reveals which column.
  if v_first_name is null or v_last_name is null or v_date_of_birth is null
    or v_street is null or v_house_number is null or v_postal_code is null
    or v_city is null or v_country is null or v_contact_phone is null
    or v_current_status is null or v_preferred_employment_type is null
    or v_desired_start_date is null or v_weekly_hours is null or v_employment_priority is null
    or v_account_holder is null or v_iban is null
    or v_health_insurance_type is null or v_health_insurance_provider_name is null
    or v_emergency_first_name is null or v_emergency_last_name is null
    or v_emergency_relationship is null or v_emergency_phone is null
    or v_is_eu_citizen is null
  then
    raise exception 'applicant profile is incomplete'
      using errcode = 'P0004';
  end if;

  -- Conditional: other_current_status only required when
  -- current_status = 'other' (mirrors employment-schema.ts's
  -- superRefine exactly).
  if v_current_status = 'other'
    and (v_other_current_status is null or btrim(v_other_current_status) = '')
  then
    raise exception 'applicant profile is incomplete'
      using errcode = 'P0004';
  end if;

  -- Conditional: residence/work permit answers only required for
  -- non-EU citizens (mirrors additional-info-schema.ts's superRefine
  -- exactly). permit_valid_until stays optional regardless.
  if v_is_eu_citizen = false
    and (v_has_residence_permit is null or v_has_work_permit is null)
  then
    raise exception 'applicant profile is incomplete'
      using errcode = 'P0004';
  end if;

  -- D. Declaration validation. information_correct,
  -- privacy_notice_acknowledged, and required_consent_given are always
  -- required. document_authenticity_confirmed is required only when at
  -- least one non-superseded uploaded document exists (uploaded,
  -- verified, or rejected — pending_upload and superseded never count,
  -- matching every other active-document rule in this project).
  if p_information_correct is distinct from true
    or p_privacy_notice_acknowledged is distinct from true
    or p_required_consent_given is distinct from true
  then
    raise exception 'required declarations are not confirmed'
      using errcode = 'P0004';
  end if;

  select exists (
    select 1
    from public.applicant_documents
    where applicant_id = p_applicant_id
      and status in ('uploaded', 'verified', 'rejected')
  ) into v_has_active_document;

  if v_has_active_document and p_document_authenticity_confirmed is distinct from true then
    raise exception 'document authenticity must be confirmed'
      using errcode = 'P0004';
  end if;

  -- E. Privacy version: caller-supplied, never hardcoded here.
  v_trimmed_privacy_notice_version := btrim(p_privacy_notice_version);
  if v_trimmed_privacy_notice_version = '' then
    raise exception 'privacy notice version is required'
      using errcode = 'P0004';
  end if;

  -- F. Atomic submission. No document-completeness check, no
  -- office-verification check, no email, no reminder logic.
  -- document_authenticity_confirmed is stored as v_has_active_document:
  -- true only when a qualifying document exists (in which case D above
  -- already guaranteed p_document_authenticity_confirmed = true);
  -- false whenever no qualifying document exists, regardless of what
  -- was passed in.
  update public.applicant_profiles
  set
    information_correct = true,
    privacy_notice_acknowledged = true,
    document_authenticity_confirmed = v_has_active_document,
    required_consent_given = true,
    privacy_notice_version = v_trimmed_privacy_notice_version,
    declarations_confirmed_at = now()
  where applicant_id = p_applicant_id;

  update public.applicants
  set
    status = 'submitted',
    submitted_at = now(),
    last_activity_at = now(),
    current_step = greatest(current_step, 8)
  where id = p_applicant_id;

  return p_applicant_id;
end;
$$;

revoke all on function public.submit_applicant_onboarding(
  uuid, boolean, boolean, boolean, boolean, text
) from public;
revoke all on function public.submit_applicant_onboarding(
  uuid, boolean, boolean, boolean, boolean, text
) from anon;
revoke all on function public.submit_applicant_onboarding(
  uuid, boolean, boolean, boolean, boolean, text
) from authenticated;
grant execute on function public.submit_applicant_onboarding(
  uuid, boolean, boolean, boolean, boolean, text
) to service_role;
