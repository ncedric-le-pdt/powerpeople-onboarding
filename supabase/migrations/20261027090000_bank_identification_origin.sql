-- EIN-01C / M1: provenance of the stored bank identification, and a concurrency-safe
-- way to derive a MISSING identification for a draft saved before BANK-02.
--
-- Background. BANK-02 (20261025100000) stores the bank name / BIC next to the IBAN it
-- was derived from. EIN-01B's submission snapshot (20261026...) can record what is stored,
-- but a stored identification does not say HOW it came to be: determined when the applicant
-- saved the bank step, or derived later for a draft that predates BANK-02. The submission
-- evidence must not claim the former when it was the latter, so the origin is stored with the
-- identification.
--
--   1) applicant_profiles.bank_identification_origin
--        'applicant_step'          written together with the IBAN by update_bank_details
--        'derived_at_submission'   written by derive_missing_bank_identification, for an IBAN
--                                  that was saved without any identification
--        NULL                      not recorded (every existing row; staff corrections)
--      Only meaningful together with an identification (CHECK).
--   2) The existing binding trigger now clears the origin together with an identification
--      that no longer describes the stored IBAN, so an origin can never outlive its
--      identification.
--   3) update_bank_details (same signature, same behaviour and error ordering) additionally
--      records origin 'applicant_step' whenever it stores an identification.
--   4) derive_missing_bank_identification(applicant, ...): stores an identification ONLY when
--      the row has none yet and the identification describes the IBAN that is stored right
--      now. It locks the profile row first (the lock every writer takes), never overwrites an
--      existing identification (so it can neither replace what the applicant saw nor refresh
--      history with a newer directory edition), and never touches an applicant who is no
--      longer in progress. It returns the status that is stored afterwards, or NULL when
--      nothing is stored.
--
-- Forward-only: nothing in 20261025100000 / 20261026* is edited. set_bank_identification
-- and staff_update_applicant_profile are untouched (a staff correction happens after the
-- submission, so it never reaches a snapshot; its origin stays NULL = not recorded).
-- Existing rows keep NULL everywhere; nothing is backfilled.

set local lock_timeout = '5s';

-- ---------------------------------------------------------------------
-- 1) Column
-- ---------------------------------------------------------------------
alter table public.applicant_profiles
  add column bank_identification_origin text;

alter table public.applicant_profiles
  add constraint applicant_profiles_bank_identification_origin_check
    check (bank_identification_origin is null
           or bank_identification_origin in ('applicant_step', 'derived_at_submission')),
  add constraint applicant_profiles_bank_origin_needs_identification
    check (bank_identification_origin is null or bank_lookup_status is not null);

grant select (bank_identification_origin) on public.applicant_profiles to service_role;

-- ---------------------------------------------------------------------
-- 2) Binding trigger: the origin goes with the identification
-- ---------------------------------------------------------------------
create or replace function public.internal_applicant_profiles_bank_binding()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.bank_lookup_status is null then
    -- No identification: nothing can have an origin.
    new.bank_identification_origin := null;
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
    new.bank_identification_origin := null;
  end if;

  return new;
end;
$$;

drop trigger applicant_profiles_bank_identification_binding on public.applicant_profiles;

create trigger applicant_profiles_bank_identification_binding
  before insert or update of iban, bank_code, bank_name, bic, bank_lookup_status,
    bank_lookup_source, bank_directory_version, bank_identified_at, bank_identification_origin
  on public.applicant_profiles
  for each row
  execute function public.internal_applicant_profiles_bank_binding();

-- ---------------------------------------------------------------------
-- 3) update_bank_details - + origin 'applicant_step'
-- ---------------------------------------------------------------------
-- Identical to the BANK-02 definition (20261025100000) except for the one added
-- assignment marked below. create or replace keeps the signature and the ACL.
create or replace function public.update_bank_details(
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
    bank_identified_at = case when p_bank_lookup_status is null then null else now() end,
    -- EIN-01C: determined as part of saving the bank step.
    bank_identification_origin = case when p_bank_lookup_status is null then null else 'applicant_step' end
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

-- ---------------------------------------------------------------------
-- 4) derive_missing_bank_identification
-- ---------------------------------------------------------------------
-- Called by the server immediately before a submission, with an identification the
-- SERVER derived from the stored IBAN (the database cannot look a bank up itself, so
-- it trusts its only callers - server code using the service role - for the content and
-- enforces the consistency with the IBAN itself, exactly like set_bank_identification).
create function public.derive_missing_bank_identification(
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
  v_status text;
  v_applicant_status public.applicant_status_enum;
begin
  if p_bank_lookup_status is null
    or p_bank_lookup_status not in ('identified', 'not_found', 'not_applicable')
  then
    raise exception 'invalid bank lookup status' using errcode = 'P0004';
  end if;

  -- The profile row lock first: a concurrent bank-step save or staff correction waits, so
  -- the checks below and the write act on the same IBAN and the same identification state.
  select p.iban, p.bank_lookup_status into v_iban, v_status
  from public.applicant_profiles p
  where p.applicant_id = p_applicant_id
  for update;

  if not found then
    raise exception 'applicant profile not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  select a.status into v_applicant_status from public.applicants a where a.id = p_applicant_id;
  if v_applicant_status is distinct from 'in_progress' then
    return v_status;
  end if;

  -- Never replace an existing identification (what the applicant saw stays what it was;
  -- history is never refreshed with a newer directory edition).
  if v_status is not null then
    return v_status;
  end if;

  -- Stale or foreign result: it must describe the IBAN stored right now.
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
    bank_identified_at = now(),
    bank_identification_origin = 'derived_at_submission'
  where public.applicant_profiles.applicant_id = p_applicant_id;

  return (
    select p.bank_lookup_status from public.applicant_profiles p where p.applicant_id = p_applicant_id
  );
end;
$$;

revoke all on function public.derive_missing_bank_identification(uuid, text, text, text, text, text) from public;
revoke all on function public.derive_missing_bank_identification(uuid, text, text, text, text, text) from anon;
revoke all on function public.derive_missing_bank_identification(uuid, text, text, text, text, text) from authenticated;
grant execute on function public.derive_missing_bank_identification(uuid, text, text, text, text, text) to service_role;
