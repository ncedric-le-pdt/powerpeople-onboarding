-- Runs AFTER the four EIN-01C migrations (20261027090000, 20261027091000, 20261027092000,
-- 20261028090000) were applied to the seeded pre-migration database.
\set ON_ERROR_STOP on

create or replace function upgrade_check.expect(p_name text, p_ok boolean) returns void language plpgsql as $$
begin
  if p_ok is not true then raise exception 'UPGRADE CHECK FAILED: %', p_name; end if;
  raise notice 'PASS: %', p_name;
end $$;

-- 1) existing rows: unchanged, except that profiles gained one NULL column; nothing is backfilled
select upgrade_check.expect('applicants, workflow, EIN-01B snapshots, access events and catalog v1 are byte-for-byte unchanged',
  (select count(*) from upgrade_check.rows_before where tbl in ('submissions', 'access_events', 'form_versions')) >= 2 + 5
  and not exists (select 1 from upgrade_check.rows_before b join public.applicants t on t.id::text = b.k where b.tbl = 'applicants' and to_jsonb(t) is distinct from b.j)
  and not exists (select 1 from upgrade_check.rows_before b join public.applicant_office_workflow t on t.applicant_id::text = b.k where b.tbl = 'workflow' and to_jsonb(t) is distinct from b.j)
  and not exists (select 1 from upgrade_check.rows_before b join public.applicant_submissions t on t.applicant_id::text = b.k where b.tbl = 'submissions' and to_jsonb(t) is distinct from b.j)
  and not exists (select 1 from upgrade_check.rows_before b join public.applicant_access_events t on t.id::text = b.k where b.tbl = 'access_events' and to_jsonb(t) is distinct from b.j)
  and not exists (select 1 from upgrade_check.rows_before b join public.onboarding_form_versions t on t.form_version = b.k where b.tbl = 'form_versions' and to_jsonb(t) is distinct from b.j)
  and (select count(*) from public.applicant_submissions s join upgrade_check.ids i on s.applicant_id in (i.app4, i.app5)) = 2);

select upgrade_check.expect('profiles: every old column identical, the new origin column NULL everywhere (a stored identification is not retro-labelled)',
  (select count(*) = 5 from upgrade_check.rows_before where tbl = 'profiles')
  and not exists (
    select 1 from upgrade_check.rows_before b join public.applicant_profiles t on t.applicant_id::text = b.k
    where b.tbl = 'profiles' and (to_jsonb(t) - 'bank_identification_origin') is distinct from b.j)
  and not exists (select 1 from public.applicant_profiles t join upgrade_check.ids i on t.applicant_id in (i.app1, i.app2, i.app3, i.app4, i.app5) where t.bank_identification_origin is not null));

-- 2) functions
select upgrade_check.expect('no function was dropped except the one replaced signature: the 8-argument submit_applicant_onboarding_v2 became the 10-argument one (it has no caller but the EIN-01C application)',
  not exists (select 1 from upgrade_check.functions_before b where to_regprocedure(b.sig) is null
              and b.sig <> 'submit_applicant_onboarding_v2(uuid,boolean,boolean,boolean,text,text,text,uuid)')
  and to_regprocedure('public.submit_applicant_onboarding_v2(uuid,boolean,boolean,boolean,text,text,text,uuid)') is null
  and to_regprocedure('public.submit_applicant_onboarding_v2(uuid,boolean,boolean,boolean,text,text,text,uuid,text,text)') is not null);
select upgrade_check.expect('every pre-existing function keeps its SECURITY DEFINER flag, search_path, owner and privileges',
  not exists (
    select 1 from upgrade_check.functions_before b
    join pg_proc p on p.oid::regprocedure::text = b.sig
    cross join lateral (
      select coalesce(string_agg(distinct (case when a.grantee = 0 then 'PUBLIC' else a.grantee::regrole::text end) || ':' || a.privilege_type, ',' order by (case when a.grantee = 0 then 'PUBLIC' else a.grantee::regrole::text end) || ':' || a.privilege_type), '') as acl
      from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
    ) now_acl
    where p.prosecdef is distinct from b.prosecdef or p.proconfig::text is distinct from b.cfg
       or pg_get_userbyid(p.proowner) is distinct from b.owner or now_acl.acl is distinct from b.acl));
select upgrade_check.expect('exactly three signatures are new: derive_missing_bank_identification and the 10-argument v2 are SECURITY DEFINER, search_path empty, service_role only; internal_review_fingerprint is callable by nobody',
  (select count(*) = 3
      and bool_and(case p.proname
            when 'internal_review_fingerprint' then
              not has_function_privilege('service_role', p.oid, 'EXECUTE') and not has_function_privilege('anon', p.oid, 'EXECUTE')
              and not has_function_privilege('authenticated', p.oid, 'EXECUTE')
            else
              p.prosecdef and p.proconfig = array['search_path=""'] and has_function_privilege('service_role', p.oid, 'EXECUTE')
              and not has_function_privilege('anon', p.oid, 'EXECUTE') and not has_function_privilege('authenticated', p.oid, 'EXECUTE')
              and not exists (select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where a.grantee = 0)
          end)
      and array_agg(p.proname::text order by p.proname) = array['derive_missing_bank_identification', 'internal_review_fingerprint', 'submit_applicant_onboarding_v2']
   from pg_proc p where p.pronamespace = 'public'::regnamespace
     and not exists (select 1 from upgrade_check.functions_before b where b.sig = p.oid::regprocedure::text)));
