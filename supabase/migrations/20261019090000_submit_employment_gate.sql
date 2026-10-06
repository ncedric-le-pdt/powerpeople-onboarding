-- T6: authoritative applicant submission enforcement (employment).
--
-- The T2 Review guidance (employmentNeedsRevisitToday) only disables
-- Absenden client-side; until now neither the Server Action nor
-- submit_applicant_onboarding checked the T2 employment answers. This
-- migration makes the database the authority for the transition
-- in_progress -> submitted:
--
--   internal_employment_submission_ready_today(uuid, date)   NEW, internal
--       TRUE only when internal_employment_answers_complete(...) holds AND
--       a saved Ja Vorbeschäftigung period has not drifted entirely out of
--       today's rolling 18-month window. Positive twin of the TypeScript
--       employmentNeedsRevisitToday. Reuses the T1 helpers; no new date
--       arithmetic.
--
--   submit_applicant_onboarding(uuid, boolean, boolean, boolean, text)
--       create or replace, same signature/return type/SECURITY DEFINER/
--       search_path/grants. Changes: (1) the profile row is locked FOR
--       UPDATE first; (2) after the existing P0004 profile completeness
--       and before any write, the employment gate raises errcode P0008
--       with hint 'employment_incomplete' or 'employment_revisit'.
--       Everything else (submitted replay before any check, P0003 for
--       completed/archived, declarations, writes, workflow row/event) is
--       unchanged.
--
--   update_employment_v2 / update_employment / update_employment_current_status
--       create or replace, byte-identical to their current definitions except
--       that the profile row is locked FOR UPDATE before the existing
--       assert_applicant_in_progress call, so a save that started before a
--       submission committed cannot overwrite the employment data that
--       passed the gate (profile -> applicants order, same as the RPC above).
--
-- Historical applicants are untouched: the gate is behind the submitted
-- replay return and the in_progress check, and this migration changes no
-- rows, no schema, and backfills nothing.

