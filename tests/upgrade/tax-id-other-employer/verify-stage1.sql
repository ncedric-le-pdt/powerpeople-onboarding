-- STAGE 1: runs after 20261105090000_tax_id_provided_to_other_employer.sql and 20261105100000_form_catalog_2026_11_05_v4.sql
-- were applied to the seeded pre-migration database. The submission gates are NOT active yet.
\set ON_ERROR_STOP on

create or replace function upgrade_check.expect(p_name text, p_ok boolean) returns void language plpgsql as $$
begin
  if p_ok is not true then raise exception 'UPGRADE CHECK FAILED: %', p_name; end if;
  raise notice 'PASS: %', p_name;
end $$;

-- 1) existing rows survive unchanged; both new columns are NULL everywhere (nothing backfilled, nothing Nein, nothing confirmed)
select upgrade_check.expect('profile rows survive unchanged; the tax answer and the confirmation marker are NULL for every existing row',
  (select count(*) = 4 from upgrade_check.rows_before where tbl = 'profiles')
  and not exists (
    select 1 from upgrade_check.rows_before b join public.applicant_profiles p on p.applicant_id::text = b.k
    where b.tbl = 'profiles'
      and (to_jsonb(p) - 'tax_id_provided_to_other_employer' - 'secondary_employment_confirmed_at') is distinct from b.j)
  and not exists (select 1 from public.applicant_profiles
                   where tax_id_provided_to_other_employer is not null or secondary_employment_confirmed_at is not null)
  and (select count(*) = 2 from information_schema.columns
        where table_schema = 'public' and table_name = 'applicant_profiles' and is_nullable = 'YES' and column_default is null
          and (column_name, data_type) in (('tax_id_provided_to_other_employer', 'boolean'),
                                           ('secondary_employment_confirmed_at', 'timestamp with time zone'))));

select upgrade_check.expect('old Ja answers are unchanged (still true, still unconfirmed), Nein answers unchanged',
  (select has_secondary_employment is true and secondary_employment_confirmed_at is null from public.applicant_profiles where applicant_id = '99200000-0000-4000-8000-0000000000a1')
  and (select has_secondary_employment is true and secondary_employment_confirmed_at is null from public.applicant_profiles where applicant_id = '99200000-0000-4000-8000-0000000000a3')
  and (select has_secondary_employment is false from public.applicant_profiles where applicant_id = '99200000-0000-4000-8000-0000000000a4'));

select upgrade_check.expect('applicants, submission snapshots and workflow rows survive unchanged',
  not exists (
    select 1 from upgrade_check.rows_before b
    left join public.applicants a on b.tbl = 'applicants' and a.id::text = b.k
    left join public.applicant_submissions s on b.tbl = 'submissions' and s.id::text = b.k
    left join public.applicant_office_workflow w on b.tbl = 'workflow' and w.applicant_id::text = b.k
    where b.tbl in ('applicants', 'submissions', 'workflow')
      and coalesce(to_jsonb(a), to_jsonb(s), to_jsonb(w)) is distinct from b.j));

-- 2) catalog versions: v1-v3 byte-identical (same text, same hash), v4 added and not legacy-bound
select upgrade_check.expect('released catalog versions v1-v3 are byte-identical',
  (select count(*) = 3 from upgrade_check.catalog_before)
  and not exists (
    select 1 from upgrade_check.catalog_before b
    left join public.onboarding_form_versions f on f.form_version = b.form_version
    where f.form_version is null or f.catalog_canonical is distinct from b.catalog_canonical
       or f.catalog_jcs_sha256 is distinct from b.catalog_jcs_sha256 or f.legacy_bound is distinct from b.legacy_bound));

select upgrade_check.expect('catalog v4 is seeded, not legacy-bound, and carries the new question right after the Steuer-ID',
  exists (select 1 from public.onboarding_form_versions where form_version = '2026-11-05-v4' and legacy_bound = false)
  and (select count(*) = 1 from public.onboarding_form_versions where legacy_bound)
  and (select s.value -> 'fields' -> ((select o.ord::int from jsonb_array_elements(s.value -> 'fields') with ordinality o(v, ord) where o.v ->> 'id' = 'bank.tax_id')) ->> 'id' = 'bank.tax_id_other_employer'
         from public.onboarding_form_versions f, jsonb_array_elements(f.catalog -> 'sections') s(value)
        where f.form_version = '2026-11-05-v4' and s.value ->> 'id' = 'bank_tax'));