select upgrade_check.expect('the snapshot builder stays unreachable for every client role',
  (select not has_function_privilege('service_role', p.oid, 'EXECUTE') and not has_function_privilege('anon', p.oid, 'EXECUTE')
          and not has_function_privilege('authenticated', p.oid, 'EXECUTE')
   from pg_proc p where p.proname = 'internal_build_submission_snapshot' and p.pronamespace = 'public'::regnamespace));

-- 3) constraints and trigger
select upgrade_check.expect('the origin column and both constraints exist and are validated; the binding trigger watches the origin',
  exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'applicant_profiles' and column_name = 'bank_identification_origin')
  and (select count(*) = 2 from pg_constraint where conrelid = 'public.applicant_profiles'::regclass and convalidated
         and conname in ('applicant_profiles_bank_identification_origin_check', 'applicant_profiles_bank_origin_needs_identification'))
  and exists (select 1 from pg_trigger t where t.tgrelid = 'public.applicant_profiles'::regclass and t.tgname = 'applicant_profiles_bank_identification_binding'
              and not t.tgisinternal and pg_get_triggerdef(t.oid) like '%bank_identification_origin%'));
select upgrade_check.expect('catalog v2 is registered next to v1; only v1 is bound to legacy callers',
  (select array_agg(form_version || ':' || legacy_bound order by form_version) from public.onboarding_form_versions)
  = array['2026-10-26-v1:true', '2026-10-26-v2:false']);

-- 4) behavior on the pre-existing data
do $$
declare
  v_ids upgrade_check.ids%rowtype;
  v_hash2 text;
  v_status text;
  v_count int;
  v_snapshot jsonb;
  v_before text;
  v_hint text;
