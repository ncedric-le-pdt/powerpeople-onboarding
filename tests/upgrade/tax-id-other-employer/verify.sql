-- Runs AFTER 20261105090000_tax_id_provided_to_other_employer.sql and 20261105100000_form_catalog_2026_11_05_v4.sql
-- were applied to the seeded pre-migration database.
\set ON_ERROR_STOP on

create or replace function upgrade_check.expect(p_name text, p_ok boolean) returns void language plpgsql as $$
begin
  if p_ok is not true then raise exception 'UPGRADE CHECK FAILED: %', p_name; end if;
  raise notice 'PASS: %', p_name;
end $$;

-- 1) existing rows survive unchanged; the new column is NULL everywhere (nothing backfilled, nothing Nein)
select upgrade_check.expect('profile rows survive unchanged and the new answer is NULL (not false) for every existing row',
  (select count(*) = 2 from upgrade_check.rows_before where tbl = 'profiles')
  and not exists (
    select 1 from upgrade_check.rows_before b join public.applicant_profiles p on p.applicant_id::text = b.k
    where b.tbl = 'profiles' and (to_jsonb(p) - 'tax_id_provided_to_other_employer') is distinct from b.j)
  and not exists (select 1 from public.applicant_profiles where tax_id_provided_to_other_employer is not null)
  and (select data_type = 'boolean' and is_nullable = 'YES' and column_default is null
         from information_schema.columns
        where table_schema = 'public' and table_name = 'applicant_profiles' and column_name = 'tax_id_provided_to_other_employer'));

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
  and (select (f.catalog #> '{sections}') @> '[{"id":"bank_tax"}]'::jsonb from public.onboarding_form_versions f where f.form_version = '2026-11-05-v4')
  and (select (s.value -> 'fields' -> (select (o.ord - 1 + 1)::int from jsonb_array_elements(s.value -> 'fields') with ordinality o(v, ord) where o.v ->> 'id' = 'bank.tax_id') ->> 'id') = 'bank.tax_id_other_employer'
         from public.onboarding_form_versions f, jsonb_array_elements(f.catalog -> 'sections') s(value)
        where f.form_version = '2026-11-05-v4' and s.value ->> 'id' = 'bank_tax')
  and (select count(*) = 1 from public.onboarding_form_versions where legacy_bound));

-- 3) exactly the intended functions changed; no other function was touched or dropped
select upgrade_check.expect('exactly the intended functions changed (nothing else, nothing dropped)',
  (select count(*) > 100 from upgrade_check.defs_before)
  and (
    select coalesce(array_agg(distinct b.name order by b.name), '{}')
    from upgrade_check.defs_before b
    left join pg_proc p on p.pronamespace = 'public'::regnamespace and p.proname = b.name
      and pg_get_function_identity_arguments(p.oid) = b.args
    where p.oid is null or md5(pg_get_functiondef(p.oid)) <> b.def_md5
  ) = array['internal_staff_section_keys', 'internal_submit_applicant_onboarding', 'lohn_get_applicant_profile',
            'office_get_applicant_detail_v2', 'staff_update_applicant_profile', 'update_bank_details']);

select upgrade_check.expect('every function that gained a signature has exactly ONE overload left (no stale copy bypassing the rules)',
  (select count(*) = 1 from pg_proc where pronamespace = 'public'::regnamespace and proname = 'update_bank_details')
  and (select count(*) = 1 from pg_proc where pronamespace = 'public'::regnamespace and proname = 'office_get_applicant_detail_v2')
  and (select count(*) = 1 from pg_proc where pronamespace = 'public'::regnamespace and proname = 'lohn_get_applicant_profile')
  and (select count(*) = 1 from pg_proc where pronamespace = 'public'::regnamespace and proname = 'staff_update_applicant_profile')
  and (select pronargs = 11 from pg_proc where pronamespace = 'public'::regnamespace and proname = 'update_bank_details'));

