-- BANK-02: persisted bank identification (bank name + BIC) for the stored IBAN.
--
-- The application identifies a German bank from the IBAN's Bankleitzahl using
-- the Deutsche Bundesbank's Bankleitzahlendatei (docs/bank-directory.md). This
-- migration stores the result next to the IBAN it belongs to, keeps it
-- consistent with that IBAN, and lets Office and Lohn read it. Nothing about
-- IBAN or account-holder validation, the Zvoove export, or who may edit
-- changes.
--
--   1) applicant_profiles gains nullable identification columns. Every
--      existing row keeps NULL in all of them ("never determined"); nothing
--      is backfilled here (the directory lives in the application, not in
--      the database). Legacy rows are identified live for display and
--      persisted the next time the IBAN is saved.
--   2) A row-level CHECK keeps the columns self-consistent (all NULL, or a
--      complete 'identified' / 'not_found' / 'not_applicable' record).
--   3) A BEFORE trigger binds the identification to the IBAN stored in the
--      same row: whenever the identification no longer describes that IBAN
--      (a different Bankleitzahl, a different country, no IBAN) it is cleared
--      in the same statement. No code path - the applicant step, a staff
--      correction, a future writer - can leave an old bank name or BIC next
--      to a different IBAN. An IBAN change within the SAME Bankleitzahl keeps
--      a valid identification, because that is exactly what it was derived
--      from.
--   4) update_bank_details gains optional identification parameters (the
--      application derives them from the IBAN on the server; the browser
--      never supplies them). Callers that pass none - an application build
--      from before this migration - simply store no identification, so the
--      old build keeps working unchanged.
--   5) set_bank_identification persists an identification for the IBAN that
--      is already stored (for a row that was never identified, e.g. a draft
--      saved before this migration, before a submission snapshot is taken).
--      If it no longer matches the stored IBAN nothing is persisted.
--   6) office_get_applicant_bank / lohn_get_applicant_bank are read-only and
--      reuse the exact access checks of the existing Office and Lohn RPCs.
--   7) staff_update_applicant_profile takes the identification too, so a staff
--      IBAN correction and its bank identification are ONE authorized,
--      audited transaction (section 7; set_bank_identification remains for
--      rows that were never identified, e.g. before a submission snapshot).
--
-- Forward-only. The replaced update_bank_details and staff_update_applicant_profile
-- keep every existing behavior and error ordering of BANK-01 (20261023090000);
-- the upgrade test compares the staff function before/after with a reviewed diff.

-- ---------------------------------------------------------------------
-- 1) Columns
-- ---------------------------------------------------------------------
alter table public.applicant_profiles
  add column bank_code text,
  add column bank_name text,
  add column bic text,
  add column bank_lookup_status text,
  add column bank_lookup_source text,
  add column bank_directory_version text,
  add column bank_identified_at timestamptz;

alter table public.applicant_profiles
  add constraint applicant_profiles_bank_code_check
    check (bank_code is null or bank_code ~ '^[0-9]{8}$'),
  add constraint applicant_profiles_bank_name_check
    check (bank_name is null or (bank_name <> '' and char_length(bank_name) <= 200)),
  add constraint applicant_profiles_bic_check
    check (bic is null or bic ~ '^[A-Z0-9]{4}[A-Z]{2}[A-Z0-9]{2}([A-Z0-9]{3})?$'),
  add constraint applicant_profiles_bank_lookup_status_check
    check (bank_lookup_status is null or bank_lookup_status in ('identified', 'not_found', 'not_applicable')),
  add constraint applicant_profiles_bank_lookup_source_check
    check (bank_lookup_source is null or bank_lookup_source = 'bundesbank_blz'),
  add constraint applicant_profiles_bank_directory_version_check
    check (bank_directory_version is null or bank_directory_version ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  add constraint applicant_profiles_bank_identification_shape
    check (
      -- never determined (every existing row)
      (bank_lookup_status is null
        and bank_code is null and bank_name is null and bic is null
        and bank_lookup_source is null and bank_directory_version is null and bank_identified_at is null)
      -- German bank found in the directory (BIC may legitimately be unpublished)
      or (bank_lookup_status = 'identified'
        and bank_code is not null and bank_name is not null
        and bank_lookup_source is not null and bank_directory_version is not null and bank_identified_at is not null)
      -- German IBAN whose Bankleitzahl is not in the directory (or that has no usable one)
      or (bank_lookup_status = 'not_found'
        and bank_name is null and bic is null
        and bank_lookup_source is not null and bank_directory_version is not null and bank_identified_at is not null)
      -- non-German IBAN: no lookup is possible, nothing is invented
      or (bank_lookup_status = 'not_applicable'
        and bank_code is null and bank_name is null and bic is null
        and bank_lookup_source is not null and bank_directory_version is not null and bank_identified_at is not null)
    );

-- Same pattern as every other applicant_profiles column the application reads
-- directly (20260731032217_bank_details_access.sql): column-level SELECT for
-- service_role only.
grant select (
  bank_code,
  bank_name,
  bic,
  bank_lookup_status,
  bank_lookup_source,
  bank_directory_version,
  bank_identified_at
) on public.applicant_profiles to service_role;

-- ---------------------------------------------------------------------
-- 2) Binding of the identification to the stored IBAN
-- ---------------------------------------------------------------------
-- The single definition of "this identification describes this IBAN", used by the
-- trigger below and by set_bank_identification. Judged on the normalized IBAN
-- (spaces removed, uppercased), like the IBAN validation itself.
create function public.internal_bank_identification_describes_iban(
  p_iban text,
  p_status text,
  p_bank_code text
)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select coalesce(
    (
      with n(v) as (select upper(regexp_replace(coalesce(p_iban, ''), '\s+', '', 'g')))
      select case p_status
        when 'identified' then
          left(n.v, 2) = 'DE' and length(n.v) = 22 and substr(n.v, 5, 8) = p_bank_code
        when 'not_found' then
          left(n.v, 2) = 'DE'
          and ((length(n.v) = 22 and substr(n.v, 5, 8) = p_bank_code)
               or (length(n.v) <> 22 and p_bank_code is null))
        when 'not_applicable' then
          n.v <> '' and left(n.v, 2) <> 'DE'
        else false
      end
      from n
    ),
    false
  );
