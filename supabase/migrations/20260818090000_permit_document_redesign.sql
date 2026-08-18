-- Applicant/Office UX refinement — Change 3/4: residence & work permit
-- redesign (PowerPeople UX refinement ticket).
--
-- Removes the two yes/no questions "Besitzen Sie einen gültigen
-- Aufenthaltstitel?" / "Besitzen Sie eine gültige Arbeitserlaubnis?"
-- entirely, replacing them with a direct date + document-upload flow —
-- the applicant now sees "Aufenthaltstitel gültig bis [Datum]" and
-- "Arbeitserlaubnis gültig bis [Datum]" immediately, each with its own
-- inline upload (mirroring the existing school/university certificate
-- upload pattern from Ticket 5.11.4/5.13.1), non-blocking either way.
--
-- Every reference to has_residence_permit/has_work_permit was traced
-- before writing this migration (per the ticket's own instruction):
--   - update_personal_data (defense-in-depth clearing on EU status)
--   - update_additional_info (the RPC that wrote these two booleans)
--   - seed_applicant_document_requirements (gated residence_permit/
--     work_permit document applicability on them)
--   - get_document_completion (a CASE branch re-checking them before
--     counting residence_permit/work_permit toward completeness)
--   - submit_applicant_onboarding (required both non-null for a non-EU
--     applicant to submit)
--   - lib/onboarding/document-requirements.ts, additional-info-schema.ts,
--     additional-info-form.tsx (application layer, updated separately)
-- All six are updated in this migration before the columns are ever
-- dropped, so there is no window where a live function references a
-- column that no longer exists.
--
-- Column changes on applicant_profiles:
--   - permit_valid_until renamed to residence_permit_valid_until — a
--     rename, not a drop+recreate, so every existing stored date is
--     preserved exactly (the ticket's own "trace every reference, do
--     not drop data casually" instruction). The single existing column
--     covered only the Aufenthaltstitel concept in practice (Arbeits-
--     erlaubnis never had its own date before this ticket), so this
--     rename is a faithful, lossless mapping.
--   - work_permit_valid_until added (new, nullable date) — the second
--     date the ticket now requires.
--   - has_residence_permit / has_work_permit dropped — the yes/no
--     questions they backed no longer exist anywhere in the applicant
--     UI, and nothing else in this schema depends on them once the six
--     functions above are updated (see the trace above).
--
-- Document-catalog change: residence_permit/work_permit become
-- is_required = false (non-blocking, matching school_certificate/
-- university_enrollment_certificate's existing precedent) and their
-- applicability becomes unconditional on non-EU status alone
-- (is_eu_citizen = false) — no more sub-gate on a prior yes/no answer,
-- since that concept is exactly what this migration removes. The EU/
-- non-EU applicability boundary itself (Ticket 5.11.6B) is untouched.
--
-- No workflow-status change, no progress_percentage change — both
-- belong to this ticket's other changes, in their own migrations.

-- ---------------------------------------------------------------------
-- 1) Column changes
-- ---------------------------------------------------------------------
alter table public.applicant_profiles
  rename column permit_valid_until to residence_permit_valid_until;

-- The rename above carries the column's existing SELECT grant along
-- with it automatically (Postgres privileges are tracked by attnum, not
-- name) — no re-grant needed for residence_permit_valid_until. A newly
-- added column does not inherit anything, though, so work_permit_valid_until
-- needs its own explicit grant below, matching this project's blanket
-- "never grant select on table, always explicit column lists" policy
-- (see 20260803095615_additional_info_access.sql's own grant for the
-- column being renamed here).
alter table public.applicant_profiles
  add column work_permit_valid_until date;

grant select (work_permit_valid_until) on public.applicant_profiles to service_role;

-- ---------------------------------------------------------------------
-- 2) update_personal_data — clear both new date columns on EU status,
--    same defense-in-depth posture as before (create or replace,
--    signature unchanged).
-- ---------------------------------------------------------------------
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

-- ---------------------------------------------------------------------
-- 3) update_additional_info — signature change: the two permit
--    booleans are gone, and the single permit_valid_until date becomes
--    two. Same revoke-all/drop/create/revoke-all/grant sequence this
--    project already uses for a signature change (see
--    20260805120000_nationality_eu_derivation.sql's own precedent for
--    this exact function).
--
--    The old "both permit booleans required for a non-EU applicant"
--    completeness check is removed entirely — permits are now
--    non-blocking regardless of EU status, per the ticket's explicit
--    "must NOT block Speichern und weiter" requirement. Both new dates
--    stay optional either way, same reasoning as before (no way to
--    distinguish "permanent, no expiry" from "not yet answered").
-- ---------------------------------------------------------------------
revoke all on function public.update_additional_info(
  uuid, text, text, text, boolean, boolean, date
) from public;
revoke all on function public.update_additional_info(
  uuid, text, text, text, boolean, boolean, date
) from anon;
revoke all on function public.update_additional_info(
  uuid, text, text, text, boolean, boolean, date
) from authenticated;
revoke all on function public.update_additional_info(
  uuid, text, text, text, boolean, boolean, date
) from service_role;

