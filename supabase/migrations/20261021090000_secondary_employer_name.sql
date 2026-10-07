-- Nebenbeschäftigung: dedicated employer / training-company name.
--
-- Applicants who state an existing employment (has_secondary_employment)
-- and pick its type must now also give "Name des Arbeitgebers /
-- Ausbildungsbetriebs". It is stored in its own column; the existing
-- current_employer_name (Hauptbeschäftigung/Werkstudent) and
-- apprenticeship_company_name (Auszubildende/r) have different meanings and
-- are not reused. There is no Zvoove destination, so it is PowerPeople data.
--
-- Function changes (every definition below starts from the CURRENT
-- production-chain definition: update_employment[_v2] from
-- 20261019090000_submit_employment_gate.sql, with its T6/T7 profile-row lock
-- and the T7 assert_applicant_in_progress, the rest from
-- 20261017110000_employment_v2_rpcs.sql; only the lines for the new field
-- and the 'full_time' refusal differ):
--
--   update_employment_v2   gains p_secondary_employer_name text DEFAULT NULL,
--                          so the argument list changes and CREATE OR REPLACE
--                          would leave the old 18-argument function callable
--                          next to it (and able to bypass the new rule).
--                          The old function is therefore DROPPED and the new
--                          one CREATED, with privileges restated exactly.
--                          Exactly one function remains. The default keeps an
--                          in-flight old caller resolvable during a rolling
--                          deploy: it still works for "no Nebenbeschäftigung"
--                          and is refused (P0004) for a typed one, never
--                          silently saved without the name.
--   update_employment      same signature (CREATE OR REPLACE). Cannot carry
--                          the name: keeps the stored value while a typed
--                          Nebenbeschäftigung stays answered, clears it
--                          otherwise.
--   internal_employment_answers_complete  CREATE OR REPLACE: a typed
--                          Nebenbeschäftigung with a blank name is
--                          incomplete. Used only by the first submission
--                          (in_progress -> submitted) and Review guidance, so
--                          already submitted applicants are not re-evaluated.
--   office_get_applicant_detail_v2, lohn_get_applicant_profile
--                          return one more column (RETURNS TABLE changes), so
--                          DROP + CREATE with privileges restated.
--
-- 'full_time' stays in secondary_employment_type_enum (historical rows); both
-- writers now refuse it for new saves. No rows are changed or backfilled.

-- 1) Column and constraints (satisfied by every existing row: all NULL)
-- Defensive, idempotent (as in 20261017100000): a table-level privilege would
-- automatically cover every new column; anon/authenticated have none.
revoke all on table public.applicant_profiles from anon, authenticated;

alter table public.applicant_profiles
  add column secondary_employer_name text;

comment on column public.applicant_profiles.secondary_employer_name is
  'Employer / training company of the Nebenbeschäftigung. Set only while has_secondary_employment is true and secondary_employment_type is set; NULL otherwise. Unrelated to current_employer_name and apprenticeship_company_name.';

alter table public.applicant_profiles
  add constraint applicant_profiles_secondary_employer_name_valid
    check (
      secondary_employer_name is null
      or (btrim(secondary_employer_name) <> '' and char_length(secondary_employer_name) <= 100)
    ),
  add constraint applicant_profiles_secondary_employer_name_consistent
    check (
      secondary_employer_name is null
      or (has_secondary_employment is true and secondary_employment_type is not null)
    );

-- Column-level SELECT for the server (profile-service / Office / Lohn reads);
-- service_role has no table-level SELECT on this table.
grant select (secondary_employer_name) on public.applicant_profiles to service_role;

