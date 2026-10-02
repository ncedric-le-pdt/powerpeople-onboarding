-- Applicant Anrede (Ticket #79).
--
-- Adds applicant_profiles.salutation: nullable, no default, NO backfill.
-- Applicants created/submitted/exported before this feature keep NULL and
-- are otherwise untouched — Herr/Frau is never invented for them. The
-- check constraint allows NULL (historical rows) and otherwise only the
-- two business values 'Herr' / 'Frau'.
--
-- 1) update_personal_data  — gains p_salutation (signature change: drop +
--    create). Body otherwise byte-for-byte 20260908090000.
-- 2) submit_applicant_onboarding — salutation becomes required for a NEW
--    submission (same pattern as gender/marital_status). Only 'in_progress'
--    applicants can reach the completeness check, so already submitted /
--    completed / exported applicants are unaffected. Body otherwise
--    byte-for-byte 20261004090000.
-- 3) office_get_applicant_detail — returns salutation (return-type change:
--    drop + create). Body otherwise byte-for-byte 20261005090000.
--
-- Column privileges follow the applicant_profiles model (see
-- 20261005090000): anon/authenticated never get the column; service_role
-- may select it. Writes go through the SECURITY DEFINER functions only.

revoke all on table public.applicant_profiles from anon, authenticated;

alter table public.applicant_profiles
  add column salutation text;

alter table public.applicant_profiles
  add constraint applicant_profiles_salutation_check
  check (salutation is null or salutation in ('Herr', 'Frau'));

comment on column public.applicant_profiles.salutation is
  'Applicant Anrede: ''Herr'' or ''Frau''. NULL only for applicants created before this column existed (never backfilled).';

grant select (salutation) on public.applicant_profiles to service_role;

-- 1) update_personal_data
drop function public.update_personal_data(
  uuid, text, text, date, text, text, text, text, text, public.branch_enum
);

create function public.update_personal_data(
  p_applicant_id uuid,
  p_first_name text,
  p_last_name text,
  p_date_of_birth date,
  p_place_of_birth text,
  p_country_of_birth text,
  p_nationality text,
  p_gender text,
  p_salutation text,
  p_marital_status text,
  p_branch public.branch_enum
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_is_eu_citizen boolean;
begin
  perform public.assert_applicant_in_progress(p_applicant_id);

  v_is_eu_citizen := public.derive_is_eu_citizen_from_nationality(p_nationality);

  if v_is_eu_citizen is null then
    raise exception 'nationality is required and must be a recognized value'
      using errcode = 'P0004';
  end if;

  update public.applicant_profiles
  set
    first_name = p_first_name,
    last_name = p_last_name,
    date_of_birth = p_date_of_birth,
    place_of_birth = p_place_of_birth,
    country_of_birth = p_country_of_birth,
    nationality = p_nationality,
    gender = p_gender,
    salutation = p_salutation,
    marital_status = p_marital_status,
    branch = p_branch,
    is_eu_citizen = v_is_eu_citizen,
    residence_permit_valid_until = case when v_is_eu_citizen then null else residence_permit_valid_until end,
    work_permit_valid_until = case when v_is_eu_citizen then null else work_permit_valid_until end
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
  uuid, text, text, date, text, text, text, text, text, text, public.branch_enum
) from public;
revoke all on function public.update_personal_data(
  uuid, text, text, date, text, text, text, text, text, text, public.branch_enum
) from anon;
revoke all on function public.update_personal_data(
  uuid, text, text, date, text, text, text, text, text, text, public.branch_enum
) from authenticated;
grant execute on function public.update_personal_data(
  uuid, text, text, date, text, text, text, text, text, text, public.branch_enum
) to service_role;

-- 2) submit_applicant_onboarding (same signature; grants preserved)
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
  v_place_of_birth text;
  v_country_of_birth text;
  v_street text;
  v_house_number text;
  v_postal_code text;
  v_city text;
  v_country text;
  v_contact_phone text;
  v_nationality text;
  v_gender text;
  v_salutation text;
  v_marital_status text;
  v_branch public.branch_enum;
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
    first_name, last_name, date_of_birth, place_of_birth, country_of_birth,
    street, house_number, postal_code, city, country, contact_phone,
    nationality, gender, salutation, marital_status, branch,
    current_status, other_current_status, preferred_employment_type,
    desired_start_date, weekly_hours, employment_priority,
    account_holder, iban, tax_id,
    insurance_type, insurance_status, provider_name,
    is_eu_citizen
  into
    v_first_name, v_last_name, v_date_of_birth, v_place_of_birth, v_country_of_birth,
    v_street, v_house_number, v_postal_code, v_city, v_country, v_contact_phone,
    v_nationality, v_gender, v_salutation, v_marital_status, v_branch,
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
  -- preferred_employment_type/weekly_hours/employment_priority/
  -- desired_start_date are deliberately not checked here — see this
  -- function's own prior migrations for why. place_of_birth,
  -- country_of_birth, gender, and marital_status were made required by
  -- an earlier migration (the Personal Data step's own remaining
  -- optional fields, made mandatory for the Mannheim pilot); branch is
  -- newly required here (this migration) — the branch/Standort ticket's
  -- own requirement that every applicant choose one of the 5 branches
  -- before completing onboarding.
  if v_first_name is null or v_last_name is null or v_date_of_birth is null
    or v_place_of_birth is null or v_country_of_birth is null
    or v_street is null or v_house_number is null or v_postal_code is null
    or v_city is null or v_country is null or v_contact_phone is null
    or v_nationality is null or v_gender is null or v_salutation is null
    or v_marital_status is null
    or v_branch is null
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
  -- rejected — pending_upload and superseded never count) for an ACTIVE
  -- document type. Retired document types (public.is_retired_document_
  -- type) never count: the applicant's Review page no longer lists them,
  -- so it never asks for this confirmation because of one, and counting
  -- one here would reject that submission.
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
      and not public.is_retired_document_type(document_type)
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