$$;

revoke all on function public.internal_bank_identification_describes_iban(text, text, text) from public, anon, authenticated;

create function public.internal_applicant_profiles_bank_binding()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.bank_lookup_status is null then
    return new;
  end if;

  if not public.internal_bank_identification_describes_iban(new.iban, new.bank_lookup_status, new.bank_code) then
    new.bank_code := null;
    new.bank_name := null;
    new.bic := null;
    new.bank_lookup_status := null;
    new.bank_lookup_source := null;
    new.bank_directory_version := null;
    new.bank_identified_at := null;
  end if;

  return new;
end;
$$;

revoke all on function public.internal_applicant_profiles_bank_binding() from public, anon, authenticated;

create trigger applicant_profiles_bank_identification_binding
  before insert or update of iban, bank_code, bank_name, bic, bank_lookup_status,
    bank_lookup_source, bank_directory_version, bank_identified_at
  on public.applicant_profiles
  for each row
  execute function public.internal_applicant_profiles_bank_binding();

-- ---------------------------------------------------------------------
-- 3) update_bank_details - + optional identification
-- ---------------------------------------------------------------------
drop function public.update_bank_details(uuid, text, text, text, text);

create function public.update_bank_details(
  p_applicant_id uuid,
  p_account_holder text,
  p_iban text,
  p_tax_id text,
  p_social_security_number text,
  p_bank_code text default null,
  p_bank_name text default null,
  p_bic text default null,
  p_bank_lookup_status text default null,
  p_bank_directory_version text default null
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform public.assert_applicant_in_progress(p_applicant_id);

  -- BANK-02: the identification is written in the SAME statement as the IBAN
  -- it was derived from. Passing none (an older application build) stores
  -- none, so an old identification can never stay next to a new IBAN; the
  -- binding trigger additionally guards every other writer.
  update public.applicant_profiles
  set
    account_holder = p_account_holder,
    iban = p_iban,
    tax_id = p_tax_id,
    social_security_number = p_social_security_number,
    bank_code = case when p_bank_lookup_status is null then null else p_bank_code end,
    bank_name = case when p_bank_lookup_status is null then null else p_bank_name end,
    bic = case when p_bank_lookup_status is null then null else p_bic end,
    bank_lookup_status = p_bank_lookup_status,
    bank_lookup_source = case when p_bank_lookup_status is null then null else 'bundesbank_blz' end,
    bank_directory_version = case when p_bank_lookup_status is null then null else p_bank_directory_version end,
    bank_identified_at = case when p_bank_lookup_status is null then null else now() end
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

  -- BANK-01: validation, placed after every existing check and write so
  -- the existing error ordering (P0003 / P0002 first) is untouched. An
  -- exception rolls back the whole function, so nothing is persisted when
  -- it fires. The IBAN is judged in its normalized form (spaces removed,
  -- uppercased) but stored exactly as supplied, as before.
  if p_account_holder is null
    or p_account_holder !~ '\S'
    or char_length(btrim(p_account_holder)) > 100
  then
    raise exception 'invalid account holder'
      using errcode = 'P0004', hint = 'account_holder:invalid';
  end if;

  if p_iban is null
    or not public.internal_is_valid_iban(upper(regexp_replace(p_iban, '\s+', '', 'g')))
  then
    raise exception 'invalid iban'
      using errcode = 'P0004', hint = 'iban:invalid';
  end if;

  return p_applicant_id;
end;
$$;

revoke all on function public.update_bank_details(
  uuid, text, text, text, text, text, text, text, text, text
) from public;
revoke all on function public.update_bank_details(
  uuid, text, text, text, text, text, text, text, text, text
) from anon;
revoke all on function public.update_bank_details(
  uuid, text, text, text, text, text, text, text, text, text
) from authenticated;
grant execute on function public.update_bank_details(
  uuid, text, text, text, text, text, text, text, text, text
) to service_role;

-- ---------------------------------------------------------------------
-- 4) set_bank_identification - identification for the IBAN already stored
-- ---------------------------------------------------------------------
-- Returns the status that is stored afterwards, or NULL when the identification
-- does not describe the IBAN currently stored (for example the IBAN was corrected
-- again in between): then NOTHING is written and the row - including a valid
-- identification of the current IBAN - stays exactly as it is.
create function public.set_bank_identification(
  p_applicant_id uuid,
  p_bank_code text,
  p_bank_name text,
  p_bic text,
  p_bank_lookup_status text,
  p_bank_directory_version text
)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_iban text;
begin
  if p_bank_lookup_status is null
    or p_bank_lookup_status not in ('identified', 'not_found', 'not_applicable')
  then
    raise exception 'invalid bank lookup status' using errcode = 'P0004';
  end if;

  -- Row lock first: a concurrent correction of the IBAN waits, so the check below
  -- and the write act on the same IBAN.
  select p.iban into v_iban
  from public.applicant_profiles p
  where p.applicant_id = p_applicant_id
  for update;

  if not found then
    raise exception 'applicant profile not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  if not public.internal_bank_identification_describes_iban(v_iban, p_bank_lookup_status, p_bank_code) then
    return null;
  end if;

  update public.applicant_profiles
  set
    bank_code = p_bank_code,
    bank_name = p_bank_name,
    bic = p_bic,
    bank_lookup_status = p_bank_lookup_status,
    bank_lookup_source = 'bundesbank_blz',
    bank_directory_version = p_bank_directory_version,
    bank_identified_at = now()
  where public.applicant_profiles.applicant_id = p_applicant_id;

  return (
    select p.bank_lookup_status from public.applicant_profiles p where p.applicant_id = p_applicant_id
  );