drop function public.update_additional_info(
  uuid, text, text, text, boolean, boolean, date
);

create function public.update_additional_info(
  p_applicant_id uuid,
  p_insurance_type text,
  p_insurance_status text,
  p_provider_name text,
  p_residence_permit_valid_until date,
  p_work_permit_valid_until date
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

  select is_eu_citizen into v_is_eu_citizen
  from public.applicant_profiles
  where applicant_id = p_applicant_id;

  if not found then
    raise exception 'applicant profile not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  if v_is_eu_citizen is null then
    raise exception 'EU citizenship status is not yet determined'
      using errcode = 'P0004';
  end if;

  update public.applicant_profiles
  set
    insurance_type = p_insurance_type::public.insurance_type_enum,
    insurance_status = p_insurance_status::public.insurance_status_enum,
    provider_name = p_provider_name,
    residence_permit_valid_until = case when v_is_eu_citizen then null else p_residence_permit_valid_until end,
    work_permit_valid_until = case when v_is_eu_citizen then null else p_work_permit_valid_until end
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
  uuid, text, text, text, date, date
) from public;
revoke all on function public.update_additional_info(
  uuid, text, text, text, date, date
) from anon;
revoke all on function public.update_additional_info(
  uuid, text, text, text, date, date
) from authenticated;
grant execute on function public.update_additional_info(
  uuid, text, text, text, date, date
) to service_role;

