-- Employment/Lohn feature package, T1 (database foundation), migration 3/3.
--
-- Purely ADDITIVE functions. No existing function is dropped or altered
-- here, so the currently deployed application keeps working unchanged:
--
--   internal_berlin_date(timestamptz)         Europe/Berlin civil date of an instant
--   internal_berlin_today()                   ... of now()
--   internal_prior_agency_window_start(date)  start of the 18-month window
--   internal_employment_answers_complete(uuid, date)
--                                             completeness predicate (NOT wired
--                                             into submit_applicant_onboarding)
--   update_employment_v2(...)                 new employment save (additive twin of
--                                             the unchanged update_employment)
--   office_get_applicant_detail_v2(...)       old detail + the new columns
--   lohn_get_applicant_profile(...)           Lohn read path for Aufenthalt /
--                                             Beschäftigung / Steuer / SV data
--   internal_lohn_review_document_set(uuid)   the single definition of the
--                                             authoritative Lohn review set
--   lohn_get_review_progress(...)             read-only progress for the Lohn UI
--
-- Deliberately NOT in this migration (later tickets): any change to
-- submit_applicant_onboarding, lohn_complete_applicant_review,
-- internal_lohn_review_states, or any existing Office/Lohn function.
--
-- Deviation from the planned list, for testability: the Berlin date is split
-- into internal_berlin_date(instant) + internal_berlin_today(), and the
-- 18-month window start is its own pure function, so the 1 January / DST /
-- leap-year / month-end behavior can be pinned in tests with fixed inputs
-- (the TS twin added in a later ticket is verified against the same
-- vectors). internal_employment_answers_complete takes an optional pinned
-- date for the same reason.
--
-- All functions: SECURITY DEFINER, search_path = '', fully schema-qualified.
-- Privileges are restated explicitly (revoke from public, anon,
-- authenticated; production's default privileges would otherwise grant
-- EXECUTE to anon/authenticated on new functions). service_role gets EXECUTE
-- on the public-facing RPCs only; internal_* helpers have no grants at all
-- and are callable only from the SECURITY DEFINER functions below.

-- =======================================================================
-- 1) Date helpers
-- =======================================================================
create function public.internal_berlin_date(p_at timestamptz)
returns date
language sql
security definer
set search_path = ''
stable
as $$
  select (p_at at time zone 'Europe/Berlin')::date;
$$;

revoke all on function public.internal_berlin_date(timestamptz) from public;
revoke all on function public.internal_berlin_date(timestamptz) from anon;
revoke all on function public.internal_berlin_date(timestamptz) from authenticated;
revoke all on function public.internal_berlin_date(timestamptz) from service_role;

-- The business "today": the Europe/Berlin civil date, never the UTC date.
create function public.internal_berlin_today()
returns date
language sql
security definer
set search_path = ''
stable
as $$
  select public.internal_berlin_date(now());
$$;

revoke all on function public.internal_berlin_today() from public;
revoke all on function public.internal_berlin_today() from anon;
revoke all on function public.internal_berlin_today() from authenticated;
revoke all on function public.internal_berlin_today() from service_role;

-- Start (inclusive) of "the previous 18 months" for a given today: calendar
-- arithmetic that clamps to the end of a shorter month (2026-08-31 ->
-- 2025-02-28, 2025-08-29 -> 2024-02-29).
create function public.internal_prior_agency_window_start(p_today date)
returns date
language sql
security definer
set search_path = ''
immutable
as $$
  select (p_today - interval '18 months')::date;
$$;

revoke all on function public.internal_prior_agency_window_start(date) from public;
revoke all on function public.internal_prior_agency_window_start(date) from anon;
revoke all on function public.internal_prior_agency_window_start(date) from authenticated;
revoke all on function public.internal_prior_agency_window_start(date) from service_role;