-- =======================================================================
-- 1) internal_employment_submission_ready_today
-- =======================================================================
create function public.internal_employment_submission_ready_today(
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
  v_p public.applicant_profiles%rowtype;
begin
  if not public.internal_employment_answers_complete(p_applicant_id, v_today) then
    return false;
  end if;

  select * into v_p
  from public.applicant_profiles ap
  where ap.applicant_id = p_applicant_id;

  if not found then
    return false;
  end if;

  -- A saved Ja period that ends before today's window start no longer
  -- overlaps the window (a period ending exactly on the start does).
  if v_p.had_temp_agency_employment_18m is true
     and v_p.prior_agency_to is not null
     and v_p.prior_agency_to < public.internal_prior_agency_window_start(v_today) then
    return false;
  end if;

  return true;
end;
$$;

revoke all on function public.internal_employment_submission_ready_today(uuid, date) from public;
revoke all on function public.internal_employment_submission_ready_today(uuid, date) from anon;
revoke all on function public.internal_employment_submission_ready_today(uuid, date) from authenticated;
revoke all on function public.internal_employment_submission_ready_today(uuid, date) from service_role;

-- =======================================================================
-- 2) submit_applicant_onboarding (same signature; grants restated)
-- =======================================================================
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
  v_salutation text;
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
  -- T6 lock. Serializes this submission against any other submission and
  -- against every employment save (update_employment_v2 / update_employment
  -- take the same profile row lock with their UPDATE, profile first and
  -- applicants second, the same order used here, so no lock cycle). The
  -- employment gate below therefore reads exactly the row this transaction
  -- goes on to submit. A missing profile is reported by the existing checks.
  perform 1
  from public.applicant_profiles
  where applicant_id = p_applicant_id
  for update;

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
    nationality, gender, salutation, marital_status, branch,
    current_status, other_current_status, preferred_employment_type,
    desired_start_date, weekly_hours, employment_priority,
    account_holder, iban, tax_id,
    insurance_type, insurance_status, provider_name,
    is_eu_citizen
  into
    v_first_name, v_last_name, v_date_of_birth, v_place_of_birth, v_country_of_birth,
    v_street, v_house_number, v_postal_code, v_city, v_country, v_contact_phone,
    v_nationality, v_gender, v_salutation, v_marital_status, v_branch,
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
    or v_nationality is null or v_gender is null or v_salutation is null
    or v_marital_status is null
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

  -- T6: authoritative employment gate, evaluated for Berlin TODAY inside
  -- this transaction on the locked row; nothing here trusts the Review
  -- page or the client. Reached only by a genuine first submission
  -- (in_progress): the 'submitted' replay returned above and
  -- completed/archived were rejected with P0003, so no historical
  -- applicant is ever evaluated. No write has happened yet.
  --   employment_incomplete  persisted answers incomplete under the T1
  --                          contract (incl. a short-term answer for
  --                          another Berlin calendar year)
  --   employment_revisit     answers complete, but a saved Ja
  --                          Vorbeschäftigung period has drifted entirely
  --                          out of today's rolling 18-month window
  if not public.internal_employment_answers_complete(p_applicant_id) then
    raise exception 'employment answers are incomplete'
      using errcode = 'P0008', hint = 'employment_incomplete';
  end if;

  if not public.internal_employment_submission_ready_today(p_applicant_id) then
    raise exception 'employment answers need to be revisited'
      using errcode = 'P0008', hint = 'employment_revisit';
  end if;

  -- The former non-EU "both permit booleans required" check is gone —
  -- residence/work permit uploads (and their expiry dates) are now
  -- entirely optional, regardless of EU status.

  -- D. Declaration validation. information_correct and
  -- privacy_notice_acknowledged are always required.
  -- document_authenticity_confirmed is required only when at least one
  -- non-superseded uploaded document exists (uploaded, verified, or
  -- rejected — pending_upload and superseded never count) for an ACTIVE
  -- document type. Retired document types (public.is_retired_document_
  -- type) never count: the applicant's Review page no longer lists them,
  -- so it never asks for this confirmation because of one, and counting
  -- one here would reject that submission.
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
      and not public.is_retired_document_type(document_type)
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

revoke all on function public.submit_applicant_onboarding(uuid, boolean, boolean, boolean, text) from public;
revoke all on function public.submit_applicant_onboarding(uuid, boolean, boolean, boolean, text) from anon;
revoke all on function public.submit_applicant_onboarding(uuid, boolean, boolean, boolean, text) from authenticated;
grant execute on function public.submit_applicant_onboarding(uuid, boolean, boolean, boolean, text) to service_role;

-- =======================================================================
-- 3) Employment saves: lock the profile row before the in-progress check
-- =======================================================================
-- Without this, a save that passed assert_applicant_in_progress just before
-- a submission committed would, after waiting on the profile row, still
-- overwrite employment columns of an already submitted applicant, so the
-- submitted state would no longer be the row that passed the T6 gate.
-- Each function below is its CURRENT definition, byte for byte, with only
-- the lock statement added before the existing assert_applicant_in_progress
-- call (create or replace, same signature, SECURITY DEFINER, search_path = ''
-- and privileges restated).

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

create or replace function public.update_employment_v2(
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

create or replace function public.update_employment_current_status(
  p_applicant_id uuid,
  p_current_status text
)
returns void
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

  update public.applicant_profiles
  set current_status = p_current_status::public.current_status_enum
  where public.applicant_profiles.applicant_id = p_applicant_id;

  if not found then
    raise exception 'applicant profile not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;
end;
$$;

revoke all on function public.update_employment_current_status(uuid, text) from public;
revoke all on function public.update_employment_current_status(uuid, text) from anon;
revoke all on function public.update_employment_current_status(uuid, text) from authenticated;
grant execute on function public.update_employment_current_status(uuid, text) to service_role;
