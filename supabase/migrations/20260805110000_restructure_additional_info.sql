-- Additional Information database restructuring (Ticket 5.11.6A).
--
-- Scope is exactly two changes to applicant_profiles, both confined to
-- the "Weitere Angaben" step's columns:
--
--   1) Emergency Contact is removed completely: emergency_first_name,
--      emergency_last_name, emergency_relationship, emergency_phone are
--      dropped. No legacy compatibility — deleting the existing
--      production values for these four columns has already been
--      approved. No replacement column, no soft-delete, no archival
--      table.
--
--   2) The health-insurance model is replaced. The old model
--      (health_insurance_type_enum: 'statutory'/'private', plus a
--      free-text provider name) could not represent
--      "familienversichert" at all — see the "Current model
--      limitation" comment this ticket removes from
--      lib/onboarding/additional-info-options.ts. The new model is two
--      independent questions:
--        insurance_type   (new enum: 'gesetzlich', 'privat')
--        insurance_status (new enum: 'self', 'family')
--      plus the existing provider-name column, renamed from
--      health_insurance_provider_name to provider_name (a rename, not
--      a drop+recreate, so its existing data and column-level grant
--      both survive automatically — PostgreSQL privileges and data are
--      tied to the column's underlying attnum, not its name).
--
-- New enums, not a reuse of the old one (per the ticket's explicit
-- instruction) — health_insurance_type_enum's two labels ('statutory',
-- 'private') don't line up with the new German-language values
-- ('gesetzlich', 'privat') anyway, and 'self'/'family' has no
-- pre-existing enum to extend. health_insurance_type_enum is dropped
-- at the end of this migration, once its only column
-- (health_insurance_type) has been dropped — confirmed via
-- information_schema.columns before writing this migration that no
-- other column anywhere in the schema uses this type.
--
-- Data migration (no existing row becomes invalid): every row with
-- health_insurance_type = 'statutory' becomes insurance_type =
-- 'gesetzlich', insurance_status = 'self'; every row with 'private'
-- becomes insurance_type = 'privat', insurance_status = 'self'. A row
-- with health_insurance_type null stays null for both new columns
-- (never had insurance data to migrate). This project's product
-- direction has never distinguished "family-insured" from "self" in
-- the old model — every existing insured row is therefore mapped to
-- 'self', the only status the old model could have meant.
--
-- update_additional_info's signature changes (four emergency
-- parameters removed, two health-insurance parameters replaced with
-- three), so this migration uses the established
-- revoke-all/drop/create/revoke-all/grant sequence for a signature
-- change (matching 20260804170000_employment_active_fields_and_
-- validation.sql's precedent), not create-or-replace.
--
-- submit_applicant_onboarding's signature is unchanged (still the same
-- six parameters), so this migration uses create-or-replace directly,
-- matching the precedent already established by
-- 20260805090000_school_university_certificates_optional.sql and
-- 20260805100000_make_tax_id_optional.sql for body-only changes. Every
-- check unrelated to emergency-contact/health-insurance — declaration
-- validation, document-authenticity non-blocking logic, idempotency on
-- 'submitted', the 'in_progress' status guard, current_step
-- advancement, completed_at (never touched), SECURITY DEFINER,
-- search_path pinned to '', full schema qualification, and
-- service_role-only EXECUTE — is preserved byte-for-byte.
--
-- Nationality, EU-citizenship, residence-permit, and work-permit logic
-- (is_eu_citizen, has_residence_permit, has_work_permit,
-- permit_valid_until) are completely untouched by this migration, per
-- the ticket's explicit scope: that logic belongs to the next ticket.

-- ---------------------------------------------------------------------
-- 1) New enums
-- ---------------------------------------------------------------------
create type public.insurance_type_enum as enum (
  'gesetzlich', 'privat'
);

create type public.insurance_status_enum as enum (
  'self', 'family'
);

-- ---------------------------------------------------------------------
-- 2) Provider name: rename, not drop+recreate, to preserve existing
--    data and the existing column-level grant.
-- ---------------------------------------------------------------------
alter table public.applicant_profiles
  rename column health_insurance_provider_name to provider_name;

-- ---------------------------------------------------------------------
-- 3) New insurance columns, backfilled from the old column before it
--    is dropped.
-- ---------------------------------------------------------------------
alter table public.applicant_profiles
  add column insurance_type public.insurance_type_enum,
  add column insurance_status public.insurance_status_enum;

update public.applicant_profiles
set
  insurance_type = case health_insurance_type
    when 'statutory' then 'gesetzlich'::public.insurance_type_enum
    when 'private' then 'privat'::public.insurance_type_enum
  end,
  insurance_status = case
    when health_insurance_type is not null then 'self'::public.insurance_status_enum
  end
where health_insurance_type is not null;

