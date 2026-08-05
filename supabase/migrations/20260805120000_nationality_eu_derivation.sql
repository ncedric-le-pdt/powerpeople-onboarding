-- Nationality-driven EU classification, mandatory nationality, permit
-- stale-clearing, and EU-only identity-document requirement (Ticket
-- 5.11.6B).
--
-- Scope, in order:
--   1) derive_is_eu_citizen_from_nationality(text) returns boolean —
--      new pure SQL helper, the database-side twin of
--      lib/data/eu-countries.ts's deriveEuCitizenshipFromNationality.
--      Same three-way result: recognized EU nationality -> true,
--      recognized non-EU nationality -> false, null/empty/unrecognized
--      -> null (never raises itself — callers decide whether a null
--      result is an error, exactly mirroring the TypeScript twin's
--      "do not silently classify unknown nationality as non-EU"
--      contract). The VALUES list below is generated from the exact
--      same lib/data/countries.ts dataset the TypeScript side reads
--      (197 entries, 27 flagged EU) — regenerate this list by hand from
--      that file if it ever changes; there is no automated sync.
--      SQL has no independent country/nationality reference table, so
--      this is the only way for the database to distinguish "recognized
--      non-EU" from "genuinely unrecognized" (e.g. a legacy value like
--      "Kenyan") without duplicating the *entire* country catalog. Not
--      SECURITY DEFINER — it touches no table, so no privilege
--      elevation is needed. search_path pinned to '' regardless, per
--      this project's blanket convention. EXECUTE is revoked from
--      public/anon/authenticated and granted to service_role, mirroring
--      assert_applicant_in_progress's exact precedent for an
--      internal-only helper called from other SECURITY DEFINER
--      functions.
--
--   2) update_personal_data recreated (create or replace — its external
--      signature is unchanged, p_nationality already existed as a
--      parameter). nationality is now required and validated via the
--      helper above; a null/empty/unrecognized value raises P0004
--      before any write happens. is_eu_citizen is derived and stored
--      server-side in the same statement — the browser can no longer
--      supply it (it was never a parameter of this function to begin
--      with). When the newly-derived status is EU, has_residence_permit/
--      has_work_permit/permit_valid_until are cleared to null in the
--      same UPDATE; a non-EU applicant's existing permit answers are
--      left completely untouched. Every other part of this function —
--      assert_applicant_in_progress first, the existing personal-data
--      column writes, both "not found" checks, current_step advancement
--      to greatest(current_step, 2), last_activity_at, SECURITY
--      DEFINER, search_path pinned to '', schema qualification, and
--      service_role-only EXECUTE — is preserved byte-for-byte from the
--      live function.
--
--   3) One-time backfill of existing applicant_profiles rows, scoped to
--      exactly the rows where the derived value differs from what's
--      currently stored (is_eu_citizen is distinct from
--      derive_is_eu_citizen_from_nationality(nationality)) — so this
--      statement is naturally idempotent and touches nothing that's
--      already correct. For any row it does touch and the newly-derived
--      value is true, has_residence_permit/has_work_permit/
--      permit_valid_until are cleared in the same statement (same rule
--      as update_personal_data above). No declaration field, status,
--      current_step, or document row is touched by this backfill.
--      Verified before writing this migration (live query, counts only,
--      no identities reproduced here): 18 total profiles, 5 with a
--      non-null nationality — 2 x "Deutschland", 1 x "Kamerun", 1 x
--      "Äthiopien", 1 x "Kenyan" (the exact legacy-value example from
--      this ticket's own spec). Cross-referencing stored is_eu_citizen
--      against those five surfaced two genuine conflicts this backfill
--      corrects: one "Deutschland" row stored is_eu_citizen = null
--      (must become true) and the "Kamerun" row stored
--      is_eu_citizen = true (must become false, Cameroon is not an EU
--      member) — real pre-existing data drift, not a hypothetical case.
--
--   4) update_additional_info recreated. Signature changes (p_is_eu_
--      citizen is removed entirely — the browser can no longer supply
--      EU status here either), so this uses the established
--      revoke-all/drop/create/revoke-all/grant sequence for a signature
--      change, matching 20260804170000_employment_active_fields_and_
--      validation.sql's precedent. The RPC now reads the already-
--      derived, already-stored is_eu_citizen itself (set exclusively by
--      update_personal_data) rather than trusting any caller-supplied
--      value. A null stored is_eu_citizen raises P0004 immediately — an
--      applicant cannot save Additional Information before nationality
--      has been validly saved. When stored is_eu_citizen is false, both
--      permit booleans become required (P0004 if either is null) and
--      the supplied values are stored; permit_valid_until stays
--      optional either way. When stored is_eu_citizen is true, whatever
--      permit values were supplied are ignored and all three permit
--      columns are force-written to null (defense in depth alongside
--      the client no longer rendering or sending them at all).
--      p_insurance_type/p_insurance_status stay plain `text` parameters
--      cast internally to their enum types inside the function body —
--      not the enum types directly — matching this project's
--      established convention for every other step-update RPC
--      (confirmed by inspecting update_employment, update_bank_details,
--      and this same function's own live 5.11.6A version before
--      writing this migration); this is a deliberate, inspection-
--      justified deviation from this ticket's own suggested signature
--      snippet, which proposed native enum-typed parameters. Preserves
--      assert_applicant_in_progress first, existence checks,
--      current_step advancement to greatest(current_step, 6),
--      last_activity_at, SECURITY DEFINER, search_path pinned to '',
--      schema qualification, and service_role-only EXECUTE. Insurance
--      behavior itself (Ticket 5.11.6A) is completely unchanged.
--
--   5) seed_applicant_document_requirements recreated (create or
--      replace — signature unchanged). identity_document's applicability
--      condition changes from unconditional (`true`) to `$2 = true`
--      (v_is_eu_citizen = true, the same positional parameter the
--      residence_permit/work_permit rows already reference) — so a
--      non-EU or not-yet-determined (null) applicant no longer receives
--      this requirement, while an EU applicant does. residence_permit
--      and work_permit's existing conditions
--      ($2 = false and $3/$4 = true) are untouched. Every other catalog
--      row, the idempotent ON CONFLICT upsert (which never deletes a
--      requirement row and only ever writes is_required/reason/
--      max_files — id/created_at/due_at/satisfied_at are never in that
--      SET list), the applicant existence/status checks, readable-
--      status compatibility (in_progress/submitted/completed/archived),
--      SECURITY DEFINER, search_path pinned to '', and service_role-
--      only EXECUTE are preserved byte-for-byte. No Storage object and
--      no historical requirement/document row is touched by this change
--      — an applicant who changes nationality away from EU keeps their
--      existing identity_document requirement/document rows in the
--      database, simply excluded from the "currently applicable" set
--      the loader returns, exactly like every other conditional
--      requirement in this project (school/university certificates,
--      apprenticeship documents, permits) already behaves.
--
--   6) submit_applicant_onboarding recreated (create or replace —
--      signature unchanged). v_nationality is added to the declared/
--      selected columns and to the main completeness condition
--      alongside every other required field (so a null nationality
--      produces the same generic "applicant profile is incomplete"
--      P0004 as any other missing required field). v_is_eu_citizen is
--      also added to that same main condition (a null stored EU status
--      is incomplete on its own, independent of nationality). A new
--      conditional check compares
--      derive_is_eu_citizen_from_nationality(v_nationality) against the
--      stored v_is_eu_citizen with IS DISTINCT FROM — this single
--      comparison catches both an unrecognized nationality (the helper
--      returns null, which is distinct from any non-null stored value)
--      and any other drift between the two, defense-in-depth for data
--      that predates update_personal_data's now-guaranteed sync between
--      these two columns. The existing non-EU permit-required
--      conditional (v_is_eu_citizen = false and (has_residence_permit
--      is null or has_work_permit is null) -> P0004) is untouched — it
--      already only runs once the checks above guarantee v_is_eu_citizen
--      is trustworthy. No check for EU applicants' permit values being
--      null is added — update_personal_data (live going forward) and
--      the backfill above (existing data) already guarantee that
--      invariant structurally, so nothing here needs to re-verify it.
--      Every other check and behavior — declaration validation,
--      document-authenticity non-blocking logic, idempotency on
--      'submitted', the 'in_progress' status guard, current_step
--      advancement to greatest(current_step, 8), completed_at (never
--      touched), the insurance completeness checks from Ticket 5.11.6A,
--      Tax ID's continued exclusion (Ticket 5.11.5), Employment checks,
--      SECURITY DEFINER, search_path pinned to '', and service_role-
--      only EXECUTE — is preserved byte-for-byte from the live function.
--
-- One migration file is sufficient for all of the above: nothing here
-- requires DROP TYPE / cross-migration ordering — every function that
-- calls derive_is_eu_citizen_from_nationality is created strictly after
-- it within this same file, and no enum type is added, dropped, or
-- altered by this ticket at all (insurance_type_enum/
-- insurance_status_enum from Ticket 5.11.6A are untouched).

