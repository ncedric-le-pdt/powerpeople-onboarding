-- STAGE 2: runs after 20261105110000_questionnaire_submit_gates.sql (gate activation).
\set ON_ERROR_STOP on

select upgrade_check.expect('exactly the two gate functions changed in addition to stage 1',
  (
    select coalesce(array_agg(distinct b.name order by b.name), '{}')
    from upgrade_check.defs_before b
    left join pg_proc p on p.pronamespace = 'public'::regnamespace and p.proname = b.name
      and pg_get_function_identity_arguments(p.oid) = b.args
    where p.oid is null or md5(pg_get_functiondef(p.oid)) <> b.def_md5
  ) = array['internal_employment_answers_complete', 'internal_staff_section_keys', 'internal_submit_applicant_onboarding',
            'lohn_get_applicant_profile', 'office_get_applicant_detail_v2', 'staff_update_applicant_profile',
            'update_bank_details', 'update_employment', 'update_employment_v2']);

select upgrade_check.expect('gate functions keep their ACLs (no grant to anon/authenticated/service_role)',
  not exists (
    select 1 from pg_proc p
    where p.pronamespace = 'public'::regnamespace
      and p.proname in ('internal_submit_applicant_onboarding', 'internal_employment_answers_complete')
      and (has_function_privilege('anon', p.oid, 'execute') or has_function_privilege('authenticated', p.oid, 'execute')
           or has_function_privilege('service_role', p.oid, 'execute'))));

select upgrade_check.expect('reconfirmation: an unconfirmed old Ja is now incomplete; Nein is unaffected',
  (select complete from upgrade_check.complete_before where applicant_id = '99200000-0000-4000-8000-0000000000a1')
  and not public.internal_employment_answers_complete('99200000-0000-4000-8000-0000000000a1')
  and (select complete from upgrade_check.complete_before where applicant_id = '99200000-0000-4000-8000-0000000000a4')
  and public.internal_employment_answers_complete('99200000-0000-4000-8000-0000000000a4'));

do $$
declare
  v_a1 constant uuid := '99200000-0000-4000-8000-0000000000a1';
begin
  perform upgrade_check.expect('before the answer: the unconfirmed old Ja is incomplete', not public.internal_employment_answers_complete(v_a1));
  perform public.update_employment_v2(
    p_applicant_id => v_a1, p_current_status => 'job_seeking', p_other_current_status => null,
    p_desired_start_date => null, p_has_secondary_employment => true,
    p_secondary_employment_type => 'mini_job'::public.secondary_employment_type_enum, p_secondary_employment_other => null,
    p_apprenticeship_company_name => null, p_current_employer_name => null, p_current_employment_type => null,
    p_had_temp_agency_employment_18m => false, p_prior_agency_employer_name => null, p_prior_agency_from => null,
    p_prior_agency_to => null, p_prior_agency_client_name => null, p_had_short_term_employment_this_year => false,
    p_short_term_employment_days => null, p_short_term_employment_year => extract(year from public.internal_berlin_today())::int,
    p_secondary_employer_name => 'Nebenjob GmbH', p_secondary_question_confirmed => true);
  perform upgrade_check.expect('reconfirmation: once the revised question is answered the same Ja is complete', public.internal_employment_answers_complete(v_a1));
end $$;

select upgrade_check.expect('historical submitted applicants (old Ja unconfirmed, tax answer NULL) replay their submission idempotently and are unchanged',
  public.submit_applicant_onboarding('99200000-0000-4000-8000-0000000000a2', true, true, false, 'test-v1') = '99200000-0000-4000-8000-0000000000a2'::uuid
  and public.submit_applicant_onboarding('99200000-0000-4000-8000-0000000000a3', true, true, false, 'test-v1') = '99200000-0000-4000-8000-0000000000a3'::uuid
  and (select secondary_employment_confirmed_at is null and has_secondary_employment is true and tax_id_provided_to_other_employer is null
         from public.applicant_profiles where applicant_id = '99200000-0000-4000-8000-0000000000a3')
  and (select status = 'submitted' from public.applicants where id = '99200000-0000-4000-8000-0000000000a3'));

select upgrade_check.expect('the tax gate is active in internal_submit_applicant_onboarding (behaviour is covered by tests/integration/database/tax-id-other-employer.test.ts)',
  (select true from (
     select 1 where exists (
       select 1 from pg_proc p where p.proname = 'internal_submit_applicant_onboarding' and p.pronamespace = 'public'::regnamespace
         and p.prosrc like '%tax_id_other_employer_missing%')) g));

\echo ALL UPGRADE CHECKS PASSED
