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
--      is already stored (used after an authorized staff correction, whose
--      own RPC is untouched). If it no longer matches the stored IBAN
--      nothing is persisted.
--   6) office_get_applicant_bank / lohn_get_applicant_bank are read-only and
--      reuse the exact access checks of the existing Office and Lohn RPCs.
--
-- Forward-only and additive. The replaced update_bank_details keeps every
-- existing behavior and error ordering of BANK-01 (20261023090000).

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
create function public.internal_applicant_profiles_bank_binding()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  v_iban text;
  v_bound boolean;
begin
  if new.bank_lookup_status is null then
    return new;
  end if;

  -- Judged on the normalized IBAN (spaces removed, uppercased), like the IBAN
  -- validation itself; the stored text is not rewritten.
  v_iban := upper(regexp_replace(coalesce(new.iban, ''), '\s+', '', 'g'));

  v_bound := case new.bank_lookup_status
    when 'identified' then
      left(v_iban, 2) = 'DE' and length(v_iban) = 22 and substr(v_iban, 5, 8) = new.bank_code
    when 'not_found' then
      left(v_iban, 2) = 'DE'
      and ((length(v_iban) = 22 and substr(v_iban, 5, 8) = new.bank_code)
           or (length(v_iban) <> 22 and new.bank_code is null))
    when 'not_applicable' then
      v_iban <> '' and left(v_iban, 2) <> 'DE'
    else false
  end;

  if not coalesce(v_bound, false) then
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
-- Returns the status that is stored afterwards. NULL means the identification
-- does not describe the stored IBAN (for example the IBAN was changed again in
-- between) and nothing was persisted.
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
  v_status text;
begin
  if p_bank_lookup_status is null
    or p_bank_lookup_status not in ('identified', 'not_found', 'not_applicable')
  then
    raise exception 'invalid bank lookup status' using errcode = 'P0004';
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

  if not found then
    raise exception 'applicant profile not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  select p.bank_lookup_status into v_status
  from public.applicant_profiles p
  where p.applicant_id = p_applicant_id;

  return v_status;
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
