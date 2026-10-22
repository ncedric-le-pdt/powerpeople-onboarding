-- Questionnaire update, step 1 of 2: SCHEMA AND APPLICATION COMPATIBILITY (no submission gate).
--
-- 1) Steuer-ID follow-up question: "Haben Sie Ihre Steueridentifikationsnummer bei einem anderen
--    Arbeitgeber abgegeben und werden darüber abgerechnet?" (Ja/Nein), stored in
--    applicant_profiles.tax_id_provided_to_other_employer (nullable boolean):
--      true / false  the applicant's explicit answer
--      NULL          never answered - every historical row, and any draft that has not reached the
--                    answer yet. NULL is never read as Nein and no row is backfilled.
--    No Zvoove destination; PowerPeople data only.
-- 2) Nebenbeschäftigung reconfirmation: the question changed from "Sind Sie bereits beschäftigt oder
--    üben Sie eine weitere Nebenbeschäftigung aus?" to "Üben Sie aktuell eine Nebenbeschäftigung aus?".
--    An older Ja may have meant a main employment only. applicant_profiles.secondary_employment_confirmed_at
--    (nullable timestamptz) is set ONLY when an application states that the applicant answered the revised
--    question (update_employment_v2's new parameter) or when a staff member explicitly changes the answer.
--    It is NULL for every existing row (no backfill, no existing answer is changed). Nein is not
--    reconfirmed. Submitted records are untouched.
--
-- This migration is deliberately compatible with the PREVIOUS application version, so it can be applied
-- first and the application deployed afterwards; nothing here can make an old application fail or
-- block a submission:
--   update_bank_details          gains an optional trailing parameter (DROP + CREATE, because the argument
--                                list changes). An omitted answer keeps the stored one.
--   update_employment_v2         gains an optional trailing parameter (DROP + CREATE). Omitted = the save
--                                does NOT confirm and clears the marker (the old application asked the old
--                                wording), so an unrelated or older save can never confirm an old Ja.
--   update_employment            same signature; clears the marker (it cannot carry a confirmation).
--   office_get_applicant_detail_v2, lohn_get_applicant_profile
--                                return the tax answer and the marker (RETURNS TABLE changes -> DROP + CREATE).
--   internal_staff_section_keys / staff_update_applicant_profile
--                                the 'tax' section gains the answer key, but the key is OPTIONAL: an older
--                                application that only sends tax_id keeps working and the stored answer is kept.
--                                A staff change of the Nebenbeschäftigung answer sets the marker.
-- The SUBMISSION GATES (unanswered tax question, unconfirmed old Ja) are NOT part of this migration; they are
-- activated by the separate migration 20261105110000_questionnaire_submit_gates.sql, after the application that
-- asks the questions is live. Forward-only; nothing is rewritten, backfilled or deleted.

-- 1) Columns. Column-level SELECT for the server only (service_role has no table-level SELECT);
-- anon/authenticated hold nothing on this table.
revoke all on table public.applicant_profiles from anon, authenticated;

alter table public.applicant_profiles
  add column tax_id_provided_to_other_employer boolean,
  add column secondary_employment_confirmed_at timestamp with time zone;

comment on column public.applicant_profiles.tax_id_provided_to_other_employer is
  'Applicant answer to: has the Steuer-ID been given to another employer who runs the payroll with it. true = Ja, false = Nein, NULL = not answered (historical rows and unfinished drafts; never Nein). Not exported to Zvoove.';
comment on column public.applicant_profiles.secondary_employment_confirmed_at is
  'When the applicant (or a staff member) explicitly answered the revised question "Üben Sie aktuell eine Nebenbeschäftigung aus?". NULL = never answered in that wording (every row saved before it): a stored has_secondary_employment = true may then have meant a main employment. Never backfilled, never set by an unrelated save.';

grant select (tax_id_provided_to_other_employer, secondary_employment_confirmed_at) on public.applicant_profiles to service_role;

-- 2) update_bank_details (signature changes: DROP + CREATE, privileges restated)
drop function public.update_bank_details(uuid, text, text, text, text, text, text, text, text, text);