-- 3) exactly the intended functions changed; the gate functions are still the OLD ones
select upgrade_check.expect('exactly the compatibility functions changed (nothing else, nothing dropped); the gates are untouched',
  (select count(*) > 100 from upgrade_check.defs_before)
  and (
    select coalesce(array_agg(distinct b.name order by b.name), '{}')
    from upgrade_check.defs_before b
    left join pg_proc p on p.pronamespace = 'public'::regnamespace and p.proname = b.name
      and pg_get_function_identity_arguments(p.oid) = b.args
    where p.oid is null or md5(pg_get_functiondef(p.oid)) <> b.def_md5
  ) = array['internal_staff_section_keys', 'lohn_get_applicant_profile', 'office_get_applicant_detail_v2',
            'staff_update_applicant_profile', 'update_bank_details', 'update_employment', 'update_employment_v2']);

select upgrade_check.expect('each function that gained a signature has exactly ONE overload left (no stale copy bypassing the rules)',
  (select count(*) = 1 from pg_proc where pronamespace = 'public'::regnamespace and proname = 'update_bank_details')
  and (select count(*) = 1 from pg_proc where pronamespace = 'public'::regnamespace and proname = 'update_employment_v2')
  and (select count(*) = 1 from pg_proc where pronamespace = 'public'::regnamespace and proname = 'office_get_applicant_detail_v2')
  and (select count(*) = 1 from pg_proc where pronamespace = 'public'::regnamespace and proname = 'lohn_get_applicant_profile')
  and (select count(*) = 1 from pg_proc where pronamespace = 'public'::regnamespace and proname = 'staff_update_applicant_profile')
  and (select pronargs = 11 from pg_proc where pronamespace = 'public'::regnamespace and proname = 'update_bank_details')
  and (select pronargs = 20 from pg_proc where pronamespace = 'public'::regnamespace and proname = 'update_employment_v2'));

-- 4) privileges
select upgrade_check.expect('column and function privileges: service_role only, nothing for anon/authenticated/public',
  has_column_privilege('service_role', 'public.applicant_profiles', 'tax_id_provided_to_other_employer', 'select')
  and has_column_privilege('service_role', 'public.applicant_profiles', 'secondary_employment_confirmed_at', 'select')
  and not has_column_privilege('anon', 'public.applicant_profiles', 'tax_id_provided_to_other_employer', 'select')
  and not has_column_privilege('authenticated', 'public.applicant_profiles', 'secondary_employment_confirmed_at', 'select')
  and not has_column_privilege('service_role', 'public.applicant_profiles', 'secondary_employment_confirmed_at', 'update')
  and not exists (
    select 1 from pg_proc p
    where p.pronamespace = 'public'::regnamespace
      and p.proname in ('update_bank_details', 'update_employment_v2', 'office_get_applicant_detail_v2', 'lohn_get_applicant_profile', 'staff_update_applicant_profile')
      and (has_function_privilege('anon', p.oid, 'execute') or has_function_privilege('authenticated', p.oid, 'execute')
           or not has_function_privilege('service_role', p.oid, 'execute'))));

-- 5) behaviour on historical data
select upgrade_check.expect('Office still serves the historical submitted applicants: every old column identical, both new ones NULL',
  not exists (
    select 1 from upgrade_check.detail_before b
    cross join lateral public.office_get_applicant_detail_v2(b.applicant_id, 'Mannheim') d
    where (to_jsonb(d) - 'tax_id_provided_to_other_employer' - 'secondary_employment_confirmed_at') is distinct from b.j
       or d.tax_id_provided_to_other_employer is not null or d.secondary_employment_confirmed_at is not null)
  and (select count(*) = 2 from upgrade_check.detail_before));

select upgrade_check.expect('a historical submitted applicant replays its submission idempotently',
  public.submit_applicant_onboarding('99200000-0000-4000-8000-0000000000a2', true, true, false, 'test-v1') = '99200000-0000-4000-8000-0000000000a2'::uuid);

-- 6) OLD application compatibility (the previous version calls the functions without the new parameters)
do $$
declare
  v_a1 constant uuid := '99200000-0000-4000-8000-0000000000a1';
  v_year integer := extract(year from public.internal_berlin_today())::integer;
  v_answer boolean;
  v_marker timestamptz;
