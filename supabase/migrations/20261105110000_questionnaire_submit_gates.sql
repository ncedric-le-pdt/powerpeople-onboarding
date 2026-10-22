-- Questionnaire update, step 2 of 2: SUBMISSION GATE ACTIVATION.
--
-- Apply ONLY after 20261105090000_tax_id_provided_to_other_employer.sql and the application version that asks
-- both questions are live (see docs/questionnaire-rollout.md for the controlled activation procedure).
--
--   internal_employment_answers_complete   an unconfirmed Ja (secondary_employment_confirmed_at IS NULL) is
--                                          incomplete -> a first submission is refused with the existing
--                                          P0008 / employment_incomplete, and Review sends the applicant back
--                                          to Beschäftigung. Nein is unaffected.
--   internal_submit_applicant_onboarding   an unanswered Steuer-ID follow-up question refuses a first
--                                          submission: P0004, hint tax_id_other_employer_missing.
-- Both are CREATE OR REPLACE with unchanged signatures and ACLs. The idempotent 'submitted' replay returns before
-- either check, so historical submitted applicants are never re-evaluated. Rolling this migration back means
-- re-applying the previous bodies (docs/questionnaire-rollout.md); no data changes either way.

CREATE OR REPLACE FUNCTION public.internal_employment_answers_complete(p_applicant_id uuid, p_today date DEFAULT NULL::date)
 RETURNS boolean
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
  -- Reconfirmation: a stored Ja only counts once the applicant answered the revised question
  -- ("Üben Sie aktuell eine Nebenbeschäftigung aus?"). An older Ja may have meant a main
  -- employment only. Nein needs no reconfirmation. Used only by the first submission and the
  -- Review guidance, so already submitted applicants are never re-evaluated.
  if v_p.has_secondary_employment and v_p.secondary_employment_confirmed_at is null then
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
$function$;

CREATE OR REPLACE FUNCTION public.internal_submit_applicant_onboarding(p_applicant_id uuid, p_information_correct boolean, p_privacy_notice_acknowledged boolean, p_document_authenticity_confirmed boolean, p_privacy_notice_version text, p_form_version text, p_catalog_sha256 text, p_session_resume_token_id uuid, p_evidence_level text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
  v_tax_other boolean;
  v_insurance_type public.insurance_type_enum;
  v_insurance_status public.insurance_status_enum;
  v_provider_name text;
  v_is_eu_citizen boolean;
  v_has_active_document boolean;
  v_trimmed_privacy_notice_version text;
  v_now timestamptz := now();
  v_form_version text;
  v_cat_privacy_version text;
  v_snapshot jsonb;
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
    account_holder, iban, tax_id, tax_id_provided_to_other_employer,
    insurance_type, insurance_status, provider_name,
    is_eu_citizen
  into
    v_first_name, v_last_name, v_date_of_birth, v_place_of_birth, v_country_of_birth,
    v_street, v_house_number, v_postal_code, v_city, v_country, v_contact_phone,
    v_nationality, v_gender, v_salutation, v_marital_status, v_branch,
    v_current_status, v_other_current_status, v_preferred_employment_type,
    v_desired_start_date, v_weekly_hours, v_employment_priority,
    v_account_holder, v_iban, v_tax_id, v_tax_other,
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

  -- BANK-01: a present value is not enough. The account holder must contain
  -- a non-whitespace character and the stored IBAN must be valid (judged in
  -- normalized form, like the Zvoove export does). Hint bank_details_invalid
  -- lets the application send the applicant back to the bank step.
  if v_account_holder !~ '\S'
    or not public.internal_is_valid_iban(upper(regexp_replace(v_iban, '\s+', '', 'g')))
  then
    raise exception 'bank details are invalid'
      using errcode = 'P0004', hint = 'bank_details_invalid';
  end if;

  -- Steuer-ID-Zusatzfrage: a first submission needs an explicit Ja or Nein. NULL (never
  -- answered) is not accepted and is never treated as Nein. Reached only by a genuine first
  -- submission (the 'submitted' replay returned above), so historical submitted applicants
  -- keep their NULL. Hint tax_id_other_employer_missing lets the application send the
  -- applicant back to the bank/tax step.
  if v_tax_other is null then
    raise exception 'tax id question is unanswered'
      using errcode = 'P0004', hint = 'tax_id_other_employer_missing';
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

  -- E2. EIN-01B evidence: the immutable submission snapshot, built from the rows locked above in
  -- this same transaction. FAIL-CLOSED: any error here aborts the whole submission. Nothing about
  -- PDF generation, storage or any network call happens here.
  if p_evidence_level = 'legacy_unconfirmed' then
    -- The caller (the five-argument entry point) cannot confirm wording or session. It binds to the
    -- single registry row flagged legacy_bound = the wording of the already-deployed application.
    -- No such row -> refuse rather than guess.
    select f.form_version, f.catalog -> 'privacy_notice' ->> 'version'
      into v_form_version, v_cat_privacy_version
      from public.onboarding_form_versions f where f.legacy_bound;
    if not found then
      raise exception 'legacy submissions are not accepted' using errcode = 'P0004', hint = 'legacy_binding_missing';
    end if;
  elsif p_evidence_level = 'confirmed' then
    -- The strict entry point: the application proves which catalog it rendered (by hash), which
    -- privacy notice version its wording refers to, and the session that is submitting.
    select f.form_version, f.catalog -> 'privacy_notice' ->> 'version'
      into v_form_version, v_cat_privacy_version
      from public.onboarding_form_versions f
      where f.form_version = p_form_version and f.catalog_jcs_sha256 = p_catalog_sha256;
    if not found then
      raise exception 'catalog not confirmed' using errcode = 'P0004', hint = 'catalog_mismatch';
    end if;
    if v_trimmed_privacy_notice_version is distinct from v_cat_privacy_version then
      raise exception 'privacy notice version mismatch' using errcode = 'P0004', hint = 'privacy_version_mismatch';
    end if;
    if p_session_resume_token_id is distinct from
       (select a.resume_token_id from public.applicants a where a.id = p_applicant_id) then
      raise exception 'session is no longer current' using errcode = 'P0003', hint = 'session_changed';
    end if;
  else
    raise exception 'unknown evidence level' using errcode = 'P0004', hint = 'evidence_level_unknown';
  end if;

  v_snapshot := public.internal_build_submission_snapshot(
    p_applicant_id, v_form_version, v_now,
    p_information_correct, p_privacy_notice_acknowledged, p_document_authenticity_confirmed,
    v_trimmed_privacy_notice_version, p_session_resume_token_id, p_evidence_level);

  insert into public.applicant_submissions
    (applicant_id, submitted_at, snapshot_schema, form_version, privacy_notice_version, evidence_level,
     snapshot_canonical, snapshot, snapshot_sha256)
  values
    (p_applicant_id, v_now, 'submission-snapshot/1', v_form_version, v_trimmed_privacy_notice_version,
     p_evidence_level, v_snapshot::text, v_snapshot,
     encode(sha256(convert_to(v_snapshot::text, 'UTF8')), 'hex'));

  -- F. Atomic submission.
  update public.applicant_profiles
  set
    information_correct = true,
    privacy_notice_acknowledged = true,
    document_authenticity_confirmed = v_has_active_document,
    privacy_notice_version = v_trimmed_privacy_notice_version,
    declarations_confirmed_at = v_now
  where applicant_id = p_applicant_id;

  update public.applicants
  set
    status = 'submitted',
    submitted_at = v_now,
    last_activity_at = v_now,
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
$function$;