create function public.update_bank_details(p_applicant_id uuid, p_account_holder text, p_iban text, p_tax_id text, p_social_security_number text, p_bank_code text DEFAULT NULL::text, p_bank_name text DEFAULT NULL::text, p_bic text DEFAULT NULL::text, p_bank_lookup_status text DEFAULT NULL::text, p_bank_directory_version text DEFAULT NULL::text, p_tax_id_provided_to_other_employer boolean DEFAULT NULL::boolean)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
    -- Steuer-ID-Zusatzfrage: an omitted answer (an older application build, or a
    -- caller that did not ask) keeps the stored one; it can never turn NULL into false.
    tax_id_provided_to_other_employer = coalesce(p_tax_id_provided_to_other_employer, tax_id_provided_to_other_employer),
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
$function$;

revoke all on function public.update_bank_details(uuid, text, text, text, text, text, text, text, text, text, boolean) from public;
revoke all on function public.update_bank_details(uuid, text, text, text, text, text, text, text, text, text, boolean) from anon;
revoke all on function public.update_bank_details(uuid, text, text, text, text, text, text, text, text, text, boolean) from authenticated;
grant execute on function public.update_bank_details(uuid, text, text, text, text, text, text, text, text, text, boolean) to service_role;

-- 3) Read models (RETURNS TABLE changes: DROP + CREATE)
drop function public.office_get_applicant_detail_v2(uuid, public.branch_enum);

create function public.office_get_applicant_detail_v2(p_applicant_id uuid, p_office_branch branch_enum DEFAULT NULL::branch_enum)
 RETURNS TABLE(applicant_id uuid, status applicant_status_enum, current_step integer, last_activity_at timestamp with time zone, created_at timestamp with time zone, submitted_at timestamp with time zone, completed_at timestamp with time zone, first_name text, last_name text, date_of_birth date, place_of_birth text, country_of_birth text, nationality text, gender text, salutation text, marital_status text, email text, contact_phone text, street text, house_number text, address_addition text, postal_code text, city text, country text, current_status current_status_enum, other_current_status text, preferred_employment_type employment_type_enum, desired_start_date date, weekly_hours numeric, employment_priority employment_priority_enum, has_secondary_employment boolean, secondary_employment_type secondary_employment_type_enum, secondary_employment_other text, secondary_employer_name text, secondary_employment_confirmed_at timestamp with time zone, apprenticeship_company_name text, current_employer_name text, current_employment_type current_employment_type_enum, had_temp_agency_employment_18m boolean, prior_agency_employer_name text, prior_agency_from date, prior_agency_to date, prior_agency_client_name text, had_short_term_employment_this_year boolean, short_term_employment_days integer, short_term_employment_year integer, account_holder text, iban text, tax_id text, tax_id_provided_to_other_employer boolean, social_security_number text, insurance_type insurance_type_enum, insurance_status insurance_status_enum, provider_name text, is_eu_citizen boolean, residence_permit_valid_until date, work_permit_valid_until date, information_correct boolean, privacy_notice_acknowledged boolean, document_authenticity_confirmed boolean, privacy_notice_version text, declarations_confirmed_at timestamp with time zone)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
    p.secondary_employment_confirmed_at,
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
    p.tax_id_provided_to_other_employer,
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
$function$;

revoke all on function public.office_get_applicant_detail_v2(uuid, public.branch_enum) from public;
revoke all on function public.office_get_applicant_detail_v2(uuid, public.branch_enum) from anon;
revoke all on function public.office_get_applicant_detail_v2(uuid, public.branch_enum) from authenticated;
grant execute on function public.office_get_applicant_detail_v2(uuid, public.branch_enum) to service_role;

drop function public.lohn_get_applicant_profile(uuid, uuid);