end;
$$;

revoke all on function public.set_bank_identification(uuid, text, text, text, text, text) from public;
revoke all on function public.set_bank_identification(uuid, text, text, text, text, text) from anon;
revoke all on function public.set_bank_identification(uuid, text, text, text, text, text) from authenticated;
grant execute on function public.set_bank_identification(uuid, text, text, text, text, text) to service_role;

-- ---------------------------------------------------------------------
-- 5) Office read
-- ---------------------------------------------------------------------
-- Same access check as office_get_applicant_documents: the applicant must
-- belong to the Office user's branch (P0002 otherwise, no existence oracle).
create function public.office_get_applicant_bank(
  p_applicant_id uuid,
  p_office_branch public.branch_enum default null
)
returns table (
  bank_code text,
  bank_name text,
  bic text,
  bank_lookup_status text,
  bank_directory_version text,
  bank_identified_at timestamptz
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
    p.bank_code,
    p.bank_name,
    p.bic,
    p.bank_lookup_status,
    p.bank_directory_version,
    p.bank_identified_at
  from public.applicant_profiles p
  where p.applicant_id = p_applicant_id;
end;
$$;

revoke all on function public.office_get_applicant_bank(uuid, public.branch_enum) from public;
revoke all on function public.office_get_applicant_bank(uuid, public.branch_enum) from anon;
revoke all on function public.office_get_applicant_bank(uuid, public.branch_enum) from authenticated;
grant execute on function public.office_get_applicant_bank(uuid, public.branch_enum) to service_role;

-- ---------------------------------------------------------------------
-- 6) Lohn read
-- ---------------------------------------------------------------------
-- Same access check as lohn_get_applicant_profile: the Lohn user's branch and
-- the applicant must be in that branch's Lohn review population (already
-- exported to Zvoove); P0002 otherwise.
create function public.lohn_get_applicant_bank(
  p_lohn_user_id uuid,
  p_applicant_id uuid
)
returns table (
  account_holder text,
  iban text,
  bank_code text,
  bank_name text,
  bic text,
  bank_lookup_status text,
  bank_directory_version text,
  bank_identified_at timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_branch public.branch_enum;
begin
  v_branch := public.internal_lohn_user_branch(p_lohn_user_id);

  if not exists (
    select 1 from public.internal_lohn_review_states(v_branch) s
    where s.applicant_id = p_applicant_id
  ) then
    raise exception 'applicant not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  return query
  select
    p.account_holder,
    p.iban,
    p.bank_code,
    p.bank_name,
    p.bic,
    p.bank_lookup_status,
    p.bank_directory_version,
    p.bank_identified_at
  from public.applicant_profiles p
  where p.applicant_id = p_applicant_id;
end;
$$;

revoke all on function public.lohn_get_applicant_bank(uuid, uuid) from public;
revoke all on function public.lohn_get_applicant_bank(uuid, uuid) from anon;
revoke all on function public.lohn_get_applicant_bank(uuid, uuid) from authenticated;
grant execute on function public.lohn_get_applicant_bank(uuid, uuid) to service_role;

-- ---------------------------------------------------------------------
-- 7) staff_update_applicant_profile - bank correction and identification in ONE transaction
-- ---------------------------------------------------------------------
-- The body is the BANK-01 definition (20261023090000), unchanged except for the
-- five optional trailing parameters and the three marked BANK-02 blocks: the
-- request check and the identification written right after the IBAN. Lifecycle
-- (Office before the Zvoove export, Lohn after it), authorization, version
-- conflict, validation, locking and the audit trail are untouched and all run
-- BEFORE anything of the identification is written. An application build from
-- before this migration calls the six-argument form (named arguments with
-- defaults): the IBAN is corrected and no identification is stored.
drop function public.staff_update_applicant_profile(uuid, text, uuid, text, jsonb, timestamptz);

