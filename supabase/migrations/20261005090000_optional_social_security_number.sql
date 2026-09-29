-- Optional Sozialversicherungsnummer (Ticket P1-A2, Phase 1).
--
-- Adds applicant_profiles.social_security_number: nullable, no default,
-- no backfill, no check constraint (normalization and § 2 VKVV
-- structure/check-digit validation live in the application layer,
-- exactly like tax_id — see lib/utils/social-security-number.ts). Every
-- existing applicant keeps NULL and is otherwise untouched.
--
-- Deliberately NOT changed: submit_applicant_onboarding's completeness
-- checks (the field is optional, like tax_id since
-- 20260805100000_make_tax_id_optional.sql), reminder candidate
-- selection, workflow/export-ready transitions, and every Zvoove export
-- function — this phase stores and presents the value in PowerPeople
-- only.
--
-- 1) update_bank_details — gains p_social_security_number. A signature
--    change, so drop + create (same pattern as
--    20260803170000_lock_profile_updates_after_submission.sql, the
--    currently deployed definition). The body is otherwise byte-for-byte
--    that definition: assert_applicant_in_progress (so a submitted
--    applicant can no longer write), the P0002 checks, and the
--    current_step/last_activity_at update are unchanged.
-- 2) office_get_applicant_detail — returns social_security_number. A
--    return-type change, so drop + create. The body is otherwise
--    byte-for-byte the currently deployed definition
--    (20260908091500_branch_standort_rpc_enforcement.sql), including the
--    required p_office_branch and branch-checked P0002 existence check.
--
-- Column access follows the existing applicant_profiles model: no
-- table-level grants, only explicit column-level SELECT for
-- service_role (see 20260731110527_bank_tax_id_access.sql for
-- tax_id). service_role is granted SELECT on the new column so
-- loadBankDetailsDraft can read it; anon/authenticated get nothing.
--
-- Table-level privileges for anon/authenticated are revoked first. A
-- fresh database never grants them, so there this is a no-op; but the
-- production preflight found historical table-level grants for both
-- roles on applicant_profiles (from database default privileges), and
-- a table-level grant automatically covers every column — including a
-- newly added one. Revoking before the column is added means the
-- Sozialversicherungsnummer is never selectable, insertable or
-- updatable by anon/authenticated. Scoped to this table only: other
-- tables, default privileges, RLS policies and service_role are
-- untouched (the wider privilege drift is a separate follow-up).
--
-- Both functions keep SECURITY DEFINER, search_path = '', and full
-- schema qualification. Privileges are restated explicitly — revoke
-- from public, anon, and authenticated, grant execute to service_role
-- only — so a recreated function never inherits EXECUTE for anon/
-- authenticated from database default privileges.

revoke all on table public.applicant_profiles from anon, authenticated;

alter table public.applicant_profiles
  add column social_security_number text;

comment on column public.applicant_profiles.social_security_number is
  'Optional German Sozialversicherungsnummer, stored normalized (12 characters, no spaces, uppercase letter). Sensitive: never log or export.';

grant select (social_security_number) on public.applicant_profiles to service_role;

-- ---------------------------------------------------------------------
-- 1) update_bank_details
-- ---------------------------------------------------------------------
revoke all on function public.update_bank_details(
  uuid, text, text, text
) from public;
revoke all on function public.update_bank_details(
  uuid, text, text, text
) from anon;
revoke all on function public.update_bank_details(
  uuid, text, text, text
) from authenticated;
revoke all on function public.update_bank_details(
  uuid, text, text, text
) from service_role;

drop function public.update_bank_details(
  uuid, text, text, text
);

create function public.update_bank_details(
  p_applicant_id uuid,
  p_account_holder text,
  p_iban text,
  p_tax_id text,
  p_social_security_number text
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform public.assert_applicant_in_progress(p_applicant_id);

  update public.applicant_profiles
  set
    account_holder = p_account_holder,
    iban = p_iban,
    tax_id = p_tax_id,
    social_security_number = p_social_security_number
  where public.applicant_profiles.applicant_id = p_applicant_id;

  if not found then
    raise exception 'applicant profile not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  update public.applicants
  set
    current_step = greatest(public.applicants.current_step, 5),
    last_activity_at = now()
  where public.applicants.id = p_applicant_id;

  if not found then
    raise exception 'applicant not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  return p_applicant_id;
end;
$$;

revoke all on function public.update_bank_details(
  uuid, text, text, text, text
) from public;
revoke all on function public.update_bank_details(
  uuid, text, text, text, text
) from anon;
revoke all on function public.update_bank_details(
  uuid, text, text, text, text
) from authenticated;
grant execute on function public.update_bank_details(
  uuid, text, text, text, text
) to service_role;

-- ---------------------------------------------------------------------
-- 2) office_get_applicant_detail
-- ---------------------------------------------------------------------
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
