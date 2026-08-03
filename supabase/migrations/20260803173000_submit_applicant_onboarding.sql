-- Final-submission RPC and Review read grants (Ticket 5.9.1).
--
-- Grants below are for a future Review loader's direct SELECT access —
-- this RPC itself needs none of them, since a SECURITY DEFINER function
-- always reads/writes with the privileges of its owner (postgres),
-- regardless of what is granted to service_role. Only submitted_at,
-- completed_at (on applicants) and the six declaration columns (on
-- applicant_profiles) are newly exposed; every other column already
-- granted by prior migrations is left untouched. Declaration columns
-- remain SELECT-only — no mutation grant is added; every declaration
-- write happens exclusively through this RPC.

grant select (
  id,
  email,
  status,
  submitted_at,
  completed_at,
  current_step
)
on public.applicants
to service_role;

grant select (
  information_correct,
  privacy_notice_acknowledged,
  document_authenticity_confirmed,
  required_consent_given,
  privacy_notice_version,
  declarations_confirmed_at
)
on public.applicant_profiles
to service_role;

-- ---------------------------------------------------------------------
-- submit_applicant_onboarding
-- ---------------------------------------------------------------------
-- Confirmed business rules this function enforces:
--   - missing/rejected documents never block submission;
--   - office verification is never required;
--   - document_authenticity_confirmed is required to be true only when
--     the applicant has at least one non-superseded uploaded document
--     (status uploaded/verified/rejected; pending_upload and superseded
--     never count) — otherwise it is simply stored as false;
--   - idempotent: a second call on an already-submitted applicant
--     returns success immediately, before any further validation or
--     write, leaving submitted_at/declarations_confirmed_at/declaration
--     values exactly as they were from the first successful call;
--   - completed_at is never written here — completion is a separate,
--     future concern;
--   - privacy_notice_version is supplied by the caller and only
--     validated (trimmed, non-empty) — no version string is hardcoded
--     in this migration.
create function public.submit_applicant_onboarding(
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

  -- C. Required profile completeness. Exactly the fields approved for
  -- this ticket — no new mandatory field is introduced. Generic
  -- P0004 for every incompleteness reason; never reveals which column.
  if v_first_name is null or v_last_name is null or v_date_of_birth is null
    or v_street is null or v_house_number is null or v_postal_code is null
    or v_city is null or v_country is null or v_contact_phone is null
    or v_current_status is null or v_preferred_employment_type is null
    or v_desired_start_date is null or v_weekly_hours is null or v_employment_priority is null
    or v_account_holder is null or v_iban is null or v_tax_id is null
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
