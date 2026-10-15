-- EIN-03: network evidence in the submission snapshot (client IP and browser User-Agent),
-- COLLECTION OFF. Applying this migration changes no stored row and no behaviour: until collection
-- is activated by the database owner (below) every submission produces exactly the snapshot it
-- produced before (schema /1, network "not_collected").
--
-- WHAT IS ADDED
--   * snapshot_schema may be 'submission-snapshot/1' (existing, unchanged) or 'submission-snapshot/2'.
--     Existing rows are never touched; /1 keeps verifying by its stored hash.
--   * /2 differs from /1 in two places only: "schema" and the "network" object:
--       {status: collected|unavailable, reason, client_ip, ip_source, user_agent, user_agent_status,
--        user_agent_truncated, captured_at}
--     "collected": a valid client IP was recorded. "unavailable": collection was active but no valid
--     IP was supplied (reason ip_missing | ip_invalid); a valid User-Agent is still recorded.
--     "not_collected" is /1 (or collection inactive).
--   * internal_build_network_evidence: the ONLY place that validates and builds the object. IP: text of
--     [0-9a-fA-F:.] only, max 45 chars, must parse as a single-host inet, loopback / unspecified /
--     multicast refused; stored in canonical host() form. User-Agent: control characters refuse the
--     value, longer than 512 characters is truncated and flagged. The client-claimed User-Agent is
--     recorded as such; neither value is ever treated as identity.
--   * Activation lives in the database, not in the application: submission_network_evidence_events
--     (append-only) and enable_/disable_submission_network_evidence, EXECUTE for NO role but the owner
--     (not service_role, not anon, not authenticated). Enabling requires a registered privacy-notice
--     version, an approval reference, the retention decision, the viewers decision and a confirmation
--     that proxy trust was verified. Collection applies only to submissions whose acknowledged privacy
--     notice version is exactly the activated one.
--   * submit_applicant_onboarding_v2 gains two OPTIONAL arguments (p_client_ip, p_user_agent); the
--     internal core gains the same two. Callers that pass neither (the previous application build, the
--     five-argument legacy entry point) behave exactly as before. Legacy evidence never collects.
--
-- RETENTION NOTE: values live inside the immutable snapshot, retained exactly as long as the snapshot
-- (which holds IBAN, tax id and social-insurance number). The only erasure path is the existing guarded
-- cascade of deleting the whole applicant. A shorter IP retention would need a different design.
--
-- ROLLOUT: migrate, then deploy the application. The new application reads /2 snapshots; an older
-- application build cannot render one (its reader accepts /1 only), so once collection has produced a
-- /2 snapshot do not roll the application back below this version without first disabling collection.

set local lock_timeout = '5s';

-- ---------------------------------------------------------------------
-- 1) snapshot_schema: /1 or /2
-- ---------------------------------------------------------------------
alter table public.applicant_submissions drop constraint applicant_submissions_snapshot_schema_check;
alter table public.applicant_submissions add constraint applicant_submissions_snapshot_schema_check
  check (snapshot_schema in ('submission-snapshot/1', 'submission-snapshot/2'));

-- ---------------------------------------------------------------------
-- 2) Activation record (append-only), owner-only functions
-- ---------------------------------------------------------------------
create table public.submission_network_evidence_events (
  seq bigint generated always as identity primary key,
  event_type text not null check (event_type in ('enabled', 'disabled')),
  privacy_notice_version text,
  approval_reference text not null check (btrim(approval_reference) <> ''),
  retention_decision text,
  viewers_decision text,
  proxy_trust_verified boolean,
  recorded_by text not null default current_user,
  occurred_at timestamptz not null default now(),
  constraint submission_network_evidence_events_enabled_complete check (
    (event_type = 'enabled') = (
      privacy_notice_version is not null and btrim(privacy_notice_version) <> ''
      and retention_decision is not null and btrim(retention_decision) <> ''
      and viewers_decision is not null and btrim(viewers_decision) <> ''
      and proxy_trust_verified is true))
);