create function public.lohn_get_applicant_profile(p_lohn_user_id uuid, p_applicant_id uuid)
 RETURNS TABLE(applicant_id uuid, is_eu_citizen boolean, residence_permit_valid_until date, work_permit_valid_until date, current_status current_status_enum, other_current_status text, apprenticeship_company_name text, current_employer_name text, current_employment_type current_employment_type_enum, desired_start_date date, has_secondary_employment boolean, secondary_employment_type secondary_employment_type_enum, secondary_employment_other text, secondary_employer_name text, secondary_employment_confirmed_at timestamp with time zone, had_temp_agency_employment_18m boolean, prior_agency_employer_name text, prior_agency_from date, prior_agency_to date, prior_agency_client_name text, had_short_term_employment_this_year boolean, short_term_employment_days integer, short_term_employment_year integer, tax_id text, tax_id_provided_to_other_employer boolean, social_security_number text, insurance_type insurance_type_enum, insurance_status insurance_status_enum, provider_name text)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
    p.secondary_employment_confirmed_at,
    p.had_temp_agency_employment_18m,
    p.prior_agency_employer_name,
    p.prior_agency_from,
    p.prior_agency_to,
    p.prior_agency_client_name,
    p.had_short_term_employment_this_year,
    p.short_term_employment_days,
    p.short_term_employment_year,

    p.tax_id,
    p.tax_id_provided_to_other_employer,

    p.social_security_number,
    p.insurance_type,
    p.insurance_status,
    p.provider_name
  from public.applicant_profiles p
  where p.applicant_id = p_applicant_id;
end;
$function$;

revoke all on function public.lohn_get_applicant_profile(uuid, uuid) from public;
revoke all on function public.lohn_get_applicant_profile(uuid, uuid) from anon;
revoke all on function public.lohn_get_applicant_profile(uuid, uuid) from authenticated;
grant execute on function public.lohn_get_applicant_profile(uuid, uuid) to service_role;

-- 4) Employment saves (update_employment_v2: signature changes -> DROP + CREATE)
drop function public.update_employment_v2(uuid, text, text, date, boolean, public.secondary_employment_type_enum, text, text, text, text, boolean, text, date, date, text, boolean, integer, integer, text);

create function public.update_employment_v2(p_applicant_id uuid, p_current_status text, p_other_current_status text, p_desired_start_date date, p_has_secondary_employment boolean, p_secondary_employment_type secondary_employment_type_enum, p_secondary_employment_other text, p_apprenticeship_company_name text, p_current_employer_name text, p_current_employment_type text, p_had_temp_agency_employment_18m boolean, p_prior_agency_employer_name text, p_prior_agency_from date, p_prior_agency_to date, p_prior_agency_client_name text, p_had_short_term_employment_this_year boolean, p_short_term_employment_days integer, p_short_term_employment_year integer, p_secondary_employer_name text DEFAULT NULL::text, p_secondary_question_confirmed boolean DEFAULT NULL::boolean)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
    short_term_employment_year = p_short_term_employment_year,
    -- Nebenbeschäftigung reconfirmation: set ONLY when the caller states that the applicant answered the
    -- revised question ("Üben Sie aktuell eine Nebenbeschäftigung aus?"). An older application build
    -- (parameter omitted) can never confirm; its save clears the marker, because it asked the old wording.
    secondary_employment_confirmed_at = case when p_secondary_question_confirmed is true then now() else null end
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
$function$;

revoke all on function public.update_employment_v2(uuid, text, text, date, boolean, public.secondary_employment_type_enum, text, text, text, text, boolean, text, date, date, text, boolean, integer, integer, text, boolean) from public;
revoke all on function public.update_employment_v2(uuid, text, text, date, boolean, public.secondary_employment_type_enum, text, text, text, text, boolean, text, date, date, text, boolean, integer, integer, text, boolean) from anon;
revoke all on function public.update_employment_v2(uuid, text, text, date, boolean, public.secondary_employment_type_enum, text, text, text, text, boolean, text, date, date, text, boolean, integer, integer, text, boolean) from authenticated;
grant execute on function public.update_employment_v2(uuid, text, text, date, boolean, public.secondary_employment_type_enum, text, text, text, text, boolean, text, date, date, text, boolean, integer, integer, text, boolean) to service_role;