-- =======================================================================
-- 2) internal_employment_answers_complete
-- =======================================================================
-- Predicate only (T1): true when the stored employment answers are complete
-- under the new questionnaire. Not called by submit_applicant_onboarding
-- yet, so creating it cannot invalidate any existing applicant.
--
-- Presence/shape/date-consistency only: the 18-month window is validated
-- when the step is saved (update_employment_v2) and deliberately NOT
-- re-checked here, so an answer that was valid when saved never fails
-- merely because time passed. The short-term answer must be for the
-- current Berlin calendar year of p_today (default: today).
create function public.internal_employment_answers_complete(
  p_applicant_id uuid,
  p_today date default null
)
returns boolean
language plpgsql
security definer
set search_path = ''
stable
as $$
declare
  v_today date := coalesce(p_today, public.internal_berlin_today());
  v_year integer := extract(year from coalesce(p_today, public.internal_berlin_today()))::integer;
  v_p public.applicant_profiles%rowtype;
begin
  select * into v_p
  from public.applicant_profiles ap
  where ap.applicant_id = p_applicant_id;

  if not found then
    return false;
  end if;

  -- Existing employment answers (same rules update_employment enforces).
  if v_p.current_status is null then
    return false;
  end if;
  if v_p.current_status = 'other'
     and (v_p.other_current_status is null or btrim(v_p.other_current_status) = '') then
    return false;
  end if;
  if v_p.current_status = 'apprentice'
     and (v_p.apprenticeship_company_name is null or btrim(v_p.apprenticeship_company_name) = '') then
    return false;
  end if;
  if v_p.has_secondary_employment is null then
    return false;
  end if;
  if v_p.has_secondary_employment
     and v_p.secondary_employment_type is null then
    return false;
  end if;
  if v_p.secondary_employment_type = 'other'
     and (v_p.secondary_employment_other is null or btrim(v_p.secondary_employment_other) = '') then
    return false;
  end if;

  -- Hauptbeschäftigung / Werkstudent.
  if v_p.current_status = 'employed'
     and (v_p.current_employer_name is null
          or btrim(v_p.current_employer_name) = ''
          or v_p.current_employment_type is null) then
    return false;
  end if;
  if v_p.current_status = 'working_student'
     and (v_p.current_employer_name is null or btrim(v_p.current_employer_name) = '') then
    return false;
  end if;

  -- Vorbeschäftigung.
  if v_p.had_temp_agency_employment_18m is null then
    return false;
  end if;
  if v_p.had_temp_agency_employment_18m
     and (v_p.prior_agency_employer_name is null or btrim(v_p.prior_agency_employer_name) = ''
          or v_p.prior_agency_client_name is null or btrim(v_p.prior_agency_client_name) = ''
          or v_p.prior_agency_from is null
          or v_p.prior_agency_to is null
          or v_p.prior_agency_from > v_p.prior_agency_to
          or v_p.prior_agency_to > v_today) then
    return false;
  end if;

  -- Kurzfristige Beschäftigung (current calendar year only).
  if v_p.had_short_term_employment_this_year is null
     or v_p.short_term_employment_year is distinct from v_year then
    return false;
  end if;
  if v_p.had_short_term_employment_this_year
     and (v_p.short_term_employment_days is null
          or v_p.short_term_employment_days not between 1 and 366) then
    return false;
  end if;

  return true;
end;
$$;

revoke all on function public.internal_employment_answers_complete(uuid, date) from public;
revoke all on function public.internal_employment_answers_complete(uuid, date) from anon;
revoke all on function public.internal_employment_answers_complete(uuid, date) from authenticated;
revoke all on function public.internal_employment_answers_complete(uuid, date) from service_role;