-- 2) Completeness predicate
create or replace function public.internal_employment_answers_complete(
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
  -- Secondary-employer requirement: a stored value only counts while a
  -- Nebenbeschäftigung with a type is actually answered.
  if v_p.has_secondary_employment
     and v_p.secondary_employment_type is not null
     and (v_p.secondary_employer_name is null or btrim(v_p.secondary_employer_name) = '') then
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

-- 3) update_employment (same signature)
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
  -- T6: take the profile row lock BEFORE the in-progress check. A save
  -- that started before a submission committed then waits here and, once
  -- the lock is granted, sees the committed 'submitted' status (P0003)
  -- instead of overwriting the employment data that passed the submission
  -- gate. Lock order is profile -> applicants (the same as
  -- submit_applicant_onboarding), so no lock cycle exists.
  perform 1
  from public.applicant_profiles
  where applicant_id = p_applicant_id
  for update;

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
    -- 'full_time' stays in the enum for historical rows but is no longer
    -- an accepted answer for a Nebenbeschäftigung.
    or (p_has_secondary_employment and p_secondary_employment_type = 'full_time')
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
    -- Compatibility: this signature never carries the secondary employer,
    -- so it keeps the stored value while a typed Nebenbeschäftigung stays
    -- answered and clears it otherwise. The completeness predicate and the
    -- submission gate stay authoritative for a missing name.
    secondary_employer_name = case
      when p_has_secondary_employment and p_secondary_employment_type is not null
        then public.applicant_profiles.secondary_employer_name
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

-- 4) update_employment_v2 (new argument list: drop the old function, create the new one)
drop function public.update_employment_v2(
  uuid, text, text, date, boolean, public.secondary_employment_type_enum, text, text,
  text, text, boolean, text, date, date, text, boolean, integer, integer
);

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
  p_short_term_employment_year integer,
  p_secondary_employer_name text default null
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
  v_secondary_employer text := nullif(btrim(p_secondary_employer_name), '');
begin
  -- T6: take the profile row lock BEFORE the in-progress check. A save
  -- that started before a submission committed then waits here and, once
  -- the lock is granted, sees the committed 'submitted' status (P0003)
  -- instead of overwriting the employment data that passed the submission
  -- gate. Lock order is profile -> applicants (the same as
  -- submit_applicant_onboarding), so no lock cycle exists.
  perform 1
  from public.applicant_profiles
  where applicant_id = p_applicant_id
  for update;

  perform public.assert_applicant_in_progress(p_applicant_id);

  -- Existing conditional completeness rules (identical to update_employment).
  if p_current_status is null
    or (p_current_status = 'other' and (p_other_current_status is null or btrim(p_other_current_status) = ''))
    or (p_current_status = 'apprentice' and (p_apprenticeship_company_name is null or btrim(p_apprenticeship_company_name) = ''))
    or p_has_secondary_employment is null
    or (p_has_secondary_employment and p_secondary_employment_type is null)
    or (p_secondary_employment_type = 'other' and (p_secondary_employment_other is null or btrim(p_secondary_employment_other) = ''))
    -- 'full_time' stays in the enum for historical rows but is no longer
    -- an accepted answer for a Nebenbeschäftigung.
    or (p_has_secondary_employment and p_secondary_employment_type = 'full_time')
  then
    raise exception 'employment profile is incomplete'
      using errcode = 'P0004';
  end if;

  -- Nebenbeschäftigung with a type needs a non-blank employer / training
  -- company of at most 100 characters. Any value sent while the answer is
  -- "no" is ignored and cleared below.
  if p_has_secondary_employment
    and p_secondary_employment_type is not null
    and (v_secondary_employer is null or char_length(v_secondary_employer) > 100)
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
    secondary_employer_name = case
      when p_has_secondary_employment and p_secondary_employment_type is not null then v_secondary_employer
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
  text, text, boolean, text, date, date, text, boolean, integer, integer, text
) from public;
revoke all on function public.update_employment_v2(
  uuid, text, text, date, boolean, public.secondary_employment_type_enum, text, text,
  text, text, boolean, text, date, date, text, boolean, integer, integer, text
) from anon;
revoke all on function public.update_employment_v2(
  uuid, text, text, date, boolean, public.secondary_employment_type_enum, text, text,
  text, text, boolean, text, date, date, text, boolean, integer, integer, text
) from authenticated;
grant execute on function public.update_employment_v2(
  uuid, text, text, date, boolean, public.secondary_employment_type_enum, text, text,
  text, text, boolean, text, date, date, text, boolean, integer, integer, text
) to service_role;

-- 5) Read RPCs (one more returned column)
drop function public.office_get_applicant_detail_v2(uuid, public.branch_enum);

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
  secondary_employer_name text,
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
    p.secondary_employer_name,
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

drop function public.lohn_get_applicant_profile(uuid, uuid);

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
  secondary_employer_name text,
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
    p.secondary_employer_name,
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