create function public.staff_update_applicant_profile(
  p_actor_user_id uuid,
  p_actor_role text,
  p_applicant_id uuid,
  p_section text,
  p_values jsonb,
  p_expected_version timestamptz,
  p_bank_code text default null,
  p_bank_name text default null,
  p_bic text default null,
  p_bank_lookup_status text default null,
  p_bank_directory_version text default null
)
returns table (
  outcome text,
  block_reason text,
  event_id uuid,
  changed_fields text[],
  version timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_actor_name text;
  v_keys text[];
  v_reason text;
  v_version timestamptz;
  v_old jsonb;
  v_new jsonb;
  v_changed text[];
  v_event_id uuid;
  v_today date := public.internal_berlin_today();
  v_year integer := extract(year from public.internal_berlin_today())::integer;
  v_window_start date := public.internal_prior_agency_window_start(public.internal_berlin_today());
  v_is_eu boolean;
  v_t text;
  v_country text;

  -- employment scratch
  v_status text;
  v_has_secondary boolean;
  v_secondary_type text;
  v_had_agency boolean;
  v_had_short boolean;
  v_short_days integer;
  v_short_year integer;
  v_prior_from date;
  v_prior_to date;
  v_desired date;
begin
  v_actor_name := public.internal_staff_authorize(p_actor_user_id, p_actor_role, p_applicant_id);

  if p_section is null or p_values is null or pg_catalog.jsonb_typeof(p_values) <> 'object'
    or p_expected_version is null then
    raise exception 'invalid request' using errcode = 'P0004';
  end if;

  -- BANK-02: a server-derived bank identification can only accompany the bank section.
  if p_bank_lookup_status is not null and p_section <> 'bank' then
    raise exception 'invalid request' using errcode = 'P0004', hint = 'identification_not_applicable';
  end if;

  v_keys := public.internal_staff_section_keys(p_section);

  if v_keys is null then
    raise exception 'invalid section' using errcode = 'P0004', hint = 'unknown_section';
  end if;

  -- Explicit allow-list: unknown or system keys are rejected, never ignored,
  -- and every key of the section must be present (whole-section saves).
  if exists (
    select 1 from pg_catalog.jsonb_object_keys(p_values) as k where k <> all (v_keys)
  ) then
    raise exception 'unknown key' using errcode = 'P0004', hint = 'unknown_key';
  end if;
  if exists (select 1 from unnest(v_keys) as k where not (p_values ? k)) then
    raise exception 'missing key' using errcode = 'P0004', hint = 'missing_key';
  end if;

  -- Locks: profile -> (Office) zvoove_links -> workflow. See the header.
  select p.updated_at, p.is_eu_citizen into v_version, v_is_eu
  from public.applicant_profiles p
  where p.applicant_id = p_applicant_id
  for update;

  if not found then
    raise exception 'applicant not found for %', p_applicant_id using errcode = 'P0002';
  end if;

  if p_actor_role = 'office' then
    perform 1 from public.zvoove_links l where l.applicant_id = p_applicant_id for update;
  end if;

  perform 1 from public.applicant_office_workflow w where w.applicant_id = p_applicant_id for share;

  v_reason := public.internal_staff_edit_block_reason(p_applicant_id, p_actor_role);
  if v_reason = 'not_exported' then
    -- Lohn, pre-export: not part of the Lohn population.
    raise exception 'applicant not found for %', p_applicant_id using errcode = 'P0002';
  end if;
  if v_reason is not null then
    outcome := 'blocked';
    block_reason := v_reason;
    version := v_version;
    return next;
    return;
  end if;

  if v_version is distinct from p_expected_version then
    outcome := 'conflict';
    version := v_version;
    return next;
    return;
  end if;

  select to_jsonb(p) into v_old
  from public.applicant_profiles p
  where p.applicant_id = p_applicant_id;

  -- ---------------------------------------------------------------
  -- Phase 1: normalized resulting values (pure, no validation yet)
  -- ---------------------------------------------------------------
  if p_section = 'personal' then
    v_new := jsonb_build_object(
      'salutation', public.internal_staff_json_text(p_values, 'salutation'),
      'first_name', public.internal_staff_json_text(p_values, 'first_name'),
      'last_name', public.internal_staff_json_text(p_values, 'last_name'),
      'date_of_birth', public.internal_staff_json_date(p_values, 'date_of_birth'),
      'place_of_birth', public.internal_staff_json_text(p_values, 'place_of_birth'),
      'country_of_birth', public.internal_staff_json_text(p_values, 'country_of_birth'),
      'gender', public.internal_staff_json_text(p_values, 'gender'),
      'marital_status', public.internal_staff_json_text(p_values, 'marital_status')
    );
  elsif p_section = 'address' then
    v_new := jsonb_build_object(
      'street', public.internal_staff_json_text(p_values, 'street'),
      'house_number', public.internal_staff_json_text(p_values, 'house_number'),
      'address_addition', public.internal_staff_json_text(p_values, 'address_addition'),
      'postal_code', public.internal_staff_json_text(p_values, 'postal_code'),
      'city', public.internal_staff_json_text(p_values, 'city'),
      'country', public.internal_staff_json_text(p_values, 'country'),
      'contact_phone', public.internal_staff_json_text(p_values, 'contact_phone')
    );
  elsif p_section = 'employment' then
    v_status := public.internal_staff_json_text(p_values, 'current_status');
    v_has_secondary := public.internal_staff_json_bool(p_values, 'has_secondary_employment');
    v_secondary_type := public.internal_staff_json_text(p_values, 'secondary_employment_type');
    v_had_agency := public.internal_staff_json_bool(p_values, 'had_temp_agency_employment_18m');
    v_had_short := public.internal_staff_json_bool(p_values, 'had_short_term_employment_this_year');
    v_short_days := public.internal_staff_json_int(p_values, 'short_term_employment_days');
    v_prior_from := public.internal_staff_json_date(p_values, 'prior_agency_from');
    v_prior_to := public.internal_staff_json_date(p_values, 'prior_agency_to');
    v_desired := public.internal_staff_json_date(p_values, 'desired_start_date');

    v_new := jsonb_build_object(
      'current_status', v_status,
      'other_current_status', case when v_status = 'other'
        then public.internal_staff_json_text(p_values, 'other_current_status') end,
      'desired_start_date', v_desired,
      'has_secondary_employment', v_has_secondary,
      'secondary_employment_type', case when v_has_secondary is true then v_secondary_type end,
      'secondary_employment_other', case when v_has_secondary is true and v_secondary_type = 'other'
        then public.internal_staff_json_text(p_values, 'secondary_employment_other') end,
      'secondary_employer_name', case when v_has_secondary is true and v_secondary_type is not null
        then public.internal_staff_json_text(p_values, 'secondary_employer_name') end,
      'apprenticeship_company_name', case when v_status = 'apprentice'
        then public.internal_staff_json_text(p_values, 'apprenticeship_company_name') end,
      'current_employer_name', case when v_status in ('employed', 'working_student')
        then public.internal_staff_json_text(p_values, 'current_employer_name') end,
      'current_employment_type', case when v_status = 'employed'
        then public.internal_staff_json_text(p_values, 'current_employment_type') end,
      'had_temp_agency_employment_18m', v_had_agency,
      'prior_agency_employer_name', case when v_had_agency is true
        then public.internal_staff_json_text(p_values, 'prior_agency_employer_name') end,
      'prior_agency_from', case when v_had_agency is true then v_prior_from end,
      'prior_agency_to', case when v_had_agency is true then v_prior_to end,
      'prior_agency_client_name', case when v_had_agency is true
        then public.internal_staff_json_text(p_values, 'prior_agency_client_name') end,
      'had_short_term_employment_this_year', v_had_short,
      'short_term_employment_days', case when v_had_short is true then v_short_days end
    );
  elsif p_section = 'bank' then
    v_t := upper(regexp_replace(coalesce(public.internal_staff_json_text(p_values, 'iban'), ''), '\s+', '', 'g'));
    v_new := jsonb_build_object(
      'account_holder', public.internal_staff_json_text(p_values, 'account_holder'),
      'iban', nullif(v_t, '')
    );
  elsif p_section = 'tax' then
    v_t := regexp_replace(coalesce(public.internal_staff_json_text(p_values, 'tax_id'), ''), '\s+', '', 'g');
    v_new := jsonb_build_object('tax_id', nullif(v_t, ''));
  elsif p_section = 'insurance' then
    v_t := upper(regexp_replace(coalesce(public.internal_staff_json_text(p_values, 'social_security_number'), ''), '\s+', '', 'g'));
    v_new := jsonb_build_object(
      'social_security_number', nullif(v_t, ''),
      'insurance_type', public.internal_staff_json_text(p_values, 'insurance_type'),
      'insurance_status', public.internal_staff_json_text(p_values, 'insurance_status'),
      'provider_name', public.internal_staff_json_text(p_values, 'provider_name')
    );
  else
    v_new := jsonb_build_object(
      'residence_permit_valid_until', public.internal_staff_json_date(p_values, 'residence_permit_valid_until'),
      'work_permit_valid_until', public.internal_staff_json_date(p_values, 'work_permit_valid_until')
    );
  end if;

  select coalesce(array_agg(t.k order by t.ord), '{}')
  into v_changed
  from unnest(v_keys) with ordinality as t(k, ord)
  where (v_old -> t.k) is distinct from (v_new -> t.k);

  -- ---------------------------------------------------------------
  -- Phase 2: validation. A value the staff member did not change is
  -- never re-judged (historical / temporal drift); a changed value must
  -- satisfy the same rules the applicant flow enforces.
  -- ---------------------------------------------------------------
  if p_section = 'personal' then
    if 'salutation' = any (v_changed)
      and coalesce((v_new ->> 'salutation') <> all (array['Herr', 'Frau']), true) then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'salutation:invalid';
    end if;

    foreach v_t in array array['first_name', 'last_name'] loop
      if v_t = any (v_changed) and (
        (v_new ->> v_t) is null
        or char_length(v_new ->> v_t) > 100
        or (v_new ->> v_t) ~ '[]0-9[:cntrl:]!"#$%&()*+,./:;<=>?@^_`{|}~[\\]'
      ) then
        raise exception 'invalid value' using errcode = 'P0004', hint = v_t || ':invalid';
      end if;
    end loop;

    if 'date_of_birth' = any (v_changed) and (
      (v_new ->> 'date_of_birth') is null
      or (v_new ->> 'date_of_birth')::date > (v_today - interval '16 years')::date
      or (v_new ->> 'date_of_birth')::date < date '1900-01-01'
    ) then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'date_of_birth:invalid';
    end if;

    if 'place_of_birth' = any (v_changed) and (
      (v_new ->> 'place_of_birth') is null or char_length(v_new ->> 'place_of_birth') > 100
    ) then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'place_of_birth:invalid';
    end if;

    if 'country_of_birth' = any (v_changed) and (
      (v_new ->> 'country_of_birth') is null
      or public.derive_is_eu_citizen_from_nationality(v_new ->> 'country_of_birth') is null
    ) then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'country_of_birth:invalid';
    end if;

    if 'gender' = any (v_changed) and coalesce(
      (v_new ->> 'gender') <> all (array['Männlich', 'Weiblich', 'Divers', 'Keine Angabe']), true) then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'gender:invalid';
    end if;

    if 'marital_status' = any (v_changed) and coalesce(
      (v_new ->> 'marital_status') <> all (array['Ledig', 'Verheiratet']), true) then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'marital_status:invalid';
    end if;

    update public.applicant_profiles
    set
      salutation = v_new ->> 'salutation',
      first_name = v_new ->> 'first_name',
      last_name = v_new ->> 'last_name',
      date_of_birth = (v_new ->> 'date_of_birth')::date,
      place_of_birth = v_new ->> 'place_of_birth',
      country_of_birth = v_new ->> 'country_of_birth',
      gender = v_new ->> 'gender',
      marital_status = v_new ->> 'marital_status'
    where applicant_id = p_applicant_id
      and cardinality(v_changed) > 0;

  elsif p_section = 'address' then
    v_country := v_new ->> 'country';

    foreach v_t in array array['street', 'city'] loop
      if v_t = any (v_changed) and ((v_new ->> v_t) is null or char_length(v_new ->> v_t) > 100) then
        raise exception 'invalid value' using errcode = 'P0004', hint = v_t || ':invalid';
      end if;
    end loop;
    if 'house_number' = any (v_changed) and (
      (v_new ->> 'house_number') is null or char_length(v_new ->> 'house_number') > 20) then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'house_number:invalid';
    end if;
    if 'address_addition' = any (v_changed) and char_length(coalesce(v_new ->> 'address_addition', '')) > 100 then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'address_addition:invalid';
    end if;
    if 'country' = any (v_changed) and (
      v_country is null or public.derive_is_eu_citizen_from_nationality(v_country) is null) then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'country:invalid';
    end if;
    if (v_changed && array['postal_code', 'country']) and (
      (v_new ->> 'postal_code') is null
      or char_length(v_new ->> 'postal_code') > 12
      or (v_country = 'Deutschland' and (v_new ->> 'postal_code') !~ '^[0-9]{5}$')
    ) then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'postal_code:invalid';
    end if;
    if 'contact_phone' = any (v_changed) and (
      (v_new ->> 'contact_phone') is null
      or char_length(v_new ->> 'contact_phone') > 30
      or (v_new ->> 'contact_phone') !~ '^[0-9+()[:space:]-]+$'
    ) then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'contact_phone:invalid';
    end if;

    update public.applicant_profiles
    set
      street = v_new ->> 'street',
      house_number = v_new ->> 'house_number',
      address_addition = v_new ->> 'address_addition',
      postal_code = v_new ->> 'postal_code',
      city = v_new ->> 'city',
      country = v_country,
      contact_phone = v_new ->> 'contact_phone'
    where applicant_id = p_applicant_id
      and cardinality(v_changed) > 0;

  elsif p_section = 'employment' then
    if v_status is null or v_status <> all (array[
      'school_student', 'university_student', 'apprentice', 'employed',
      'working_student', 'job_seeking', 'other']) then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'current_status:invalid';
    end if;

    if v_status = 'other' and (v_changed && array['current_status', 'other_current_status']) and (
      (v_new ->> 'other_current_status') is null or char_length(v_new ->> 'other_current_status') > 100) then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'other_current_status:invalid';
    end if;
    if v_status = 'apprentice' and (v_changed && array['current_status', 'apprenticeship_company_name']) and (
      (v_new ->> 'apprenticeship_company_name') is null
      or char_length(v_new ->> 'apprenticeship_company_name') > 100) then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'apprenticeship_company_name:invalid';
    end if;
    if v_status in ('employed', 'working_student') and (v_changed && array['current_status', 'current_employer_name'])
      and ((v_new ->> 'current_employer_name') is null or char_length(v_new ->> 'current_employer_name') > 100) then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'current_employer_name:invalid';
    end if;
    if v_status = 'employed' and (v_changed && array['current_status', 'current_employment_type'])
      and coalesce((v_new ->> 'current_employment_type') <> all (array['full_time', 'part_time']), true) then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'current_employment_type:invalid';
    end if;

    if 'desired_start_date' = any (v_changed) and v_desired is not null and v_desired < v_today then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'desired_start_date:past';
    end if;

    -- Nebenbeschäftigung. An unanswered historical NULL stays NULL.
    if v_has_secondary is null and 'has_secondary_employment' = any (v_changed) then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'has_secondary_employment:invalid';
    end if;
    if v_has_secondary is true and (v_changed && array[
      'has_secondary_employment', 'secondary_employment_type', 'secondary_employment_other',
      'secondary_employer_name']) then
      if v_secondary_type is null
        or v_secondary_type <> all (array['mini_job', 'short_term', 'part_time', 'full_time', 'other'])
        or (v_secondary_type = 'full_time' and 'secondary_employment_type' = any (v_changed)) then
        raise exception 'invalid value' using errcode = 'P0004', hint = 'secondary_employment_type:invalid';
      end if;
      if v_secondary_type = 'other' and (
        (v_new ->> 'secondary_employment_other') is null
        or char_length(v_new ->> 'secondary_employment_other') > 100) then
        raise exception 'invalid value' using errcode = 'P0004', hint = 'secondary_employment_other:invalid';
      end if;
      if (v_new ->> 'secondary_employer_name') is null
        or char_length(v_new ->> 'secondary_employer_name') > 100 then
        raise exception 'invalid value' using errcode = 'P0004', hint = 'secondary_employer_name:invalid';
      end if;
    end if;

    -- Vorbeschäftigung (18 Monate).
    if v_had_agency is null and 'had_temp_agency_employment_18m' = any (v_changed) then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'had_temp_agency_employment_18m:invalid';
    end if;
    if v_had_agency is true and (v_changed && array[
      'had_temp_agency_employment_18m', 'prior_agency_employer_name', 'prior_agency_client_name',
      'prior_agency_from', 'prior_agency_to']) then
      if (v_new ->> 'prior_agency_employer_name') is null
        or char_length(v_new ->> 'prior_agency_employer_name') > 100 then
        raise exception 'invalid value' using errcode = 'P0004', hint = 'prior_agency_employer_name:invalid';
      end if;
      if (v_new ->> 'prior_agency_client_name') is null
        or char_length(v_new ->> 'prior_agency_client_name') > 100 then
        raise exception 'invalid value' using errcode = 'P0004', hint = 'prior_agency_client_name:invalid';
      end if;
      if v_prior_from is null or v_prior_to is null or v_prior_from > v_prior_to then
        raise exception 'invalid value' using errcode = 'P0004', hint = 'prior_agency_period:invalid';
      end if;
      -- The window concerns the END of the period: changing only the start
      -- date must not be blocked by an unchanged, historically valid end date.
      if (v_changed && array['prior_agency_to', 'had_temp_agency_employment_18m'])
        and (v_prior_to > v_today or v_prior_to < v_window_start) then
        raise exception 'invalid value' using errcode = 'P0004', hint = 'prior_agency_period:window';
      end if;
    end if;

    -- Kurzfristige Beschäftigung. The stored calendar year is kept; only an
    -- unanswered (NULL) question receives the current Berlin year when it is
    -- answered now. The year is never a staff-editable value.
    if v_had_short is null and 'had_short_term_employment_this_year' = any (v_changed) then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'had_short_term_employment_this_year:invalid';
    end if;
    if v_had_short is true and (v_changed && array['had_short_term_employment_this_year', 'short_term_employment_days'])
      and (v_short_days is null or v_short_days not between 1 and 366) then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'short_term_employment_days:invalid';
    end if;
    v_short_year := case
      when v_had_short is null then (v_old ->> 'short_term_employment_year')::integer
      else coalesce((v_old ->> 'short_term_employment_year')::integer, v_year)
    end;

    update public.applicant_profiles
    set
      current_status = v_status::public.current_status_enum,
      other_current_status = v_new ->> 'other_current_status',
      desired_start_date = v_desired,
      has_secondary_employment = v_has_secondary,
      secondary_employment_type = (v_new ->> 'secondary_employment_type')::public.secondary_employment_type_enum,
      secondary_employment_other = v_new ->> 'secondary_employment_other',
      secondary_employer_name = v_new ->> 'secondary_employer_name',
      apprenticeship_company_name = v_new ->> 'apprenticeship_company_name',
      current_employer_name = v_new ->> 'current_employer_name',
      current_employment_type = (v_new ->> 'current_employment_type')::public.current_employment_type_enum,
      had_temp_agency_employment_18m = v_had_agency,
      prior_agency_employer_name = v_new ->> 'prior_agency_employer_name',
      prior_agency_from = (v_new ->> 'prior_agency_from')::date,
      prior_agency_to = (v_new ->> 'prior_agency_to')::date,
      prior_agency_client_name = v_new ->> 'prior_agency_client_name',
      had_short_term_employment_this_year = v_had_short,
      short_term_employment_days = (v_new ->> 'short_term_employment_days')::integer,
      short_term_employment_year = v_short_year
    where applicant_id = p_applicant_id
      and cardinality(v_changed) > 0;

  elsif p_section = 'bank' then
    -- BANK-01: saving the bank section always re-judges both values, changed
    -- or not, so a legacy blank holder or invalid IBAN cannot be carried
    -- forward silently. Other sections never reach this branch and are not
    -- affected by legacy-invalid bank data. v_new is already normalized
    -- (holder btrimmed, IBAN without spaces and uppercased). btrim strips
    -- spaces only, so a holder made of tabs or newlines survives it as a
    -- non-NULL value: the same '\S' test as update_bank_details and
    -- submit_applicant_onboarding rejects it here too.
    if (v_new ->> 'account_holder') is null
      or (v_new ->> 'account_holder') !~ '\S'
      or char_length(v_new ->> 'account_holder') > 100 then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'account_holder:invalid';
    end if;
    if (v_new ->> 'iban') is null or not public.internal_is_valid_iban(v_new ->> 'iban') then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'iban:invalid';
    end if;

    update public.applicant_profiles
    set
      account_holder = v_new ->> 'account_holder',
      iban = v_new ->> 'iban'
    where applicant_id = p_applicant_id
      and cardinality(v_changed) > 0;

    -- BANK-02: the bank identification the application derived from the NEW IBAN
    -- is stored in this same transaction, after the IBAN itself (the binding
    -- trigger has just cleared the identification of the old IBAN). It is only
    -- written for an IBAN change that really happens here, so an unauthorized
    -- call, a blocked or conflicting correction, or an invalid value never gets
    -- this far. An identification that cannot be stored (it violates the table's
    -- checks) must never block the correction: that sub-block is rolled back on
    -- its own and the IBAN is saved without identification. The binding trigger
    -- additionally drops one that does not describe the stored IBAN.
    if p_bank_lookup_status is not null and 'iban' = any (v_changed) then
      begin
        update public.applicant_profiles
        set
          bank_code = p_bank_code,
          bank_name = p_bank_name,
          bic = p_bic,
          bank_lookup_status = p_bank_lookup_status,
          bank_lookup_source = 'bundesbank_blz',
          bank_directory_version = p_bank_directory_version,
          bank_identified_at = now()
        where applicant_id = p_applicant_id;
      exception when check_violation then
        null;
      end;
    end if;

  elsif p_section = 'tax' then
    if 'tax_id' = any (v_changed) and (v_new ->> 'tax_id') is not null
      and not public.internal_is_valid_tax_id(v_new ->> 'tax_id') then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'tax_id:invalid';
    end if;

    update public.applicant_profiles
    set tax_id = v_new ->> 'tax_id'
    where applicant_id = p_applicant_id
      and cardinality(v_changed) > 0;

  elsif p_section = 'insurance' then
    if 'social_security_number' = any (v_changed) and (v_new ->> 'social_security_number') is not null
      and not public.internal_is_valid_social_security_number(v_new ->> 'social_security_number') then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'social_security_number:invalid';
    end if;
    if 'insurance_type' = any (v_changed) and coalesce(
      (v_new ->> 'insurance_type') <> all (array['gesetzlich', 'privat']), true) then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'insurance_type:invalid';
    end if;
    if 'insurance_status' = any (v_changed) and coalesce(
      (v_new ->> 'insurance_status') <> all (array['self', 'family']), true) then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'insurance_status:invalid';
    end if;
    if 'provider_name' = any (v_changed) and (
      (v_new ->> 'provider_name') is null or char_length(v_new ->> 'provider_name') > 150) then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'provider_name:invalid';
    end if;

    update public.applicant_profiles
    set
      social_security_number = v_new ->> 'social_security_number',
      insurance_type = (v_new ->> 'insurance_type')::public.insurance_type_enum,
      insurance_status = (v_new ->> 'insurance_status')::public.insurance_status_enum,
      provider_name = v_new ->> 'provider_name'
    where applicant_id = p_applicant_id
      and cardinality(v_changed) > 0;

  else
    -- residence: applicable only to an applicant stored as non-EU.
    if v_is_eu is distinct from false then
      raise exception 'section not applicable' using errcode = 'P0004', hint = 'section_not_applicable';
    end if;

    update public.applicant_profiles
    set
      residence_permit_valid_until = (v_new ->> 'residence_permit_valid_until')::date,
      work_permit_valid_until = (v_new ->> 'work_permit_valid_until')::date
    where applicant_id = p_applicant_id
      and cardinality(v_changed) > 0;
  end if;

  if cardinality(v_changed) = 0 then
    outcome := 'no_change';
    version := v_version;
    changed_fields := '{}';
    return next;
    return;
  end if;

  insert into public.applicant_change_events (applicant_id, actor_user_id, actor_role, actor_name)
  values (p_applicant_id, p_actor_user_id, p_actor_role, v_actor_name)
  returning id into v_event_id;

  insert into public.applicant_change_event_fields (
    event_id, ordinal, field_key, previous_value, new_value, redaction
  )
  select
    v_event_id,
    (row_number() over (order by t.ord))::smallint,
    t.k,
    case
      when t.k = 'social_security_number' then null
      when t.k in ('iban', 'tax_id') then to_jsonb(public.internal_mask_last4(v_old ->> t.k))
      else nullif(v_old -> t.k, 'null'::jsonb)
    end,
    case
      when t.k = 'social_security_number' then null
      when t.k in ('iban', 'tax_id') then to_jsonb(public.internal_mask_last4(v_new ->> t.k))
      else nullif(v_new -> t.k, 'null'::jsonb)
    end,
    case
      when t.k = 'social_security_number' then 'changed_only'
      when t.k in ('iban', 'tax_id') then 'masked_last4'
      else 'none'
    end
  from unnest(v_keys) with ordinality as t(k, ord)
  where t.k = any (v_changed);

  select p.updated_at into v_version
  from public.applicant_profiles p
  where p.applicant_id = p_applicant_id;

  outcome := 'saved';
  event_id := v_event_id;
  changed_fields := v_changed;
  version := v_version;
  return next;
end;
$$;

revoke all on function public.staff_update_applicant_profile(uuid, text, uuid, text, jsonb, timestamptz, text, text, text, text, text) from public;
revoke all on function public.staff_update_applicant_profile(uuid, text, uuid, text, jsonb, timestamptz, text, text, text, text, text) from anon;
revoke all on function public.staff_update_applicant_profile(uuid, text, uuid, text, jsonb, timestamptz, text, text, text, text, text) from authenticated;
grant execute on function public.staff_update_applicant_profile(uuid, text, uuid, text, jsonb, timestamptz, text, text, text, text, text) to service_role;