create trigger guard_submission_network_evidence_events_immutable
  before update or delete on public.submission_network_evidence_events
  for each row execute function public.guard_submission_evidence_immutable();
create trigger guard_submission_network_evidence_events_no_truncate
  before truncate on public.submission_network_evidence_events
  for each statement execute function public.guard_submission_evidence_immutable();

alter table public.submission_network_evidence_events enable row level security;
revoke all on table public.submission_network_evidence_events from public, anon, authenticated, service_role;

create function public.enable_submission_network_evidence(
  p_privacy_notice_version text,
  p_approval_reference text,
  p_retention_decision text,
  p_viewers_decision text,
  p_proxy_trust_verified boolean
)
returns bigint
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_seq bigint;
begin
  if coalesce(btrim(p_privacy_notice_version), '') = '' or coalesce(btrim(p_approval_reference), '') = ''
     or coalesce(btrim(p_retention_decision), '') = '' or coalesce(btrim(p_viewers_decision), '') = ''
     or p_proxy_trust_verified is distinct from true then
    raise exception 'every approval is required to enable network evidence' using errcode = 'P0004';
  end if;
  if not exists (
    select 1 from public.onboarding_form_versions f
    where f.catalog -> 'privacy_notice' ->> 'version' = btrim(p_privacy_notice_version)
  ) then
    raise exception 'privacy notice version is not registered in any form catalog' using errcode = 'P0004';
  end if;
  insert into public.submission_network_evidence_events
    (event_type, privacy_notice_version, approval_reference, retention_decision, viewers_decision,
     proxy_trust_verified)
  values ('enabled', btrim(p_privacy_notice_version), btrim(p_approval_reference),
          btrim(p_retention_decision), btrim(p_viewers_decision), true)
  returning seq into v_seq;
  return v_seq;
end;
$$;

create function public.disable_submission_network_evidence(p_reason text)
returns bigint
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_seq bigint;
begin
  if coalesce(btrim(p_reason), '') = '' then
    raise exception 'a reason is required' using errcode = 'P0004';
  end if;
  insert into public.submission_network_evidence_events (event_type, approval_reference)
  values ('disabled', btrim(p_reason))
  returning seq into v_seq;
  return v_seq;
end;
$$;

revoke all on function public.enable_submission_network_evidence(text, text, text, text, boolean)
  from public, anon, authenticated, service_role;
revoke all on function public.disable_submission_network_evidence(text)
  from public, anon, authenticated, service_role;

