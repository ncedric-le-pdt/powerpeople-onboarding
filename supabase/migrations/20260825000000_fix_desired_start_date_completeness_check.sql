-- Production bug fix: submit_applicant_onboarding still required
-- desired_start_date to be non-null, but Ticket 5.11.3
-- (20260804170000_employment_active_fields_and_validation.sql,
-- lib/onboarding/employment-schema.ts) made the field genuinely
-- optional — "empty is always valid; only a *supplied* value must be a
-- real, non-past calendar date."
--
-- 20260806090000_remove_obsolete_employment_completeness_checks.sql
-- already fixed this exact category of bug for three sibling fields
-- update_employment stopped populating at the same time
-- (preferred_employment_type, weekly_hours, employment_priority) — its
-- own comment calls it out as "production bug fix: ... requiring them
-- non-null made submission impossible for every applicant created
-- after that change." desired_start_date needed the identical fix but
-- was missed; every completeness check reproduced since (most recently
-- 20260818100000_office_workflow_status_simplification.sql) carried
-- the stale `or v_desired_start_date is null` clause forward unchanged.
--
-- No test caught this because every fixture used to build a "complete"
-- profile for submission tests (tests/helpers/applicant-fixtures.ts's
-- completeEuApplicantProfile/completeNonEuApplicantProfile) explicitly
-- supplies desiredStartDate: "2027-01-01" — an applicant who legitimately
-- leaves this optional field blank, exactly as Ticket 5.11.3 intends,
-- was never exercised.
--
-- Byte-for-byte identical to the live function otherwise: same
-- signature, so no drop/grant changes needed.
create or replace function public.submit_applicant_onboarding(
  p_applicant_id uuid,
  p_information_correct boolean,
  p_privacy_notice_acknowledged boolean,
  p_document_authenticity_confirmed boolean,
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
  v_nationality text;
  v_current_status public.current_status_enum;
  v_other_current_status text;
  v_preferred_employment_type public.employment_type_enum;
  v_desired_start_date date;
  v_weekly_hours numeric;
  v_employment_priority public.employment_priority_enum;
  v_account_holder text;
  v_iban text;
  v_tax_id text;
  v_insurance_type public.insurance_type_enum;
  v_insurance_status public.insurance_status_enum;
  v_provider_name text;
  v_is_eu_citizen boolean;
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
    nationality,
    current_status, other_current_status, preferred_employment_type,
    desired_start_date, weekly_hours, employment_priority,
    account_holder, iban, tax_id,
    insurance_type, insurance_status, provider_name,
    is_eu_citizen
  into
    v_first_name, v_last_name, v_date_of_birth,
    v_street, v_house_number, v_postal_code, v_city, v_country, v_contact_phone,
    v_nationality,
    v_current_status, v_other_current_status, v_preferred_employment_type,
    v_desired_start_date, v_weekly_hours, v_employment_priority,
    v_account_holder, v_iban, v_tax_id,
    v_insurance_type, v_insurance_status, v_provider_name,
    v_is_eu_citizen
  from public.applicant_profiles
  where applicant_id = p_applicant_id;

  if not found then
    raise exception 'applicant profile not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  -- C. Required profile completeness. Generic P0004 for every
  -- incompleteness reason; never reveals which column.
  -- preferred_employment_type/weekly_hours/employment_priority are
  -- deliberately not checked here — update_employment no longer
  -- populates them (20260806090000_remove_obsolete_employment_completeness_checks.sql).
  -- desired_start_date is deliberately not checked here either, for the
  -- same reason: Ticket 5.11.3 made it an optional field (this
  -- migration's own fix — see its header comment).
  if v_first_name is null or v_last_name is null or v_date_of_birth is null
    or v_street is null or v_house_number is null or v_postal_code is null
    or v_city is null or v_country is null or v_contact_phone is null
    or v_nationality is null
    or v_current_status is null
    or v_account_holder is null or v_iban is null
    or v_insurance_type is null or v_insurance_status is null or v_provider_name is null
    or v_is_eu_citizen is null
  then
    raise exception 'applicant profile is incomplete'
      using errcode = 'P0004';
  end if;

  -- Conditional: the stored is_eu_citizen must match what nationality
  -- currently derives to. A single IS DISTINCT FROM comparison catches
  -- both an unrecognized nationality (the helper returns null here,
  -- distinct from the already-confirmed non-null v_is_eu_citizen above)
  -- and any other drift between the two columns.
  if public.derive_is_eu_citizen_from_nationality(v_nationality) is distinct from v_is_eu_citizen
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

  -- The former non-EU "both permit booleans required" check is gone —
  -- residence/work permit uploads (and their expiry dates) are now
  -- entirely optional, regardless of EU status.

  -- D. Declaration validation. information_correct and
  -- privacy_notice_acknowledged are always required.
  -- document_authenticity_confirmed is required only when at least one
  -- non-superseded uploaded document exists (uploaded, verified, or
  -- rejected — pending_upload and superseded never count).
  if p_information_correct is distinct from true
    or p_privacy_notice_acknowledged is distinct from true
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

  -- F. Atomic submission.
  update public.applicant_profiles
  set
    information_correct = true,
    privacy_notice_acknowledged = true,
    document_authenticity_confirmed = v_has_active_document,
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

  -- G. Start the Office review workflow at exactly this write boundary.
  -- Ticket UX refinement, Change 5: the initial workflow state is now
  -- 'new' ("Neu"), not 'submitted'.
  insert into public.applicant_office_workflow (applicant_id, status)
  values (p_applicant_id, 'new')
  on conflict (applicant_id) do nothing;

  insert into public.applicant_workflow_events (applicant_id, from_status, to_status, changed_by, reason)
  values (p_applicant_id, null, 'new', null, null);

  return p_applicant_id;
end;
$$;