-- =======================================================================
-- 3) update_employment_v2
-- =======================================================================
-- The new employment save. Identity is the server-verified p_applicant_id
-- (the Server Action derives it from the resume token + cookie, exactly as
-- for update_employment); there is no other identity input. Every rule
-- below is enforced here independently of the application's Zod schema.
--
-- Errors: P0002/P0003 as update_employment (via assert_applicant_in_progress
-- and the not-found checks); P0004 'employment profile is incomplete' for
-- every missing/invalid answer (generic, same convention); P0006 with hint
-- 'year_changed' when the supplied short-term year is not the current
-- Europe/Berlin calendar year (the caller must re-ask the question).
--
-- Preserved from update_employment: in-progress guard, status/other/
-- apprentice/secondary handling and clearing, desired_start_date,
-- current_step = greatest(current_step, 4), last_activity_at, and the
-- untouched legacy preferred_employment_type/weekly_hours/
-- employment_priority.
create function public.update_employment_v2(
  p_applicant_id uuid,
  p_current_status text,
  p_other_current_status text,
  p_desired_start_date date,
  p_has_secondary_employment boolean,
  p_secondary_employment_type public.secondary_employment_type_enum,
  p_secondary_employment_other text,
  p_apprenticeship_company_name text,
  p_current_employer_name text,
  p_current_employment_type text,
  p_had_temp_agency_employment_18m boolean,
  p_prior_agency_employer_name text,
  p_prior_agency_from date,
  p_prior_agency_to date,
  p_prior_agency_client_name text,
  p_had_short_term_employment_this_year boolean,
  p_short_term_employment_days integer,
  p_short_term_employment_year integer
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_today date := public.internal_berlin_today();
  v_year integer := extract(year from public.internal_berlin_today())::integer;
  v_window_start date := public.internal_prior_agency_window_start(public.internal_berlin_today());
  v_employer text := nullif(btrim(p_current_employer_name), '');
  v_prior_employer text := nullif(btrim(p_prior_agency_employer_name), '');
  v_prior_client text := nullif(btrim(p_prior_agency_client_name), '');
begin
  perform public.assert_applicant_in_progress(p_applicant_id);

  -- Existing conditional completeness rules (identical to update_employment).
  if p_current_status is null
    or (p_current_status = 'other' and (p_other_current_status is null or btrim(p_other_current_status) = ''))
    or (p_current_status = 'apprentice' and (p_apprenticeship_company_name is null or btrim(p_apprenticeship_company_name) = ''))
    or p_has_secondary_employment is null
    or (p_has_secondary_employment and p_secondary_employment_type is null)
    or (p_secondary_employment_type = 'other' and (p_secondary_employment_other is null or btrim(p_secondary_employment_other) = ''))
  then
    raise exception 'employment profile is incomplete'
      using errcode = 'P0004';
  end if;

  -- Hauptbeschäftigung needs employer + Vollzeit/Teilzeit; Werkstudent
  -- needs the employer. The type of anything else (and of a Werkstudent)
  -- is ignored and cleared below.
  if p_current_status = 'employed'
    and (v_employer is null
         or p_current_employment_type is null
         or p_current_employment_type not in ('full_time', 'part_time'))
  then
    raise exception 'employment profile is incomplete'
      using errcode = 'P0004';
  end if;

  if p_current_status = 'working_student' and v_employer is null then
    raise exception 'employment profile is incomplete'
      using errcode = 'P0004';
  end if;

  if p_current_status in ('employed', 'working_student') and char_length(v_employer) > 100 then
    raise exception 'employment profile is incomplete'
      using errcode = 'P0004';
  end if;

  -- Vorbeschäftigung.
  if p_had_temp_agency_employment_18m is null then
    raise exception 'employment profile is incomplete'
      using errcode = 'P0004';
  end if;

  if p_had_temp_agency_employment_18m
    and (v_prior_employer is null
         or v_prior_client is null
         or char_length(v_prior_employer) > 100
         or char_length(v_prior_client) > 100
         or p_prior_agency_from is null
         or p_prior_agency_to is null
         or p_prior_agency_from > p_prior_agency_to
         or p_prior_agency_to > v_today
         or p_prior_agency_to < v_window_start)
  then
    raise exception 'employment profile is incomplete'
      using errcode = 'P0004';
  end if;

  -- Kurzfristige Beschäftigung: the answer (Ja or Nein) must carry the
  -- current Berlin calendar year; a different year means the caller's view
  -- is stale (e.g. the form was opened before New Year).
  if p_had_short_term_employment_this_year is null or p_short_term_employment_year is null then
    raise exception 'employment profile is incomplete'
      using errcode = 'P0004';
  end if;

  if p_short_term_employment_year <> v_year then
    raise exception 'short-term employment year is not the current year'
      using errcode = 'P0006', hint = 'year_changed';
  end if;

  if p_had_short_term_employment_this_year
    and (p_short_term_employment_days is null
         or p_short_term_employment_days not between 1 and 366)
  then
    raise exception 'employment profile is incomplete'
      using errcode = 'P0004';
  end if;

  -- Stale-value clearing: every conditional column is set only when its
  -- own condition holds and forced to null otherwise.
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
    current_employer_name = case
      when p_current_status in ('employed', 'working_student') then v_employer
      else null
    end,
    current_employment_type = case
      when p_current_status = 'employed' then p_current_employment_type::public.current_employment_type_enum
      else null
    end,
    had_temp_agency_employment_18m = p_had_temp_agency_employment_18m,
    prior_agency_employer_name = case when p_had_temp_agency_employment_18m then v_prior_employer else null end,
    prior_agency_from = case when p_had_temp_agency_employment_18m then p_prior_agency_from else null end,
    prior_agency_to = case when p_had_temp_agency_employment_18m then p_prior_agency_to else null end,
    prior_agency_client_name = case when p_had_temp_agency_employment_18m then v_prior_client else null end,
    had_short_term_employment_this_year = p_had_short_term_employment_this_year,
    short_term_employment_days = case
      when p_had_short_term_employment_this_year then p_short_term_employment_days
      else null
    end,
    short_term_employment_year = p_short_term_employment_year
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

revoke all on function public.update_employment_v2(
  uuid, text, text, date, boolean, public.secondary_employment_type_enum, text, text,
  text, text, boolean, text, date, date, text, boolean, integer, integer
) from public;
revoke all on function public.update_employment_v2(
  uuid, text, text, date, boolean, public.secondary_employment_type_enum, text, text,
  text, text, boolean, text, date, date, text, boolean, integer, integer
) from anon;
revoke all on function public.update_employment_v2(
  uuid, text, text, date, boolean, public.secondary_employment_type_enum, text, text,
  text, text, boolean, text, date, date, text, boolean, integer, integer
) from authenticated;
grant execute on function public.update_employment_v2(
  uuid, text, text, date, boolean, public.secondary_employment_type_enum, text, text,
  text, text, boolean, text, date, date, text, boolean, integer, integer
) to service_role;

-- =======================================================================
-- 4) office_get_applicant_detail_v2
-- =======================================================================
-- The live office_get_applicant_detail (20261014100000_applicant_salutation
-- .sql) with the new employment columns added after
-- apprenticeship_company_name. Authorization is unchanged: p_office_branch
-- is required (P0004) and a missing applicant or another branch's applicant
-- both raise the same P0002. The old function is untouched.
create function public.office_get_applicant_detail_v2(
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
  current_employer_name text,
  current_employment_type public.current_employment_type_enum,
  had_temp_agency_employment_18m boolean,
  prior_agency_employer_name text,
  prior_agency_from date,
  prior_agency_to date,
  prior_agency_client_name text,
  had_short_term_employment_this_year boolean,
  short_term_employment_days integer,
  short_term_employment_year integer,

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
    p.current_employer_name,
    p.current_employment_type,
    p.had_temp_agency_employment_18m,
    p.prior_agency_employer_name,
    p.prior_agency_from,
    p.prior_agency_to,
    p.prior_agency_client_name,
    p.had_short_term_employment_this_year,
    p.short_term_employment_days,
    p.short_term_employment_year,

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

revoke all on function public.office_get_applicant_detail_v2(uuid, public.branch_enum) from public;
revoke all on function public.office_get_applicant_detail_v2(uuid, public.branch_enum) from anon;
revoke all on function public.office_get_applicant_detail_v2(uuid, public.branch_enum) from authenticated;
grant execute on function public.office_get_applicant_detail_v2(uuid, public.branch_enum) to service_role;

-- =======================================================================
-- 5) lohn_get_applicant_profile
-- =======================================================================
-- Applicant data Lohn needs beyond the Zvoove cross-check: Aufenthalt,
-- Beschäftigung, Steuer, Sozialversicherung. These fields are NOT part of
-- the Zvoove export; this function exists so they never have to be added to
-- the export field set (PpExportFields) just to be displayed.
--
-- Authorization is the same as lohn_get_review_documents: the caller's
-- branch is derived in the database from lohn_users (a non-Lohn id fails
-- closed with 42501) and the applicant must be in that branch's Lohn work
-- list (internal_lohn_review_states); anything else, including another
-- branch's applicant, is an indistinguishable P0002. Authorized Lohn users
-- receive the full tax_id and social_security_number.
create function public.lohn_get_applicant_profile(
  p_lohn_user_id uuid,
  p_applicant_id uuid
)
returns table (
  applicant_id uuid,

  is_eu_citizen boolean,
  residence_permit_valid_until date,
  work_permit_valid_until date,

  current_status public.current_status_enum,
  other_current_status text,
  apprenticeship_company_name text,
  current_employer_name text,
  current_employment_type public.current_employment_type_enum,
  desired_start_date date,
  has_secondary_employment boolean,
  secondary_employment_type public.secondary_employment_type_enum,
  secondary_employment_other text,
  had_temp_agency_employment_18m boolean,
  prior_agency_employer_name text,
  prior_agency_from date,
  prior_agency_to date,
  prior_agency_client_name text,
  had_short_term_employment_this_year boolean,
  short_term_employment_days integer,
  short_term_employment_year integer,

  tax_id text,

  social_security_number text,
  insurance_type public.insurance_type_enum,
  insurance_status public.insurance_status_enum,
  provider_name text
)
language plpgsql
security definer
set search_path = ''
stable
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
    p.applicant_id,

    p.is_eu_citizen,
    p.residence_permit_valid_until,
    p.work_permit_valid_until,

    p.current_status,
    p.other_current_status,
    p.apprenticeship_company_name,
    p.current_employer_name,
    p.current_employment_type,
    p.desired_start_date,
    p.has_secondary_employment,
    p.secondary_employment_type,
    p.secondary_employment_other,
    p.had_temp_agency_employment_18m,
    p.prior_agency_employer_name,
    p.prior_agency_from,
    p.prior_agency_to,
    p.prior_agency_client_name,
    p.had_short_term_employment_this_year,
    p.short_term_employment_days,
    p.short_term_employment_year,

    p.tax_id,

    p.social_security_number,
    p.insurance_type,
    p.insurance_status,
    p.provider_name
  from public.applicant_profiles p
  where p.applicant_id = p_applicant_id;