-- ---------------------------------------------------------------------
-- 3) The single validator / builder of the /2 network object
-- ---------------------------------------------------------------------
create function public.internal_build_network_evidence(
  p_client_ip text,
  p_user_agent text,
  p_privacy_notice_version text,
  p_evidence_level text,
  p_now timestamptz
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_event_type text;
  v_enabled_version text;
  v_ip_text text;
  v_ip inet;
  v_host_mask integer;
  v_ip_reason text;
  v_ua text;
  v_ua_status text := 'absent';
  v_ua_truncated boolean := false;
begin
  -- Never for legacy (unconfirmed) evidence.
  if p_evidence_level is distinct from 'confirmed' then
    return null;
  end if;

  -- Only while the LATEST activation event is "enabled", and only for an applicant who acknowledged
  -- exactly the privacy notice version named by that activation.
  select e.event_type, e.privacy_notice_version into v_event_type, v_enabled_version
  from public.submission_network_evidence_events e
  order by e.seq desc limit 1;
  if v_event_type is distinct from 'enabled' or v_enabled_version is distinct from p_privacy_notice_version then
    return null;
  end if;

  -- IP address: text -> a single host address, or an honest reason.
  v_ip_text := nullif(btrim(p_client_ip), '');
  if v_ip_text is null then
    v_ip_reason := 'ip_missing';
  elsif length(v_ip_text) > 45 or v_ip_text ~ '[^0-9a-fA-F:.]' then
    v_ip_reason := 'ip_invalid';
  else
    begin
      v_ip := v_ip_text::inet;
    exception when others then
      v_ip_reason := 'ip_invalid';
    end;
    if v_ip_reason is null then
      v_host_mask := case when family(v_ip) = 4 then 32 else 128 end;
      if masklen(v_ip) <> v_host_mask
         or v_ip <<= '127.0.0.0/8'::inet or v_ip = '0.0.0.0'::inet or v_ip <<= '224.0.0.0/4'::inet
         or v_ip = '::1'::inet or v_ip = '::'::inet or v_ip <<= 'ff00::/8'::inet then
        v_ip_reason := 'ip_invalid';
      end if;
    end if;
  end if;

  -- User-Agent: client-claimed text; recorded verbatim within bounds, or marked absent / invalid.
  if p_user_agent is not null and btrim(p_user_agent) <> '' then
    if p_user_agent ~ '[[:cntrl:]\u2028\u2029]' then
      v_ua_status := 'invalid';
    else
      v_ua := btrim(p_user_agent);
      if char_length(v_ua) > 512 then
        v_ua := left(v_ua, 512);
        v_ua_truncated := true;
      end if;
      v_ua_status := 'present';
    end if;
  end if;

  return jsonb_build_object(
    'status', case when v_ip_reason is null then 'collected' else 'unavailable' end,
    'reason', case when v_ip_reason is null then 'null'::jsonb else to_jsonb(v_ip_reason) end,
    'client_ip', case when v_ip_reason is null then to_jsonb(pg_catalog.host(v_ip)) else 'null'::jsonb end,
    'ip_source', case when v_ip_reason is null then to_jsonb('nginx_x_real_ip'::text) else 'null'::jsonb end,
    'user_agent', case when v_ua_status = 'present' then to_jsonb(v_ua) else 'null'::jsonb end,
    'user_agent_status', v_ua_status,
    'user_agent_truncated', v_ua_truncated,
    'captured_at', public.internal_snapshot_iso(p_now));
end;
$$;

revoke all on function public.internal_build_network_evidence(text, text, text, text, timestamptz)
  from public, anon, authenticated, service_role;

-- ---------------------------------------------------------------------
-- 4) Core: + two optional arguments. The 9-argument form is replaced by the 11-argument form;
--    existing 9-argument callers (the legacy wrapper, v2) resolve to it through the defaults.
-- ---------------------------------------------------------------------
drop function public.internal_submit_applicant_onboarding(
  uuid, boolean, boolean, boolean, text, text, text, uuid, text);