-- 4) privileges
select upgrade_check.expect('column and function privileges: service_role only, nothing for anon/authenticated/public',
  has_column_privilege('service_role', 'public.applicant_profiles', 'tax_id_provided_to_other_employer', 'select')
  and not has_column_privilege('anon', 'public.applicant_profiles', 'tax_id_provided_to_other_employer', 'select')
  and not has_column_privilege('authenticated', 'public.applicant_profiles', 'tax_id_provided_to_other_employer', 'select')
  and not has_column_privilege('service_role', 'public.applicant_profiles', 'tax_id_provided_to_other_employer', 'update')
  and not exists (
    select 1 from pg_proc p
    where p.pronamespace = 'public'::regnamespace
      and p.proname in ('update_bank_details', 'office_get_applicant_detail_v2', 'lohn_get_applicant_profile', 'staff_update_applicant_profile')
      and (has_function_privilege('anon', p.oid, 'execute') or has_function_privilege('authenticated', p.oid, 'execute')
           or not has_function_privilege('service_role', p.oid, 'execute')))
  and not exists (
    select 1 from pg_proc p
    where p.pronamespace = 'public'::regnamespace
      and p.proname in ('internal_submit_applicant_onboarding', 'internal_staff_section_keys')
      and (has_function_privilege('anon', p.oid, 'execute') or has_function_privilege('authenticated', p.oid, 'execute')
           or has_function_privilege('service_role', p.oid, 'execute'))));

-- 5) behaviour on historical data
select upgrade_check.expect('Office still serves the historical submitted applicant: every old column identical, the new one NULL',
  (select to_jsonb(d) - 'tax_id_provided_to_other_employer' = (select j from upgrade_check.detail_before)
     and d.tax_id_provided_to_other_employer is null
     from public.office_get_applicant_detail_v2('99200000-0000-4000-8000-0000000000a2', 'Mannheim') d));

select upgrade_check.expect('a historical submitted applicant replays its submission idempotently (the new gate is not applied to them)',
  public.submit_applicant_onboarding('99200000-0000-4000-8000-0000000000a2', true, true, false, 'test-v1') = '99200000-0000-4000-8000-0000000000a2'::uuid);

do $$
declare
  v_a1 constant uuid := '99200000-0000-4000-8000-0000000000a1';
  v_answer boolean;
begin
  -- 1. an old-style call (no answer, as an older application build makes it): NULL stays NULL, never Nein
  perform public.update_bank_details(v_a1, 'Upg Eins', 'DE89370400440532013000', '86095742719', null);
  select tax_id_provided_to_other_employer into v_answer from public.applicant_profiles where applicant_id = v_a1;
  perform upgrade_check.expect('update_bank_details without the answer leaves an unanswered question NULL (never Nein)', v_answer is null);

  -- 2. an explicit Nein is stored as false
  perform public.update_bank_details(v_a1, 'Upg Eins', 'DE89370400440532013000', '86095742719', null,
    null, null, null, null, null, false);
  select tax_id_provided_to_other_employer into v_answer from public.applicant_profiles where applicant_id = v_a1;
  perform upgrade_check.expect('an explicit Nein is stored as false', v_answer is false);

  -- 3. a later call without the answer keeps the stored one
  perform public.update_bank_details(v_a1, 'Upg Eins', 'DE89370400440532013000', '86095742719', null);
  select tax_id_provided_to_other_employer into v_answer from public.applicant_profiles where applicant_id = v_a1;
  perform upgrade_check.expect('a later call without the answer keeps the stored Nein', v_answer is false);

  -- 4. Ja
  perform public.update_bank_details(v_a1, 'Upg Eins', 'DE89370400440532013000', '86095742719', null,
    null, null, null, null, null, true);
  select tax_id_provided_to_other_employer into v_answer from public.applicant_profiles where applicant_id = v_a1;
  perform upgrade_check.expect('an explicit Ja is stored as true', v_answer is true);
end $$;

select upgrade_check.expect('the staff-edit tax section now has exactly the two keys',
  public.internal_staff_section_keys('tax') = array['tax_id', 'tax_id_provided_to_other_employer']);

\echo ALL UPGRADE CHECKS PASSED