-- ---------------------------------------------------------------------
-- 1) derive_is_eu_citizen_from_nationality
-- ---------------------------------------------------------------------
create function public.derive_is_eu_citizen_from_nationality(p_nationality text)
returns boolean
language sql
stable
set search_path = ''
as $$
  select is_eu
  from (
    values
      ('Afghanistan', false),
      ('Ägypten', false),
      ('Åland', false),
      ('Albanien', false),
      ('Algerien', false),
      ('Andorra', false),
      ('Angola', false),
      ('Antigua und Barbuda', false),
      ('Äquatorialguinea', false),
      ('Argentinien', false),
      ('Armenien', false),
      ('Aserbaidschan', false),
      ('Äthiopien', false),
      ('Australien', false),
      ('Bahamas', false),
      ('Bahrain', false),
      ('Bangladesch', false),
      ('Barbados', false),
      ('Belgien', true),
      ('Belize', false),
      ('Benin', false),
      ('Bhutan', false),
      ('Bolivien', false),
      ('Bosnien und Herzegowina', false),
      ('Botsuana', false),
      ('Brasilien', false),
      ('Brunei', false),
      ('Bulgarien', true),
      ('Burkina Faso', false),
      ('Burundi', false),
      ('Chile', false),
      ('China', false),
      ('Cookinseln', false),
      ('Costa Rica', false),
      ('Côte d’Ivoire', false),
      ('Dänemark', true),
      ('Deutschland', true),
      ('Dominica', false),
      ('Dominikanische Republik', false),
      ('Dschibuti', false),
      ('Ecuador', false),
      ('El Salvador', false),
      ('Eritrea', false),
      ('Estland', true),
      ('Eswatini', false),
      ('Fidschi', false),
      ('Finnland', true),
      ('Frankreich', true),
      ('Gabun', false),
      ('Gambia', false),
      ('Georgien', false),
      ('Ghana', false),
      ('Grenada', false),
      ('Griechenland', true),
      ('Guatemala', false),
      ('Guinea', false),
      ('Guinea-Bissau', false),
      ('Guyana', false),
      ('Haiti', false),
      ('Honduras', false),
      ('Indien', false),
      ('Indonesien', false),
      ('Irak', false),
      ('Iran', false),
      ('Irland', true),
      ('Island', false),
      ('Israel', false),
      ('Italien', true),
      ('Jamaika', false),
      ('Japan', false),
      ('Jemen', false),
      ('Jordanien', false),
      ('Kambodscha', false),
      ('Kamerun', false),
      ('Kanada', false),
      ('Kasachstan', false),
      ('Katar', false),
      ('Kenia', false),
      ('Kirgisistan', false),
      ('Kiribati', false),
      ('Kolumbien', false),
      ('Komoren', false),
      ('Kongo (Demokratische Republik)', false),
      ('Kongo (Republik)', false),
      ('Kosovo', false),
      ('Kroatien', true),
      ('Kuba', false),
      ('Kuwait', false),
      ('Laos', false),
      ('Lesotho', false),
      ('Lettland', true),
      ('Libanon', false),
      ('Liberia', false),
      ('Libyen', false),
      ('Liechtenstein', false),
      ('Litauen', true),
      ('Luxemburg', true),
      ('Madagaskar', false),
      ('Malawi', false),
      ('Malaysia', false),
      ('Malediven', false),
      ('Mali', false),
      ('Malta', true),
      ('Marokko', false),
      ('Marshallinseln', false),
      ('Mauretanien', false),
      ('Mauritius', false),
      ('Mexiko', false),
      ('Mikronesien', false),
      ('Moldau', false),
      ('Monaco', false),
      ('Mongolei', false),
      ('Montenegro', false),
      ('Mosambik', false),
      ('Myanmar', false),
      ('Namibia', false),
      ('Nauru', false),
      ('Nepal', false),
      ('Neuseeland', false),
      ('Nicaragua', false),
      ('Niederlande', true),
      ('Niger', false),
      ('Nigeria', false),
      ('Nordkorea', false),
      ('Nordmazedonien', false),
      ('Norwegen', false),
      ('Oman', false),
      ('Österreich', true),
      ('Osttimor', false),
      ('Pakistan', false),
      ('Palästina', false),
      ('Palau', false),
      ('Panama', false),
      ('Papua-Neuguinea', false),
      ('Paraguay', false),
      ('Peru', false),
      ('Philippinen', false),
      ('Polen', true),
      ('Portugal', true),
      ('Ruanda', false),
      ('Rumänien', true),
      ('Russland', false),
      ('Salomonen', false),
      ('Sambia', false),
      ('Samoa', false),
      ('San Marino', false),
      ('São Tomé und Príncipe', false),
      ('Saudi-Arabien', false),
      ('Schweden', true),
      ('Schweiz', false),
      ('Senegal', false),
      ('Serbien', false),
      ('Seychellen', false),
      ('Sierra Leone', false),
      ('Simbabwe', false),
      ('Singapur', false),
      ('Slowakei', true),
      ('Slowenien', true),
      ('Somalia', false),
      ('Spanien', true),
      ('Sri Lanka', false),
      ('St. Kitts und Nevis', false),
      ('St. Lucia', false),
      ('St. Vincent und die Grenadinen', false),
      ('Südafrika', false),
      ('Sudan', false),
      ('Südsudan', false),
      ('Südkorea', false),
      ('Suriname', false),
      ('Syrien', false),
      ('Tadschikistan', false),
      ('Taiwan', false),
      ('Tansania', false),
      ('Thailand', false),
      ('Togo', false),
      ('Tonga', false),
      ('Trinidad und Tobago', false),
      ('Tschad', false),
      ('Tschechien', true),
      ('Tunesien', false),
      ('Türkei', false),
      ('Turkmenistan', false),
      ('Tuvalu', false),
      ('Uganda', false),
      ('Ukraine', false),
      ('Ungarn', true),
      ('Uruguay', false),
      ('Usbekistan', false),
      ('Vanuatu', false),
      ('Vatikanstadt', false),
      ('Venezuela', false),
      ('Vereinigte Arabische Emirate', false),
      ('Vereinigte Staaten', false),
      ('Vereinigtes Königreich', false),
      ('Vietnam', false),
      ('Zentralafrikanische Republik', false),
      ('Zypern', true)
    ) as mapping(name, is_eu)
  where name = p_nationality;
