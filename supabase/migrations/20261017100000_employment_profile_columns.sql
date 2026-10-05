-- Employment/Lohn feature package, T1 (database foundation), migration 2/3.
--
-- Scope: additive columns for the new employment questionnaire, plus one
-- compatibility adjustment to the existing update_employment function.
--
-- 1) current_employment_type_enum ('full_time', 'part_time') — the type of a
--    Hauptbeschäftigung (current_status = 'employed'). Deliberately NOT the
--    legacy employment_type_enum (it has 'minijob' and backs the frozen
--    preferred_employment_type "desired type" column, a different concept).
-- 2) Ten nullable columns on applicant_profiles, no defaults, no backfill:
--      current_employer_name, current_employment_type
--      had_temp_agency_employment_18m, prior_agency_employer_name,
--      prior_agency_from, prior_agency_to, prior_agency_client_name
--      had_short_term_employment_this_year, short_term_employment_days,
--      short_term_employment_year
--    Every existing row keeps NULL in all of them ("not answered").
-- 3) Static CHECK constraints. Each is satisfied by an all-NULL row, so the
--    existing production rows are valid, and none depends on the current
--    date (a volatile check would be wrong at restore time): the
--    "to <= today", "overlaps the last 18 months" and "year = current year"
--    rules live in the RPCs (migration 3), not here.
-- 4) service_role column-level SELECT grants (the existing
--    applicant_profiles model: no table-level grants; all writes go through
--    SECURITY DEFINER RPCs).
-- 5) update_employment (the OLD 8-argument function the currently deployed
--    application calls) is replaced IN PLACE with the same signature, return
--    type, security properties and grants. The body is the live definition
--    (20260804170000_employment_active_fields_and_validation.sql) plus two
--    narrow changes so an old-application write can never leave data that
--    only the new application understands:
--      a) it refuses 'working_student' (the old application cannot collect
--         the required employer, so it must not set that status);
--      b) when the saved status is not 'employed' it clears
--         current_employer_name and current_employment_type (an 'employed'
--         save leaves them untouched — the old application does not send
--         them).
--    Nothing else changes: same guard, validation, clearing, current_step
--    and last_activity_at handling.
--
-- Rollout: apply BEFORE the new application is deployed. The old application
-- keeps working throughout, because nothing it calls changes behavior for
-- any value it can send.

set local lock_timeout = '5s';

-- Defensive, idempotent: a table-level privilege would automatically cover
-- every new column. Production already revoked these in
-- 20261005090000_optional_social_security_number.sql; restated so the new
-- columns can never be reachable by anon/authenticated through it.
revoke all on table public.applicant_profiles from anon, authenticated;

-- ---------------------------------------------------------------------
-- 1) Enum
-- ---------------------------------------------------------------------
create type public.current_employment_type_enum as enum ('full_time', 'part_time');

-- ---------------------------------------------------------------------
-- 2) Columns
-- ---------------------------------------------------------------------
alter table public.applicant_profiles
  add column current_employer_name text,
  add column current_employment_type public.current_employment_type_enum,
  add column had_temp_agency_employment_18m boolean,
  add column prior_agency_employer_name text,
  add column prior_agency_from date,
  add column prior_agency_to date,
  add column prior_agency_client_name text,
  add column had_short_term_employment_this_year boolean,
  add column short_term_employment_days integer,
  add column short_term_employment_year integer;

comment on column public.applicant_profiles.current_employer_name is
  'Name of the current employer. Set only for current_status employed (Hauptbeschäftigung) or working_student; NULL otherwise.';
comment on column public.applicant_profiles.current_employment_type is
  'Vollzeit/Teilzeit of the Hauptbeschäftigung. Set only for current_status employed; NULL otherwise. Unrelated to the legacy preferred_employment_type.';
comment on column public.applicant_profiles.had_temp_agency_employment_18m is
  'Employed at a Personaldienstleistungsunternehmen within the last 18 months? NULL = not answered (existing applicants).';
comment on column public.applicant_profiles.prior_agency_employer_name is
  'Previous temp-agency employer. Set only when had_temp_agency_employment_18m is true.';
comment on column public.applicant_profiles.prior_agency_from is
  'Start of the (single) previous temp-agency employment period. Set only when had_temp_agency_employment_18m is true.';
comment on column public.applicant_profiles.prior_agency_to is
  'End of the previous temp-agency employment period (inclusive, not in the future when saved). Set only when had_temp_agency_employment_18m is true.';
comment on column public.applicant_profiles.prior_agency_client_name is
  'Customer the applicant was leased to (Überlassen an). Set only when had_temp_agency_employment_18m is true.';
comment on column public.applicant_profiles.had_short_term_employment_this_year is
  'Already short-term employed in the calendar year short_term_employment_year? NULL = not answered.';
comment on column public.applicant_profiles.short_term_employment_days is
  'Days already counted for short-term employment in short_term_employment_year. Set only when had_short_term_employment_this_year is true.';
comment on column public.applicant_profiles.short_term_employment_year is
  'Europe/Berlin calendar year the short-term answer was given for (stored for both Ja and Nein, so an answer never silently changes meaning at New Year).';