-- ---------------------------------------------------------------------
-- 4) seed_applicant_document_requirements — residence_permit/work_permit
--    become is_required = false (non-blocking) and unconditional on
--    non-EU status alone (create or replace — signature unchanged).
--    v_has_residence_permit/v_has_work_permit are dropped entirely,
--    since the columns they read no longer exist after step 6 below.
-- ---------------------------------------------------------------------
create or replace function public.seed_applicant_document_requirements(
  p_applicant_id uuid
)
returns table (
  requirement_id uuid,
  document_type text,
  is_required boolean,
  max_files smallint
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_applicant_status public.applicant_status_enum;
  v_current_status public.current_status_enum;
  v_is_eu_citizen boolean;
  v_applicable_types text[];
begin
  select status into v_applicant_status
  from public.applicants
  where id = p_applicant_id;

  if not found then
    raise exception 'applicant not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  if v_applicant_status not in ('in_progress', 'submitted', 'completed', 'archived') then
    raise exception 'applicant is not in progress'
      using errcode = 'P0003';
  end if;

  select current_status, is_eu_citizen
  into v_current_status, v_is_eu_citizen
  from public.applicant_profiles
  where applicant_id = p_applicant_id;

  if not found then
    raise exception 'applicant profile not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  execute $seed$
    with catalog (document_type, is_required, max_files, reason, applies) as (
      values
        ('identity_document', true, 2::smallint, 'Personalausweis oder Reisepass.', $2 = true),
        ('residence_permit', false, 2::smallint,
          'Sie können Ihren Aufenthaltstitel direkt hier hochladen. Sie kann auch später nachgereicht werden.',
          $2 = false),
        ('work_permit', false, 2::smallint,
          'Sie können Ihre Arbeitserlaubnis direkt hier hochladen. Sie kann auch später nachgereicht werden.',
          $2 = false),
        ('school_certificate', false, 1::smallint,
          'Sie können Ihre Schulbescheinigung direkt hier hochladen. Sie kann auch später nachgereicht werden.',
          $3 = 'school_student'),
        ('university_enrollment_certificate', false, 1::smallint,
          'Sie können Ihre Immatrikulationsbescheinigung direkt hier hochladen. Sie kann auch später nachgereicht werden.',
          $3 = 'university_student'),
        ('infection_protection_instruction', true, 1::smallint, 'Nachweis über die Belehrung nach dem Infektionsschutzgesetz.', true)
    ),
    applicable as (
      select document_type, is_required, max_files, reason
      from catalog
      where applies
    ),
    ins as (
      insert into public.applicant_document_requirements (
        applicant_id, document_type, is_required, max_files, reason
      )
      select $1, document_type, is_required, max_files, reason
      from applicable
      on conflict (applicant_id, document_type) do update
      set
        is_required = excluded.is_required,
        reason = excluded.reason,
        max_files = excluded.max_files
      returning document_type
    )
    select array_agg(document_type) from ins
  $seed$
  into v_applicable_types
  using p_applicant_id, v_is_eu_citizen, v_current_status;

  return query
  select
    r.id as requirement_id,
    r.document_type,
    r.is_required,
    r.max_files
  from public.applicant_document_requirements r
  where r.applicant_id = p_applicant_id
    and r.document_type = any(v_applicable_types);
end;
$$;

revoke all on function public.seed_applicant_document_requirements(uuid) from public;
revoke all on function public.seed_applicant_document_requirements(uuid) from anon;
revoke all on function public.seed_applicant_document_requirements(uuid) from authenticated;
grant execute on function public.seed_applicant_document_requirements(uuid) to service_role;

-- ---------------------------------------------------------------------
-- 5) get_document_completion — the residence_permit/work_permit CASE
--    branches are removed: those two document types are never
--    is_required = true anymore (step 4 above), so they can never reach
--    this function's r.is_required = true filter in the first place —
--    the branches would be unreachable dead code even before considering
--    that the columns they read no longer exist (create or replace,
--    signature unchanged).
-- ---------------------------------------------------------------------
create or replace function public.get_document_completion(p_applicant_id uuid)
returns table (
  required_count bigint,
  completed_required_count bigint,
  is_complete boolean
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_current_status public.current_status_enum;
  v_is_eu_citizen boolean;
begin
  if not exists (select 1 from public.applicants where id = p_applicant_id) then
    raise exception 'applicant not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  -- No "profile not found" check here, matching this function's
  -- existing behavior (it never had one) — if no profile row exists,
  -- every variable below stays null, and the CASE below's null
  -- comparisons correctly resolve to "not applicable" for the
  -- conditional types rather than raising, so this function degrades
  -- gracefully to counting only unconditionally-applicable required
  -- types instead of erroring.
  select current_status, is_eu_citizen
  into v_current_status, v_is_eu_citizen
  from public.applicant_profiles
  where applicant_id = p_applicant_id;

  return query
  select
    count(*) as required_count,
    count(*) filter (
      where exists (
        select 1
        from public.applicant_documents ad
        where ad.requirement_id = r.id
          and ad.status in ('uploaded', 'verified')
      )
    ) as completed_required_count,
    count(*) = count(*) filter (
      where exists (
        select 1
        from public.applicant_documents ad
        where ad.requirement_id = r.id
          and ad.status in ('uploaded', 'verified')
      )
    ) as is_complete
  from public.applicant_document_requirements r
  where r.applicant_id = p_applicant_id
    and r.is_required = true
    -- Obsolete types (Ticket 5.11.8) are explicitly excluded here,
    -- not merely relied upon to be is_required = false — a historical
    -- apprenticeship_document row is is_required = true and would
    -- otherwise incorrectly resume counting once its dedicated CASE
    -- branch is removed below. See this migration's header comment.
    and r.document_type not in (
      'apprenticeship_document', 'curriculum_vitae', 'driver_license', 'certificates', 'other_document'
    )
    and (
      case r.document_type
        when 'identity_document' then v_is_eu_citizen = true
        else true
      end
    );
end;
$$;

revoke all on function public.get_document_completion(uuid) from public;
revoke all on function public.get_document_completion(uuid) from anon;
revoke all on function public.get_document_completion(uuid) from authenticated;
grant execute on function public.get_document_completion(uuid) to service_role;

-- ---------------------------------------------------------------------
-- 6) submit_applicant_onboarding — the non-EU "both permit booleans
--    required" completeness check is removed. Signature unchanged (5
--    args, per 20260814090000_office_applicant_review_workflow.sql's
--    live version) — every other check/behavior (including that
--    migration's own workflow-row/event inserts) is preserved
--    byte-for-byte.
-- ---------------------------------------------------------------------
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
  if v_first_name is null or v_last_name is null or v_date_of_birth is null
    or v_street is null or v_house_number is null or v_postal_code is null
    or v_city is null or v_country is null or v_contact_phone is null
    or v_nationality is null
    or v_current_status is null
    or v_desired_start_date is null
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
  -- entirely optional, regardless of EU status, per this ticket's own
  -- "must not block Speichern und weiter" requirement.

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

  -- G. Start the Office review workflow (Ticket 5.13.4) at exactly this
  -- write boundary — unchanged from the live function.
  insert into public.applicant_office_workflow (applicant_id, status)
  values (p_applicant_id, 'submitted')
  on conflict (applicant_id) do nothing;

  insert into public.applicant_workflow_events (applicant_id, from_status, to_status, changed_by, reason)
  values (p_applicant_id, null, 'submitted', null, null);

  return p_applicant_id;
end;
$$;

revoke all on function public.submit_applicant_onboarding(
  uuid, boolean, boolean, boolean, text
) from public;
revoke all on function public.submit_applicant_onboarding(
  uuid, boolean, boolean, boolean, text
) from anon;
revoke all on function public.submit_applicant_onboarding(
  uuid, boolean, boolean, boolean, text
) from authenticated;
grant execute on function public.submit_applicant_onboarding(
  uuid, boolean, boolean, boolean, text
) to service_role;

-- ---------------------------------------------------------------------
-- 7) office_get_applicant_detail — return-table change (has_residence_
--    permit/has_work_permit/permit_valid_until replaced by
--    residence_permit_valid_until/work_permit_valid_until), so the
--    function's return type changes — Postgres requires drop+create for
--    that, not create or replace (same rule this project has already
--    hit for a signature change; here it's the return type instead).
--    Every other column/behavior is preserved byte-for-byte from
--    20260812090000_office_applicant_detail_rpcs.sql.
-- ---------------------------------------------------------------------
drop function public.office_get_applicant_detail(uuid);

create function public.office_get_applicant_detail(
  p_applicant_id uuid
)
returns table (
  applicant_id uuid,
  status public.applicant_status_enum,
  current_step integer,
  progress_percentage smallint,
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
  if not exists (
    select 1
    from public.applicants a
    join public.applicant_profiles p on p.applicant_id = a.id
    where a.id = p_applicant_id
  ) then
    raise exception 'applicant not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  return query
  select
    a.id as applicant_id,
    a.status,
    a.current_step,
    a.progress_percentage,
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

revoke all on function public.office_get_applicant_detail(uuid) from public;
revoke all on function public.office_get_applicant_detail(uuid) from anon;
revoke all on function public.office_get_applicant_detail(uuid) from authenticated;
grant execute on function public.office_get_applicant_detail(uuid) to service_role;

-- ---------------------------------------------------------------------
-- 8) Drop the now-fully-unreferenced boolean columns. Every function
--    above has already stopped reading them by this point in the
--    migration.
-- ---------------------------------------------------------------------
alter table public.applicant_profiles
  drop column has_residence_permit,
  drop column has_work_permit;