-- ---------------------------------------------------------------------
-- 4) Drop the old health-insurance-type column and its now-unused
--    enum, and drop the four Emergency Contact columns entirely.
--    Dropping a column automatically drops any privileges granted on
--    it — no explicit revoke is needed first.
-- ---------------------------------------------------------------------
alter table public.applicant_profiles
  drop column health_insurance_type,
  drop column emergency_first_name,
  drop column emergency_last_name,
  drop column emergency_relationship,
  drop column emergency_phone;

drop type public.health_insurance_type_enum;

-- ---------------------------------------------------------------------
-- 5) Grants: add SELECT on the two new columns (provider_name's grant
--    already survived the rename above). The four emergency columns'
--    grants were dropped automatically along with the columns.
-- ---------------------------------------------------------------------
grant select (
  insurance_type,
  insurance_status
)
on public.applicant_profiles
to service_role;

-- ---------------------------------------------------------------------
-- 6) update_additional_info: signature change, so revoke/drop/create.
-- ---------------------------------------------------------------------
revoke all on function public.update_additional_info(
  uuid, text, text, text, text, text, text, boolean, boolean, boolean, date
) from public;
revoke all on function public.update_additional_info(
  uuid, text, text, text, text, text, text, boolean, boolean, boolean, date
) from anon;
revoke all on function public.update_additional_info(
  uuid, text, text, text, text, text, text, boolean, boolean, boolean, date
) from authenticated;
revoke all on function public.update_additional_info(
  uuid, text, text, text, text, text, text, boolean, boolean, boolean, date
) from service_role;

drop function public.update_additional_info(
  uuid, text, text, text, text, text, text, boolean, boolean, boolean, date
);

create function public.update_additional_info(
  p_applicant_id uuid,
  p_insurance_type text,
  p_insurance_status text,
  p_provider_name text,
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
  perform public.assert_applicant_in_progress(p_applicant_id);

  update public.applicant_profiles
  set
    insurance_type = p_insurance_type::public.insurance_type_enum,
    insurance_status = p_insurance_status::public.insurance_status_enum,
    provider_name = p_provider_name,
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
  uuid, text, text, text, boolean, boolean, boolean, date
) from public;
revoke all on function public.update_additional_info(
  uuid, text, text, text, boolean, boolean, boolean, date
) from anon;
revoke all on function public.update_additional_info(
  uuid, text, text, text, boolean, boolean, boolean, date
) from authenticated;
grant execute on function public.update_additional_info(
  uuid, text, text, text, boolean, boolean, boolean, date
) to service_role;

-- ---------------------------------------------------------------------
-- 7) submit_applicant_onboarding: signature unchanged, create-or-
--    replace. Emergency-contact completeness checks removed entirely;
--    the two health-insurance completeness checks
--    (v_health_insurance_type/v_health_insurance_provider_name is
--    null) are replaced with three (v_insurance_type/v_insurance_status/
--    v_provider_name is null). Every other check, and every other part
--    of this function, is copied byte-for-byte from the live function
--    (20260805100000_make_tax_id_optional.sql).
-- ---------------------------------------------------------------------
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
  v_insurance_type public.insurance_type_enum;
  v_insurance_status public.insurance_status_enum;
  v_provider_name text;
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
    insurance_type, insurance_status, provider_name,
    is_eu_citizen, has_residence_permit, has_work_permit
  into
    v_first_name, v_last_name, v_date_of_birth,
    v_street, v_house_number, v_postal_code, v_city, v_country, v_contact_phone,
    v_current_status, v_other_current_status, v_preferred_employment_type,
    v_desired_start_date, v_weekly_hours, v_employment_priority,
    v_account_holder, v_iban, v_tax_id,
    v_insurance_type, v_insurance_status, v_provider_name,
    v_is_eu_citizen, v_has_residence_permit, v_has_work_permit
  from public.applicant_profiles
  where applicant_id = p_applicant_id;

  if not found then
    raise exception 'applicant profile not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  -- C. Required profile completeness. Ticket 5.11.6A removes the four
  -- emergency-contact checks entirely and replaces the two
  -- health-insurance checks with three (insurance_type, insurance_status,
  -- provider_name). tax_id remains excluded (Ticket 5.11.5). Every
  -- other field approved for this ticket is unchanged. Generic P0004
  -- for every incompleteness reason; never reveals which column.
  if v_first_name is null or v_last_name is null or v_date_of_birth is null
    or v_street is null or v_house_number is null or v_postal_code is null
    or v_city is null or v_country is null or v_contact_phone is null
    or v_current_status is null or v_preferred_employment_type is null
    or v_desired_start_date is null or v_weekly_hours is null or v_employment_priority is null
    or v_account_holder is null or v_iban is null
    or v_insurance_type is null or v_insurance_status is null or v_provider_name is null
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