create function public.internal_submit_applicant_onboarding(
  p_applicant_id uuid,
  p_information_correct boolean,
  p_privacy_notice_acknowledged boolean,
  p_document_authenticity_confirmed boolean,
  p_privacy_notice_version text,
  p_form_version text,
  p_catalog_sha256 text,
  p_session_resume_token_id uuid,
  p_evidence_level text,
  p_client_ip text default null,
  p_user_agent text default null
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
  v_now timestamptz := now();
  v_form_version text;
  v_cat_privacy_version text;
  v_snapshot jsonb;
  v_network jsonb;
  v_snapshot_schema text := 'submission-snapshot/1';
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

  -- E3. Network evidence (EIN-03). Returns NULL - and the snapshot stays EXACTLY as before, schema
  -- /1 with network "not_collected" - unless collection has been activated in the database for the
  -- privacy notice version this applicant acknowledged. See internal_build_network_evidence.
  v_network := public.internal_build_network_evidence(
    p_client_ip, p_user_agent, v_trimmed_privacy_notice_version, p_evidence_level, v_now);
  if v_network is not null then
    v_snapshot := jsonb_set(
      jsonb_set(v_snapshot, '{schema}', to_jsonb('submission-snapshot/2'::text)),
      '{network}', v_network);
    v_snapshot_schema := 'submission-snapshot/2';
  end if;

  insert into public.applicant_submissions
    (applicant_id, submitted_at, snapshot_schema, form_version, privacy_notice_version, evidence_level,
     snapshot_canonical, snapshot, snapshot_sha256)
  values
    (p_applicant_id, v_now, v_snapshot_schema, v_form_version, v_trimmed_privacy_notice_version,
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
$$;

revoke all on function public.internal_submit_applicant_onboarding(
  uuid, boolean, boolean, boolean, text, text, text, uuid, text, text, text)
  from public, anon, authenticated, service_role;

-- ---------------------------------------------------------------------
-- 5) Strict entry point: + p_client_ip, p_user_agent (optional). The 10-argument form is dropped
--    first (two overloads with defaults would make a 10-argument call ambiguous); the previous
--    application build's 10-argument named call resolves to this one through the defaults.
-- ---------------------------------------------------------------------
drop function public.submit_applicant_onboarding_v2(
  uuid, boolean, boolean, boolean, text, text, text, uuid, text, text);

create function public.submit_applicant_onboarding_v2(
  p_applicant_id uuid,
  p_information_correct boolean,
  p_privacy_notice_acknowledged boolean,
  p_document_authenticity_confirmed boolean,
  p_privacy_notice_version text,
  p_form_version text,
  p_catalog_sha256 text,
  p_session_resume_token_id uuid,
  p_reviewed_account_sha256 text default null,
  p_reviewed_bank_sha256 text default null,
  p_client_ip text default null,
  p_user_agent text default null
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_holder text;
  v_iban text;
  v_bank_status text;
  v_bank_name text;
  v_bic text;
  v_applicant_status public.applicant_status_enum;
begin
  if p_form_version is null or p_catalog_sha256 is null or p_session_resume_token_id is null then
    raise exception 'evidence is required' using errcode = 'P0004', hint = 'evidence_required';
  end if;

  if (p_reviewed_account_sha256 is null) is distinct from (p_reviewed_bank_sha256 is null) then
    raise exception 'review evidence is incomplete' using errcode = 'P0004', hint = 'review_evidence_incomplete';
  end if;

  if p_reviewed_account_sha256 is not null then
    -- Same first lock as the submit core and every profile writer; held until commit, so the
    -- state compared here is exactly the state the snapshot is built from.
    select p.account_holder, p.iban, p.bank_lookup_status, p.bank_name, p.bic
      into v_holder, v_iban, v_bank_status, v_bank_name, v_bic
    from public.applicant_profiles p
    where p.applicant_id = p_applicant_id
    for update;

    if found then
      select a.status into v_applicant_status from public.applicants a where a.id = p_applicant_id;

      -- A replay for an applicant who already submitted is idempotent and checked by nobody.
      if v_applicant_status = 'in_progress' then
        if p_reviewed_account_sha256 is distinct from public.internal_review_fingerprint(array[v_holder, v_iban]) then
          raise exception 'reviewed bank details changed' using errcode = 'P0003', hint = 'review_outdated';
        end if;

        -- Only a STORED identification can be recorded; with none, the snapshot says "not recorded".
        if v_bank_status is not null
           and p_reviewed_bank_sha256 is distinct from
               public.internal_review_fingerprint(array[v_bank_status, v_bank_name, v_bic]) then
          raise exception 'reviewed bank facts changed' using errcode = 'P0003', hint = 'review_outdated';
        end if;
      end if;
    end if;
  end if;

  return public.internal_submit_applicant_onboarding(
    p_applicant_id, p_information_correct, p_privacy_notice_acknowledged,
    p_document_authenticity_confirmed, p_privacy_notice_version,
    p_form_version, p_catalog_sha256, p_session_resume_token_id, 'confirmed',
    p_client_ip, p_user_agent);
end;
$$;

revoke all on function public.submit_applicant_onboarding_v2(
  uuid, boolean, boolean, boolean, text, text, text, uuid, text, text, text, text) from public;
revoke all on function public.submit_applicant_onboarding_v2(
  uuid, boolean, boolean, boolean, text, text, text, uuid, text, text, text, text) from anon;
revoke all on function public.submit_applicant_onboarding_v2(
  uuid, boolean, boolean, boolean, text, text, text, uuid, text, text, text, text) from authenticated;
grant execute on function public.submit_applicant_onboarding_v2(
  uuid, boolean, boolean, boolean, text, text, text, uuid, text, text, text, text) to service_role;