$$;

revoke all on function public.derive_is_eu_citizen_from_nationality(text) from public;
revoke all on function public.derive_is_eu_citizen_from_nationality(text) from anon;
revoke all on function public.derive_is_eu_citizen_from_nationality(text) from authenticated;
grant execute on function public.derive_is_eu_citizen_from_nationality(text) to service_role;

-- ---------------------------------------------------------------------
-- 2) update_personal_data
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
    has_residence_permit = case when v_is_eu_citizen then null else has_residence_permit end,
    has_work_permit = case when v_is_eu_citizen then null else has_work_permit end,
    permit_valid_until = case when v_is_eu_citizen then null else permit_valid_until end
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
-- 3) Existing-data backfill (scoped to rows that actually need it)
-- ---------------------------------------------------------------------
do $$
declare
  v_recognized_eu int;
  v_recognized_non_eu int;
  v_null_nationality int;
  v_unrecognized_nationality int;
  v_conflicting int;
  v_updated int;
begin
  select count(*) into v_recognized_eu
  from public.applicant_profiles
  where nationality is not null
    and public.derive_is_eu_citizen_from_nationality(nationality) = true;

  select count(*) into v_recognized_non_eu
  from public.applicant_profiles
  where nationality is not null
    and public.derive_is_eu_citizen_from_nationality(nationality) = false;

  select count(*) into v_null_nationality
  from public.applicant_profiles
  where nationality is null;

  select count(*) into v_unrecognized_nationality
  from public.applicant_profiles
  where nationality is not null
    and public.derive_is_eu_citizen_from_nationality(nationality) is null;

  select count(*) into v_conflicting
  from public.applicant_profiles
  where is_eu_citizen is distinct from public.derive_is_eu_citizen_from_nationality(nationality);

  raise notice 'Ticket 5.11.6B backfill (before): recognized_eu=%, recognized_non_eu=%, null_nationality=%, unrecognized_nationality=%, conflicting_is_eu_citizen=%',
    v_recognized_eu, v_recognized_non_eu, v_null_nationality, v_unrecognized_nationality, v_conflicting;

  update public.applicant_profiles
  set
    is_eu_citizen = public.derive_is_eu_citizen_from_nationality(nationality),
    has_residence_permit = case
      when public.derive_is_eu_citizen_from_nationality(nationality) = true then null
      else has_residence_permit
    end,
    has_work_permit = case
      when public.derive_is_eu_citizen_from_nationality(nationality) = true then null
      else has_work_permit
    end,
    permit_valid_until = case
      when public.derive_is_eu_citizen_from_nationality(nationality) = true then null
      else permit_valid_until
    end
  where is_eu_citizen is distinct from public.derive_is_eu_citizen_from_nationality(nationality);

  get diagnostics v_updated = row_count;

  raise notice 'Ticket 5.11.6B backfill (after): rows_updated=%', v_updated;