-- 3) office_get_applicant_detail
revoke all on function public.office_get_applicant_detail(uuid, public.branch_enum) from public;
revoke all on function public.office_get_applicant_detail(uuid, public.branch_enum) from anon;
revoke all on function public.office_get_applicant_detail(uuid, public.branch_enum) from authenticated;
revoke all on function public.office_get_applicant_detail(uuid, public.branch_enum) from service_role;

drop function public.office_get_applicant_detail(uuid, public.branch_enum);

create function public.office_get_applicant_detail(
  p_applicant_id uuid,
  p_office_branch public.branch_enum default null
)
returns table (
  applicant_id uuid,
  status public.applicant_status_enum,
  current_step integer,
  last_activity_at timestamptz,
  created_at timestamptz,
  submitted_at timestamptz,
  completed_at timestamptz,

  first_name text,
  last_name text,
  date_of_birth date,
  place_of_birth text,
  country_of_birth text,
  nationality text,
  gender text,
  salutation text,
  marital_status text,

  email text,
  contact_phone text,
  street text,
  house_number text,
  address_addition text,
  postal_code text,
  city text,
  country text,

  current_status public.current_status_enum,
  other_current_status text,
  preferred_employment_type public.employment_type_enum,
  desired_start_date date,
  weekly_hours numeric,
  employment_priority public.employment_priority_enum,
  has_secondary_employment boolean,
  secondary_employment_type public.secondary_employment_type_enum,
  secondary_employment_other text,
  apprenticeship_company_name text,

  account_holder text,
  iban text,
  tax_id text,
  social_security_number text,

  insurance_type public.insurance_type_enum,
  insurance_status public.insurance_status_enum,
  provider_name text,
  is_eu_citizen boolean,
  residence_permit_valid_until date,
  work_permit_valid_until date,

  information_correct boolean,
  privacy_notice_acknowledged boolean,
  document_authenticity_confirmed boolean,
  privacy_notice_version text,
  declarations_confirmed_at timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_office_branch is null then
    raise exception 'office branch is required' using errcode = 'P0004';
  end if;

  if not exists (
    select 1
    from public.applicants a
    join public.applicant_profiles p on p.applicant_id = a.id
    where a.id = p_applicant_id
      and p.branch = p_office_branch
  ) then
    raise exception 'applicant not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  return query
  select
    a.id as applicant_id,
    a.status,
    a.current_step,
    a.last_activity_at,
    a.created_at,
    a.submitted_at,
    a.completed_at,

    p.first_name,
    p.last_name,
    p.date_of_birth,
    p.place_of_birth,
    p.country_of_birth,
    p.nationality,
    p.gender,
    p.salutation,
    p.marital_status,

    a.email,
    p.contact_phone,
    p.street,
    p.house_number,
    p.address_addition,
    p.postal_code,
    p.city,
    p.country,

    p.current_status,
    p.other_current_status,
    p.preferred_employment_type,
    p.desired_start_date,
    p.weekly_hours,
    p.employment_priority,
    p.has_secondary_employment,
    p.secondary_employment_type,
    p.secondary_employment_other,
    p.apprenticeship_company_name,

    p.account_holder,
    p.iban,
    p.tax_id,
    p.social_security_number,

    p.insurance_type,
    p.insurance_status,
    p.provider_name,
    p.is_eu_citizen,
    p.residence_permit_valid_until,
    p.work_permit_valid_until,

    p.information_correct,
    p.privacy_notice_acknowledged,
    p.document_authenticity_confirmed,
    p.privacy_notice_version,
    p.declarations_confirmed_at
  from public.applicants a
  join public.applicant_profiles p on p.applicant_id = a.id
  where a.id = p_applicant_id;
end;
$$;

revoke all on function public.office_get_applicant_detail(uuid, public.branch_enum) from public;
revoke all on function public.office_get_applicant_detail(uuid, public.branch_enum) from anon;
revoke all on function public.office_get_applicant_detail(uuid, public.branch_enum) from authenticated;
grant execute on function public.office_get_applicant_detail(uuid, public.branch_enum) to service_role;
