-- Branch/Standort access control — schema foundation (urgent ticket).
--
-- Business requirement: PowerPeople has exactly 5 branches (Mannheim,
-- Hannover, Stuttgart, Frankfurt, Bremen). Every applicant must choose
-- one during onboarding (Personal Data step, same place gender/marital
-- status already live), and every Office user must have one
-- authoritative assigned branch. This migration only adds the schema
-- (enum, columns, backfill) plus the two applicant-facing RPCs that
-- already existed for Personal Data / submission completeness — see
-- the companion migration (20260908091500) for every Office RPC's
-- branch-enforcement change.
--
-- Backfill decision (explicit product decision, not inferred silently):
-- every existing row in this database predates branch entirely and
-- belongs to the single-branch Mannheim pilot — "Mannheim pilot ticket"
-- is a recurring comment across this codebase (personal-data-schema.ts,
-- document-requirements.ts, the reminder-workflow migration, etc.), and
-- production currently holds exactly 1 office_users row and 22
-- applicants, all from that same pilot. Both existing NULL
-- applicant_profiles.branch rows and the existing office_users row are
-- backfilled to 'Mannheim' below. A branch that is already non-null by
-- the time this runs (should not currently be possible — the column is
-- being added in this very migration — but kept explicit rather than
-- assumed) is never overwritten.

create type public.branch_enum as enum (
  'Mannheim', 'Hannover', 'Stuttgart', 'Frankfurt', 'Bremen'
);

-- ---------------------------------------------------------------------
-- applicant_profiles.branch
-- ---------------------------------------------------------------------
-- Nullable, same as every other Personal Data column (current_status,
-- gender, marital_status, ...) — collected progressively, like the rest
-- of that step; submit_applicant_onboarding (below) is what actually
-- requires it before an applicant can submit, matching this codebase's
-- own "per-step save just persists, only submission enforces
-- completeness" convention.
alter table public.applicant_profiles
  add column branch public.branch_enum;

update public.applicant_profiles
set branch = 'Mannheim'
where branch is null;

-- Column-level grant, same narrow-grant convention as every other
-- Personal Data column (20260728161313_personal_data_access.sql):
-- service_role needs this for the profile loader
-- (lib/applicants/profile-service.ts's loadPersonalDataDraft) and for
-- the Office-side branch-ownership check used outside the RPC layer
-- (lib/office/document-review-service.ts's document-download path,
-- which reads applicant_documents directly rather than through an
-- office_* RPC).
grant select (branch) on public.applicant_profiles to service_role;

-- ---------------------------------------------------------------------
-- office_users.branch
-- ---------------------------------------------------------------------
-- Authoritative: this is the value every Office RPC/service trusts for
-- authorization once resolved server-side via
-- lib/office/authorization.ts's checkOfficeAuthorization() — never
-- client-supplied. Backfilled to 'Mannheim' for the single existing
-- row ("Office PP"), then locked to NOT NULL — unlike
-- applicant_profiles.branch, there is no progressive-save concept for
-- an Office user; a branch-less Office user is a broken authorization
-- state, not a normal in-progress one.
alter table public.office_users
  add column branch public.branch_enum;

update public.office_users
set branch = 'Mannheim'
where branch is null;

alter table public.office_users
  alter column branch set not null;

-- Same column-level grant convention as the table's original migration
-- (20260807090000_create_office_users.sql): only the columns
-- lib/office/authorization.ts's checkOfficeAuthorization() actually
-- reads/writes.
grant select (id, full_name, branch) on public.office_users to authenticated;
grant select (id, full_name, branch), insert (id, full_name, branch), update (id, full_name, branch)
  on public.office_users to service_role;

-- ---------------------------------------------------------------------
-- update_personal_data — add p_branch.
-- ---------------------------------------------------------------------
-- Every existing parameter is required (no defaults at all on this
-- function), so p_branch is added as one more required parameter at
-- the end. Adding a parameter changes the function's argument-type
-- list, so (matching this project's own established drop-before-create
-- pattern for that exact situation) the old 9-arg signature is dropped
-- first rather than replaced in place.
drop function public.update_personal_data(
  uuid, text, text, date, text, text, text, text, text
);

-- Byte-for-byte the live function (20260818090000_permit_document_redesign.sql)
-- otherwise: assert_applicant_in_progress, the derive_is_eu_citizen_from_nationality
-- gate, and the residence/work-permit-clearing-on-EU-status logic are
-- all preserved — only the branch column/parameter is new.
create function public.update_personal_data(
  p_applicant_id uuid,
  p_first_name text,
  p_last_name text,
  p_date_of_birth date,
  p_place_of_birth text,
  p_country_of_birth text,
  p_nationality text,
  p_gender text,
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
  uuid, text, text, date, text, text, text, text, text, public.branch_enum
) from public;
revoke all on function public.update_personal_data(
  uuid, text, text, date, text, text, text, text, text, public.branch_enum
) from anon;
revoke all on function public.update_personal_data(
  uuid, text, text, date, text, text, text, text, text, public.branch_enum
) from authenticated;
grant execute on function public.update_personal_data(
  uuid, text, text, date, text, text, text, text, text, public.branch_enum
) to service_role;

-- ---------------------------------------------------------------------
-- submit_applicant_onboarding — branch becomes required for submission.
-- ---------------------------------------------------------------------
-- Same signature as the live function (20260825050000), so no
-- drop/grant changes needed — only the completeness check gains one
-- more required column, same pattern that migration itself used to add
-- place_of_birth/country_of_birth/gender/marital_status.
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
    nationality, gender, marital_status, branch,
    current_status, other_current_status, preferred_employment_type,
    desired_start_date, weekly_hours, employment_priority,
    account_holder, iban, tax_id,
    insurance_type, insurance_status, provider_name,
    is_eu_citizen
  into
    v_first_name, v_last_name, v_date_of_birth, v_place_of_birth, v_country_of_birth,
    v_street, v_house_number, v_postal_code, v_city, v_country, v_contact_phone,
    v_nationality, v_gender, v_marital_status, v_branch,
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
    or v_nationality is null or v_gender is null or v_marital_status is null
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