CREATE OR REPLACE FUNCTION public.update_employment(p_applicant_id uuid, p_current_status text, p_other_current_status text, p_desired_start_date date, p_has_secondary_employment boolean, p_secondary_employment_type secondary_employment_type_enum, p_secondary_employment_other text, p_apprenticeship_company_name text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
    secondary_employment_confirmed_at = null,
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
$function$;

-- 5) Staff corrections (same signatures; ACLs unchanged)
CREATE OR REPLACE FUNCTION public.internal_staff_section_keys(p_section text)
 RETURNS text[]
 LANGUAGE sql
 IMMUTABLE
 SET search_path TO ''
AS $function$
  select case p_section
    when 'personal' then array[
      'salutation', 'first_name', 'last_name', 'date_of_birth', 'place_of_birth',
      'country_of_birth', 'gender', 'marital_status']
    when 'address' then array[
      'street', 'house_number', 'address_addition', 'postal_code', 'city', 'country',
      'contact_phone']
    when 'employment' then array[
      'current_status', 'other_current_status', 'desired_start_date',
      'has_secondary_employment', 'secondary_employment_type', 'secondary_employment_other',
      'secondary_employer_name', 'apprenticeship_company_name', 'current_employer_name',
      'current_employment_type', 'had_temp_agency_employment_18m', 'prior_agency_employer_name',
      'prior_agency_from', 'prior_agency_to', 'prior_agency_client_name',
      'had_short_term_employment_this_year', 'short_term_employment_days']
    when 'bank' then array['account_holder', 'iban']
    when 'tax' then array['tax_id', 'tax_id_provided_to_other_employer']
    when 'insurance' then array[
      'social_security_number', 'insurance_type', 'insurance_status', 'provider_name']
    when 'residence' then array['residence_permit_valid_until', 'work_permit_valid_until']
    else null
  end;
$function$;

CREATE OR REPLACE FUNCTION public.staff_update_applicant_profile(p_actor_user_id uuid, p_actor_role text, p_applicant_id uuid, p_section text, p_values jsonb, p_expected_version timestamp with time zone, p_bank_code text DEFAULT NULL::text, p_bank_name text DEFAULT NULL::text, p_bic text DEFAULT NULL::text, p_bank_lookup_status text DEFAULT NULL::text, p_bank_directory_version text DEFAULT NULL::text)
 RETURNS TABLE(outcome text, block_reason text, event_id uuid, changed_fields text[], version timestamp with time zone)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
  v_tax_other boolean;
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
  -- The Steuer-ID answer key is optional for an older application build that only knows tax_id; when it
  -- is omitted the stored answer is kept (see the 'tax' branch below).
  if exists (select 1 from unnest(v_keys) as k where not (p_values ? k) and k <> 'tax_id_provided_to_other_employer') then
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
    v_tax_other := case when p_values ? 'tax_id_provided_to_other_employer'
                        then public.internal_staff_json_bool(p_values, 'tax_id_provided_to_other_employer')
                        else (v_old ->> 'tax_id_provided_to_other_employer')::boolean end;
    v_new := jsonb_build_object(
      'tax_id', nullif(v_t, ''),
      'tax_id_provided_to_other_employer', v_tax_other
    );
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
      -- A staff member who explicitly sets Ja/Nein on the (revised) question confirms it; an unchanged value does not.
      secondary_employment_confirmed_at = case when 'has_secondary_employment' = any (v_changed) then now() else secondary_employment_confirmed_at end,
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

    -- An unanswered historical NULL stays NULL; a staff member can set Ja or Nein,
    -- never blank an answer out again.
    if 'tax_id_provided_to_other_employer' = any (v_changed) and (v_new ->> 'tax_id_provided_to_other_employer') is null then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'tax_id_provided_to_other_employer:invalid';
    end if;

    update public.applicant_profiles
    set
      tax_id = v_new ->> 'tax_id',
      tax_id_provided_to_other_employer = (v_new ->> 'tax_id_provided_to_other_employer')::boolean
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
$function$;