begin
  perform public.update_bank_details(v_a1, 'Upg Eins', 'DE89370400440532013000', '86095742719', null);
  select tax_id_provided_to_other_employer into v_answer from public.applicant_profiles where applicant_id = v_a1;
  perform upgrade_check.expect('OLD app: update_bank_details without the answer leaves an unanswered question NULL (never Nein)', v_answer is null);

  -- the previous application saves the employment step with its 19 arguments
  perform public.update_employment_v2(
    p_applicant_id => v_a1, p_current_status => 'job_seeking', p_other_current_status => null, p_desired_start_date => null,
    p_has_secondary_employment => true, p_secondary_employment_type => 'mini_job'::public.secondary_employment_type_enum,
    p_secondary_employment_other => null, p_apprenticeship_company_name => null, p_current_employer_name => null,
    p_current_employment_type => null, p_had_temp_agency_employment_18m => false, p_prior_agency_employer_name => null,
    p_prior_agency_from => null, p_prior_agency_to => null, p_prior_agency_client_name => null,
    p_had_short_term_employment_this_year => false, p_short_term_employment_days => null,
    p_short_term_employment_year => v_year, p_secondary_employer_name => 'Nebenjob GmbH');
  select secondary_employment_confirmed_at into v_marker from public.applicant_profiles where applicant_id = v_a1;
  perform upgrade_check.expect('OLD app: update_employment_v2 without the new parameter works and does NOT confirm an old Ja', v_marker is null);

  -- the NEW application states that the revised question was answered
  perform public.update_employment_v2(
    p_applicant_id => v_a1, p_current_status => 'job_seeking', p_other_current_status => null, p_desired_start_date => null,
    p_has_secondary_employment => true, p_secondary_employment_type => 'mini_job'::public.secondary_employment_type_enum,
    p_secondary_employment_other => null, p_apprenticeship_company_name => null, p_current_employer_name => null,
    p_current_employment_type => null, p_had_temp_agency_employment_18m => false, p_prior_agency_employer_name => null,
    p_prior_agency_from => null, p_prior_agency_to => null, p_prior_agency_client_name => null,
    p_had_short_term_employment_this_year => false, p_short_term_employment_days => null,
    p_short_term_employment_year => v_year, p_secondary_employer_name => 'Nebenjob GmbH', p_secondary_question_confirmed => true);
  select secondary_employment_confirmed_at into v_marker from public.applicant_profiles where applicant_id = v_a1;
  perform upgrade_check.expect('NEW app: an explicit answer under the revised wording sets the marker', v_marker is not null);

  -- a later save by an older build asks the old wording again -> the marker is cleared, the answer is untouched
  perform public.update_employment_v2(
    p_applicant_id => v_a1, p_current_status => 'job_seeking', p_other_current_status => null, p_desired_start_date => null,
    p_has_secondary_employment => true, p_secondary_employment_type => 'mini_job'::public.secondary_employment_type_enum,
    p_secondary_employment_other => null, p_apprenticeship_company_name => null, p_current_employer_name => null,
    p_current_employment_type => null, p_had_temp_agency_employment_18m => false, p_prior_agency_employer_name => null,
    p_prior_agency_from => null, p_prior_agency_to => null, p_prior_agency_client_name => null,
    p_had_short_term_employment_this_year => false, p_short_term_employment_days => null,
    p_short_term_employment_year => v_year, p_secondary_employer_name => 'Nebenjob GmbH');
  select secondary_employment_confirmed_at into v_marker from public.applicant_profiles where applicant_id = v_a1;
  perform upgrade_check.expect('OLD app after NEW app: the save clears the marker again (it asked the old wording)', v_marker is null);

  -- the tax answer round trip
  perform public.update_bank_details(v_a1, 'Upg Eins', 'DE89370400440532013000', '86095742719', null, null, null, null, null, null, false);
  select tax_id_provided_to_other_employer into v_answer from public.applicant_profiles where applicant_id = v_a1;
  perform upgrade_check.expect('NEW app: an explicit Nein is stored as false', v_answer is false);
  perform public.update_bank_details(v_a1, 'Upg Eins', 'DE89370400440532013000', '86095742719', null);
  select tax_id_provided_to_other_employer into v_answer from public.applicant_profiles where applicant_id = v_a1;
  perform upgrade_check.expect('OLD app after NEW app: a save without the answer keeps the stored Nein', v_answer is false);

  -- put A1 back into its historical state for stage 2
  update public.applicant_profiles set tax_id_provided_to_other_employer = null, secondary_employment_confirmed_at = null where applicant_id = v_a1;
end $$;

select upgrade_check.expect('gates are NOT active yet: the old Ja still counts as complete, so nothing blocks the previous application',
  (select complete from upgrade_check.complete_before where applicant_id = '99200000-0000-4000-8000-0000000000a1')
  and public.internal_employment_answers_complete('99200000-0000-4000-8000-0000000000a1')
  and public.internal_staff_section_keys('tax') = array['tax_id', 'tax_id_provided_to_other_employer']);

\echo STAGE 1 PASSED