end;
$$;

revoke all on function public.lohn_get_applicant_profile(uuid, uuid) from public;
revoke all on function public.lohn_get_applicant_profile(uuid, uuid) from anon;
revoke all on function public.lohn_get_applicant_profile(uuid, uuid) from authenticated;
grant execute on function public.lohn_get_applicant_profile(uuid, uuid) to service_role;

-- =======================================================================
-- 6) internal_lohn_review_document_set
-- =======================================================================
-- The single definition of the authoritative Lohn review set of an
-- applicant, for the future "documents available to Lohn must be checked"
-- gate. It enforces nothing by itself (lohn_complete_applicant_review is
-- unchanged in this ticket); callers must have authorized the applicant
-- first. Identity is the document VERSION (applicant_documents.id), exactly
-- as in internal_lohn_review_states / lohn_acknowledged_documents.
--
-- The set contains the versions that are
--   * Office-verified (status 'verified' — so never superseded, never
--     uploaded/unverified, never Office-rejected),
--   * of an active (non-retired) document type, and
--   * successfully exported to Zvoove (any target, as in the state function).
-- Verified-but-not-exported, unverified and superseded versions are not in
-- the set. A pending, not yet uploaded / verified / exported replacement is
-- simply absent; there is no "pending replacement" concept and nothing here
-- requires a document to exist (an empty set is a valid, complete set).
--
-- Each member has a state:
--   lohn_rejected  Lohn already reviewed this version and rejected it. The
--                  rejection is a review decision, so it does not by itself
--                  require another check; the existing Nachreichung /
--                  replacement lifecycle takes over (the replacement arrives
--                  as a NEW version and is a new member).
--   accepted       Lohn accepted this exact version.
--   grandfathered  acknowledged by an earlier completion but never accepted
--                  (every acknowledgement written once the check gate exists
--                  is for an accepted version, so "acknowledged and without a
--                  decision" identifies exactly the historical ones).
--   unchecked      no decision and not acknowledged: this is the only state
--                  that requires a check.
create function public.internal_lohn_review_document_set(p_applicant_id uuid)
returns table (
  document_id uuid,
  requirement_id uuid,
  document_type text,
  decision text,
  is_acknowledged boolean,
  state text
)
language sql
security definer
set search_path = ''
stable
as $$
  select
    d.id,
    d.requirement_id,
    d.document_type,
    ck.decision,
    exists (
      select 1 from public.lohn_acknowledged_documents ack
      where ack.applicant_document_id = d.id
    ),
    case
      when ck.decision = 'rejected' then 'lohn_rejected'
      when ck.decision = 'accepted' then 'accepted'
      when exists (
        select 1 from public.lohn_acknowledged_documents ack
        where ack.applicant_document_id = d.id
      ) then 'grandfathered'
      else 'unchecked'
    end
  from public.applicant_documents d
  left join public.lohn_document_checks ck on ck.applicant_document_id = d.id
  where d.applicant_id = p_applicant_id
    and d.status = 'verified'
    and not public.is_retired_document_type(d.document_type)
    and exists (
      select 1 from public.applicant_zvoove_document_exports de
      where de.applicant_document_id = d.id
        and de.status = 'success'
    );
$$;

revoke all on function public.internal_lohn_review_document_set(uuid) from public;
revoke all on function public.internal_lohn_review_document_set(uuid) from anon;
revoke all on function public.internal_lohn_review_document_set(uuid) from authenticated;
revoke all on function public.internal_lohn_review_document_set(uuid) from service_role;

-- =======================================================================
-- 7) lohn_get_review_progress
-- =======================================================================
-- Read-only progress of the authoritative review set for the Lohn UI.
-- Same authorization as lohn_get_review_documents (branch derived in the
-- database; P0002 for a missing / other-branch / non-work-item applicant;
-- 42501 for a non-Lohn id).
--
-- total = accepted + grandfathered + unchecked + lohn_rejected_open (all
-- current exported versions). can_complete answers only the document rule:
-- true when no member is unchecked, which includes an empty set (zero
-- exported documents) and members Lohn already rejected.
-- lohn_rejected_open is informational and never blocks. blocking_reason is
-- 'unchecked' when can_complete is false, otherwise NULL.
create function public.lohn_get_review_progress(
  p_lohn_user_id uuid,
  p_applicant_id uuid
)
returns table (
  total integer,
  accepted integer,
  grandfathered integer,
  unchecked integer,
  lohn_rejected_open integer,
  can_complete boolean,
  blocking_reason text
)
language plpgsql
security definer
set search_path = ''
stable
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
  with c as (
    select
      count(*)::integer as n_total,
      count(*) filter (where rs.state = 'accepted')::integer as n_accepted,
      count(*) filter (where rs.state = 'grandfathered')::integer as n_grandfathered,
      count(*) filter (where rs.state = 'unchecked')::integer as n_unchecked,
      count(*) filter (where rs.state = 'lohn_rejected')::integer as n_rejected
    from public.internal_lohn_review_document_set(p_applicant_id) rs
  )
  select
    c.n_total,
    c.n_accepted,
    c.n_grandfathered,
    c.n_unchecked,
    c.n_rejected,
    (c.n_unchecked = 0),
    case when c.n_unchecked > 0 then 'unchecked' else null end
  from c;
end;
$$;

revoke all on function public.lohn_get_review_progress(uuid, uuid) from public;
revoke all on function public.lohn_get_review_progress(uuid, uuid) from anon;
revoke all on function public.lohn_get_review_progress(uuid, uuid) from authenticated;
grant execute on function public.lohn_get_review_progress(uuid, uuid) to service_role;