end;
$$;

-- ---------------------------------------------------------------------
-- 4) update_additional_info: signature change (p_is_eu_citizen removed)
-- ---------------------------------------------------------------------
revoke all on function public.update_additional_info(
  uuid, text, text, text, boolean, boolean, boolean, date
) from public;
revoke all on function public.update_additional_info(
  uuid, text, text, text, boolean, boolean, boolean, date
) from anon;
revoke all on function public.update_additional_info(
  uuid, text, text, text, boolean, boolean, boolean, date
) from authenticated;
revoke all on function public.update_additional_info(
  uuid, text, text, text, boolean, boolean, boolean, date
) from service_role;

drop function public.update_additional_info(
  uuid, text, text, text, boolean, boolean, boolean, date
);

create function public.update_additional_info(
  p_applicant_id uuid,
  p_insurance_type text,
  p_insurance_status text,
  p_provider_name text,
  p_has_residence_permit boolean,
  p_has_work_permit boolean,
  p_permit_valid_until date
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

  if v_is_eu_citizen = false
    and (p_has_residence_permit is null or p_has_work_permit is null)
  then
    raise exception 'residence and work permit answers are required'
      using errcode = 'P0004';
  end if;

  update public.applicant_profiles
  set
    insurance_type = p_insurance_type::public.insurance_type_enum,
    insurance_status = p_insurance_status::public.insurance_status_enum,
    provider_name = p_provider_name,
    has_residence_permit = case when v_is_eu_citizen then null else p_has_residence_permit end,
    has_work_permit = case when v_is_eu_citizen then null else p_has_work_permit end,
    permit_valid_until = case when v_is_eu_citizen then null else p_permit_valid_until end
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
  uuid, text, text, text, boolean, boolean, date
) from public;
revoke all on function public.update_additional_info(
  uuid, text, text, text, boolean, boolean, date
) from anon;
revoke all on function public.update_additional_info(
  uuid, text, text, text, boolean, boolean, date
) from authenticated;
grant execute on function public.update_additional_info(
  uuid, text, text, text, boolean, boolean, date
) to service_role;