-- ---------------------------------------------------------------------
-- 3) Static constraints (all satisfied by an all-NULL row)
-- ---------------------------------------------------------------------
alter table public.applicant_profiles
  add constraint applicant_profiles_current_employer_name_valid
    check (
      current_employer_name is null
      or (btrim(current_employer_name) <> '' and char_length(current_employer_name) <= 100)
    ),
  add constraint applicant_profiles_prior_agency_consistent
    check (
      (
        had_temp_agency_employment_18m is true
        and prior_agency_employer_name is not null
        and btrim(prior_agency_employer_name) <> ''
        and char_length(prior_agency_employer_name) <= 100
        and prior_agency_client_name is not null
        and btrim(prior_agency_client_name) <> ''
        and char_length(prior_agency_client_name) <= 100
        and prior_agency_from is not null
        and prior_agency_to is not null
      )
      or (
        had_temp_agency_employment_18m is not true
        and prior_agency_employer_name is null
        and prior_agency_client_name is null
        and prior_agency_from is null
        and prior_agency_to is null
      )
    ),
  add constraint applicant_profiles_prior_agency_period_order
    check (
      prior_agency_from is null
      or prior_agency_to is null
      or prior_agency_from <= prior_agency_to
    ),
  add constraint applicant_profiles_short_term_consistent
    check (
      (
        had_short_term_employment_this_year is null
        and short_term_employment_year is null
        and short_term_employment_days is null
      )
      or (
        had_short_term_employment_this_year is false
        and short_term_employment_year is not null
        and short_term_employment_days is null
      )
      or (
        had_short_term_employment_this_year is true
        and short_term_employment_year is not null
        and short_term_employment_days is not null
      )
    ),
  add constraint applicant_profiles_short_term_days_range
    check (short_term_employment_days is null or short_term_employment_days between 1 and 366),
  add constraint applicant_profiles_short_term_year_range
    check (short_term_employment_year is null or short_term_employment_year between 2000 and 2200);

-- ---------------------------------------------------------------------
-- 4) Column-level grants (service_role SELECT only)
-- ---------------------------------------------------------------------
grant select (
  current_employer_name,
  current_employment_type,
  had_temp_agency_employment_18m,
  prior_agency_employer_name,
  prior_agency_from,
  prior_agency_to,
  prior_agency_client_name,
  had_short_term_employment_this_year,
  short_term_employment_days,
  short_term_employment_year
) on public.applicant_profiles to service_role;

-- ---------------------------------------------------------------------
-- 5) update_employment — compatible in-place replacement (see header)
-- ---------------------------------------------------------------------
create or replace function public.update_employment(
  p_applicant_id uuid,
  p_current_status text,
  p_other_current_status text,
  p_desired_start_date date,
  p_has_secondary_employment boolean,
  p_secondary_employment_type public.secondary_employment_type_enum,
  p_secondary_employment_other text,
  p_apprenticeship_company_name text
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform public.assert_applicant_in_progress(p_applicant_id);

  -- Conditional completeness validation. Generic P0004 for every
  -- incompleteness reason; never reveals which condition failed, same
  -- convention as submit_applicant_onboarding.
  -- 'working_student' is refused here: this legacy signature cannot carry
  -- the employer name that status requires (use update_employment_v2).
  if p_current_status is null
    or p_current_status = 'working_student'
    or (p_current_status = 'other' and (p_other_current_status is null or btrim(p_other_current_status) = ''))
    or (p_current_status = 'apprentice' and (p_apprenticeship_company_name is null or btrim(p_apprenticeship_company_name) = ''))
    or p_has_secondary_employment is null
    or (p_has_secondary_employment and p_secondary_employment_type is null)
    or (p_secondary_employment_type = 'other' and (p_secondary_employment_other is null or btrim(p_secondary_employment_other) = ''))
  then
    raise exception 'employment profile is incomplete'
      using errcode = 'P0004';
  end if;

  -- Stale-value clearing happens here too (defense in depth alongside
  -- toEmploymentPayload's identical client-side nulling): each
  -- conditional column is only ever set to its supplied value when its
  -- own condition holds, and forced to null otherwise, regardless of
  -- what the caller actually passed for it.
  update public.applicant_profiles
  set
    current_status = p_current_status::public.current_status_enum,
    other_current_status = case
      when p_current_status = 'other' then p_other_current_status
      else null
    end,
    desired_start_date = p_desired_start_date,
    has_secondary_employment = p_has_secondary_employment,
    secondary_employment_type = case
      when p_has_secondary_employment then p_secondary_employment_type
      else null
    end,
    secondary_employment_other = case
      when p_has_secondary_employment and p_secondary_employment_type = 'other' then p_secondary_employment_other
      else null
    end,
    apprenticeship_company_name = case
      when p_current_status = 'apprentice' then p_apprenticeship_company_name
      else null
    end,
    -- Compatibility (new in this migration): this signature never sends
    -- the Hauptbeschäftigung employer/type, so an 'employed' save keeps
    -- what is stored, and any other status clears them.
    current_employer_name = case
      when p_current_status = 'employed' then public.applicant_profiles.current_employer_name
      else null
    end,
    current_employment_type = case
      when p_current_status = 'employed' then public.applicant_profiles.current_employment_type
      else null
    end
  where public.applicant_profiles.applicant_id = p_applicant_id;
  -- preferred_employment_type, weekly_hours, and employment_priority
  -- are deliberately absent from this SET list — their existing stored
  -- values remain completely untouched.

  if not found then
    raise exception 'applicant profile not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  update public.applicants
  set
    current_step = greatest(public.applicants.current_step, 4),
    last_activity_at = now()
  where public.applicants.id = p_applicant_id;

  if not found then
    raise exception 'applicant not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  return p_applicant_id;
end;
$$;

revoke all on function public.update_employment(
  uuid, text, text, date, boolean, public.secondary_employment_type_enum, text, text
) from public;
revoke all on function public.update_employment(
  uuid, text, text, date, boolean, public.secondary_employment_type_enum, text, text
) from anon;
revoke all on function public.update_employment(
  uuid, text, text, date, boolean, public.secondary_employment_type_enum, text, text
) from authenticated;

grant execute on function public.update_employment(
  uuid, text, text, date, boolean, public.secondary_employment_type_enum, text, text
) to service_role;