begin
  select * into v_ids from upgrade_check.ids;
  select catalog_jcs_sha256 into v_hash2 from public.onboarding_form_versions where form_version = '2026-10-26-v2';

  -- an old-style (five-argument) bank save still works and stores no identification, so no origin
  perform public.update_bank_details(v_ids.app3, 'Max Mustermann', 'DE89370400440532013000', null, null);
  perform upgrade_check.expect('old-style five-argument update_bank_details still works and records neither identification nor origin',
    exists (select 1 from public.applicant_profiles where applicant_id = v_ids.app3 and bank_lookup_status is null and bank_identification_origin is null));

  -- the bank step with an identification records the origin
  perform public.update_bank_details(v_ids.app3, 'Max Mustermann', 'DE89370400440532013000', null, null,
    '37040044', 'Commerzbank', 'COBADEFFXXX', 'identified', '2026-09-07');
  perform upgrade_check.expect('the bank step records origin applicant_step together with the identification',
    exists (select 1 from public.applicant_profiles where applicant_id = v_ids.app3 and bank_identification_origin = 'applicant_step'));

  -- a draft saved before BANK-02 (app1) gets its missing identification derived, once
  select public.derive_missing_bank_identification(v_ids.app1, '37040044', 'Commerzbank', 'COBADEFFXXX', 'identified', '2026-09-07') into v_status;
  perform upgrade_check.expect('derive_missing_bank_identification fills the pre-BANK-02 draft with origin derived_at_submission',
    v_status = 'identified'
    and exists (select 1 from public.applicant_profiles where applicant_id = v_ids.app1 and bank_identification_origin = 'derived_at_submission'));
  select public.derive_missing_bank_identification(v_ids.app1, '37040044', 'Anders', 'XXXXDEFFXXX', 'identified', '2099-01-01') into v_status;
  perform upgrade_check.expect('a second derivation never replaces it',
    exists (select 1 from public.applicant_profiles where applicant_id = v_ids.app1 and bank_name = 'Commerzbank' and bank_directory_version = '2026-09-07'));
  select public.derive_missing_bank_identification(v_ids.app2, '37040044', 'Anders', 'XXXXDEFFXXX', 'identified', '2099-01-01') into v_status;
  perform upgrade_check.expect('a stored (pre-existing) identification is never replaced either',
    exists (select 1 from public.applicant_profiles where applicant_id = v_ids.app2 and bank_name = 'Commerzbank' and bank_identification_origin is null));

  -- strict v2 submission of the derived draft: bank facts and provenance in the snapshot
  perform public.submit_applicant_onboarding_v2(v_ids.app1, true, true, false, '2026-09-04-v1', '2026-10-26-v2', v_hash2, v_ids.r1);
  select s.snapshot into v_snapshot from public.applicant_submissions s where s.applicant_id = v_ids.app1;
  perform upgrade_check.expect('v2 snapshot of the derived draft: bank, BIC and origin derived_at_submission are recorded',
    v_snapshot ->> 'form_version' = '2026-10-26-v2'
    and exists (select 1 from jsonb_path_query(v_snapshot, '$.sections[*].fields[*] ? (@.id == "bank.bank_name")') f where f ->> 'value' = 'Commerzbank')
    and exists (select 1 from jsonb_path_query(v_snapshot, '$.sections[*].fields[*] ? (@.id == "bank.identification_origin")') f where f ->> 'value' = 'derived_at_submission'));

  -- the reviewed-bank guard on pre-existing data: a page that showed other information is refused,
  -- nothing is written, and the page that shows what is stored submits
  begin
    perform public.submit_applicant_onboarding_v2(v_ids.app2, true, true, false, '2026-09-04-v1', '2026-10-26-v2', v_hash2,
      (select resume_token_id from public.applicants where id = v_ids.app2),
      repeat('0', 64), repeat('1', 64));
    raise exception 'UPGRADE CHECK FAILED: a stale review was accepted';
  exception when sqlstate 'P0003' then
    get stacked diagnostics v_hint = pg_exception_hint;
    perform upgrade_check.expect('a stale Review page is refused with review_outdated and nothing is written',
      v_hint = 'review_outdated'
      and not exists (select 1 from public.applicant_submissions where applicant_id = v_ids.app2)
      and (select status from public.applicants where id = v_ids.app2) = 'in_progress');
  end;
  -- a pre-existing identification without a recorded origin reads "not recorded" for the origin only
  perform public.submit_applicant_onboarding_v2(v_ids.app2, true, true, false, '2026-09-04-v1', '2026-10-26-v2', v_hash2,
    (select resume_token_id from public.applicants where id = v_ids.app2),
    (select public.internal_review_fingerprint(array[p.account_holder, p.iban]) from public.applicant_profiles p where p.applicant_id = v_ids.app2),
    (select public.internal_review_fingerprint(array[p.bank_lookup_status, p.bank_name, p.bic]) from public.applicant_profiles p where p.applicant_id = v_ids.app2));
  select s.snapshot into v_snapshot from public.applicant_submissions s where s.applicant_id = v_ids.app2;
  perform upgrade_check.expect('v2 snapshot of a pre-existing identification: bank facts are copied, the origin is explicitly not recorded',
    exists (select 1 from jsonb_path_query(v_snapshot, '$.sections[*].fields[*] ? (@.id == "bank.bank_name")') f where f ->> 'value' = 'Commerzbank')
    and exists (select 1 from jsonb_path_query(v_snapshot, '$.sections[*].fields[*] ? (@.id == "bank.identification_origin")') f
                where f ->> 'status' = 'not_answered' and f ->> 'empty_label' = 'nicht erfasst'));

  -- the old five-argument entry point still works on the migrated database (v1 evidence, labelled legacy);
  -- app3 was a bare draft: complete it through the real RPCs first
  perform public.update_personal_data(v_ids.app3, 'Upg', 'Evidence', date '1990-05-15', 'Berlin', 'Deutschland', 'Deutschland', 'Männlich', 'Herr', 'Ledig', 'Mannheim');
  perform public.update_address(v_ids.app3, 'Musterstraße', '12a', null, '10115', 'Berlin', 'Deutschland', '+49 151 23456789');
  perform public.update_employment_v2(v_ids.app3, 'employed', null, null, false, null, null, null, 'Beispiel GmbH', 'full_time',
    false, null, null, null, null, false, null, extract(year from now())::integer, null);
  perform public.update_additional_info(v_ids.app3, 'gesetzlich', 'self', 'AOK', null, null);
  perform public.submit_applicant_onboarding(v_ids.app3, true, true, false, '2026-09-04-v1');
  perform upgrade_check.expect('five-argument submission still works: catalog v1, legacy_unconfirmed, no bank facts',
    exists (select 1 from public.applicant_submissions where applicant_id = v_ids.app3 and form_version = '2026-10-26-v1'
            and evidence_level = 'legacy_unconfirmed' and position('bank.bank_name' in snapshot_canonical) = 0));

  -- an already submitted applicant is never re-snapshotted, whatever version is named
  select snapshot_sha256 into v_before from public.applicant_submissions where applicant_id = v_ids.app4;
  perform public.submit_applicant_onboarding_v2(v_ids.app4, true, true, false, '2026-09-04-v1', '2026-10-26-v2', v_hash2, gen_random_uuid());
  select count(*) into v_count from public.applicant_submissions where applicant_id = v_ids.app4;
  perform upgrade_check.expect('a replay for an already submitted applicant changes nothing',
    v_count = 1 and (select snapshot_sha256 from public.applicant_submissions where applicant_id = v_ids.app4) = v_before);

  -- historical evidence is never recomputed or labelled afterwards
  perform upgrade_check.expect('EIN-01B snapshots of app4 and app5 are untouched and carry no bank facts',
    not exists (select 1 from public.applicant_submissions s join upgrade_check.ids i on s.applicant_id in (i.app4, i.app5)
                where s.form_version <> '2026-10-26-v1' or position('bank.bank_name' in s.snapshot_canonical) > 0));
end $$;

select 'ALL UPGRADE CHECKS PASSED' as result;