-- ---------------------------------------------------------------------
-- 5) seed_applicant_document_requirements: identity_document becomes
--    EU-only (create or replace — signature unchanged).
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
  v_has_residence_permit boolean;
  v_has_work_permit boolean;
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

  select current_status, is_eu_citizen, has_residence_permit, has_work_permit
  into v_current_status, v_is_eu_citizen, v_has_residence_permit, v_has_work_permit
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
        ('residence_permit', true, 2::smallint, 'Vorder- und Rückseite des gültigen Aufenthaltstitels.',
          $2 = false and $3 = true),
        ('work_permit', true, 2::smallint, 'Nachweis der gültigen Arbeitserlaubnis.',
          $2 = false and $4 = true),
        ('school_certificate', false, 1::smallint,
          'Sie können Ihre Schulbescheinigung direkt hier hochladen. Der Upload ist optional und kann auch später erfolgen.',
          $5 = 'school_student'),
        ('university_enrollment_certificate', false, 1::smallint,
          'Sie können Ihre Immatrikulationsbescheinigung direkt hier hochladen. Der Upload ist optional und kann auch später erfolgen.',
          $5 = 'university_student'),
        ('apprenticeship_document', true, 1::smallint, 'Nachweis über die aktuelle Ausbildung.',
          $5 = 'apprentice'),
        ('infection_protection_instruction', true, 1::smallint, 'Nachweis über die Belehrung nach dem Infektionsschutzgesetz.', true),
        ('curriculum_vitae', false, 1::smallint, 'Aktueller Lebenslauf.', true),
        ('driver_license', false, 2::smallint, 'Vorder- und Rückseite des Führerscheins.', true),
        ('certificates', false, 10::smallint, 'Arbeits-, Schul-, Ausbildungs- oder sonstige relevante Zeugnisse.', true),
        ('other_document', false, 10::smallint, 'Weitere freiwillige Unterlagen.', true)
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
  using p_applicant_id, v_is_eu_citizen, v_has_residence_permit, v_has_work_permit, v_current_status;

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
-- 6) submit_applicant_onboarding: signature unchanged, create-or-
--    replace. Adds nationality/EU completeness; every other check and
--    behavior copied byte-for-byte from the live function
--    (20260805110000_restructure_additional_info.sql).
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
    nationality,
    current_status, other_current_status, preferred_employment_type,
    desired_start_date, weekly_hours, employment_priority,
    account_holder, iban, tax_id,
    insurance_type, insurance_status, provider_name,
    is_eu_citizen, has_residence_permit, has_work_permit
  into
    v_first_name, v_last_name, v_date_of_birth,
    v_street, v_house_number, v_postal_code, v_city, v_country, v_contact_phone,
    v_nationality,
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

  -- C. Required profile completeness. Ticket 5.11.6B adds nationality
  -- and is_eu_citizen to this list — both are now required, exactly
  -- like every other field here. Generic P0004 for every incompleteness
  -- reason; never reveals which column.
  if v_first_name is null or v_last_name is null or v_date_of_birth is null
    or v_street is null or v_house_number is null or v_postal_code is null
    or v_city is null or v_country is null or v_contact_phone is null
    or v_nationality is null
    or v_current_status is null or v_preferred_employment_type is null
    or v_desired_start_date is null or v_weekly_hours is null or v_employment_priority is null
    or v_account_holder is null or v_iban is null
    or v_insurance_type is null or v_insurance_status is null or v_provider_name is null
    or v_is_eu_citizen is null
  then
    raise exception 'applicant profile is incomplete'
      using errcode = 'P0004';
  end if;

  -- Conditional: the stored is_eu_citizen must match what nationality
  -- currently derives to (Ticket 5.11.6B). A single IS DISTINCT FROM
  -- comparison catches both an unrecognized nationality (the helper
  -- returns null here, which is distinct from the already-confirmed
  -- non-null v_is_eu_citizen above) and any other drift between the
  -- two columns — defense-in-depth for data that predates
  -- update_personal_data's now-guaranteed sync between them.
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

  -- Conditional: residence/work permit answers only required for
  -- non-EU citizens (mirrors additional-info-schema.ts's superRefine
  -- exactly). permit_valid_until stays optional regardless. No
  -- corresponding check exists for EU applicants' permits being null —
  -- update_personal_data (live) and this ticket's backfill (existing
  -- data) already guarantee that invariant structurally.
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
