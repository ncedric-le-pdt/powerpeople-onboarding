-- Runs AFTER 20261025100000_bank_identification.sql was applied to the seeded pre-migration database.
\set ON_ERROR_STOP on

create or replace function upgrade_check.expect(p_name text, p_ok boolean) returns void language plpgsql as $$
begin
  if p_ok is not true then raise exception 'UPGRADE CHECK FAILED: %', p_name; end if;
  raise notice 'PASS: %', p_name;
end $$;

-- 1) existing rows: unchanged, except that profiles gained seven NULL columns; no backfill
select upgrade_check.expect('applicants, workflow and documents unchanged',
  not exists (select 1 from upgrade_check.rows_before b join public.applicants t on t.id::text = b.k where b.tbl = 'applicants' and to_jsonb(t) is distinct from b.j)
  and not exists (select 1 from upgrade_check.rows_before b join public.applicant_office_workflow t on t.applicant_id::text = b.k where b.tbl = 'workflow' and to_jsonb(t) is distinct from b.j)
  and not exists (select 1 from upgrade_check.rows_before b join public.applicant_documents t on t.id::text = b.k where b.tbl = 'documents' and to_jsonb(t) is distinct from b.j));

select upgrade_check.expect('profiles: every old column identical, the seven new columns NULL (nothing backfilled)',
  (select count(*) = 4 from upgrade_check.rows_before where tbl = 'profiles')
  and not exists (
    select 1 from upgrade_check.rows_before b join public.applicant_profiles t on t.applicant_id::text = b.k
    where b.tbl = 'profiles'
      and (to_jsonb(t) - array['bank_code','bank_name','bic','bank_lookup_status','bank_lookup_source','bank_directory_version','bank_identified_at']) is distinct from b.j)
  and not exists (
    select 1 from public.applicant_profiles t join upgrade_check.ids i on t.applicant_id in (i.app1, i.app2, i.app3, i.app4)
    where t.bank_code is not null or t.bank_name is not null or t.bic is not null or t.bank_lookup_status is not null
       or t.bank_lookup_source is not null or t.bank_directory_version is not null or t.bank_identified_at is not null));

-- 2) functions: only update_bank_details was replaced; everything else keeps flags, owner and privileges
select upgrade_check.expect('no pre-existing function was dropped except the two replaced signatures (update_bank_details, staff_update_applicant_profile)',
  not exists (select 1 from upgrade_check.functions_before b where to_regprocedure(b.sig) is null
              and b.sig not in ('update_bank_details(uuid,text,text,text,text)',
                                'staff_update_applicant_profile(uuid,text,uuid,text,jsonb,timestamp with time zone)')));
select upgrade_check.expect('staff_update_applicant_profile: the 6-argument signature is replaced by the 11-argument one (old callers keep working through defaults)',
  to_regprocedure('public.staff_update_applicant_profile(uuid,text,uuid,text,jsonb,timestamptz)') is null
  and to_regprocedure('public.staff_update_applicant_profile(uuid,text,uuid,text,jsonb,timestamptz,text,text,text,text,text)') is not null);
select upgrade_check.expect('update_bank_details: the 5-argument signature is replaced by the 10-argument one',
  to_regprocedure('public.update_bank_details(uuid,text,text,text,text)') is null
  and to_regprocedure('public.update_bank_details(uuid,text,text,text,text,text,text,text,text,text)') is not null);
select upgrade_check.expect('every other function keeps its SECURITY DEFINER flag, search_path, owner and privileges',
  not exists (
    select 1 from upgrade_check.functions_before b
    join pg_proc p on p.oid::regprocedure::text = b.sig
    cross join lateral (
      select coalesce(string_agg(distinct (case when a.grantee = 0 then 'PUBLIC' else a.grantee::regrole::text end) || ':' || a.privilege_type, ',' order by (case when a.grantee = 0 then 'PUBLIC' else a.grantee::regrole::text end) || ':' || a.privilege_type), '') as acl
      from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
    ) now_acl
    where p.prosecdef is distinct from b.prosecdef or p.proconfig::text is distinct from b.cfg
       or pg_get_userbyid(p.proowner) is distinct from b.owner or now_acl.acl is distinct from b.acl));
select upgrade_check.expect('exactly seven functions are new: the two replaced signatures, set_bank_identification, office_get_applicant_bank, lohn_get_applicant_bank and the two internal binding functions',
  (select count(*) from pg_proc p where p.pronamespace = 'public'::regnamespace and not exists (select 1 from upgrade_check.functions_before b where b.sig = p.oid::regprocedure::text)) = 7);
select upgrade_check.expect('the new or replaced client-callable functions are SECURITY DEFINER, search_path empty, service_role only',
  (select count(*) = 5 and bool_and(p.prosecdef and p.proconfig = array['search_path=""'] and has_function_privilege('service_role', p.oid, 'EXECUTE')
     and not has_function_privilege('anon', p.oid, 'EXECUTE') and not has_function_privilege('authenticated', p.oid, 'EXECUTE')
     and not exists (select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where a.grantee = 0))
   from pg_proc p where p.pronamespace = 'public'::regnamespace
     and p.proname in ('update_bank_details', 'staff_update_applicant_profile', 'set_bank_identification', 'office_get_applicant_bank', 'lohn_get_applicant_bank')));
select upgrade_check.expect('the internal binding functions are not callable by clients',
  (select count(*) = 2 and bool_and(not has_function_privilege('anon', p.oid, 'EXECUTE') and not has_function_privilege('authenticated', p.oid, 'EXECUTE'))
   from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname in ('internal_applicant_profiles_bank_binding', 'internal_bank_identification_describes_iban')));

-- 3) constraints and trigger are in place and validated
select upgrade_check.expect('seven new columns, all constraints validated, the binding trigger exists',
  (select count(*) = 7 from information_schema.columns where table_schema = 'public' and table_name = 'applicant_profiles'
     and column_name in ('bank_code','bank_name','bic','bank_lookup_status','bank_lookup_source','bank_directory_version','bank_identified_at'))
  and (select count(*) = 7 from pg_constraint where conrelid = 'public.applicant_profiles'::regclass and convalidated and (conname like 'applicant_profiles_bank_%' or conname = 'applicant_profiles_bic_check'))
  and exists (select 1 from pg_trigger where tgrelid = 'public.applicant_profiles'::regclass and tgname = 'applicant_profiles_bank_identification_binding' and not tgisinternal));

-- 4) behavior on the pre-existing data
do $$
declare
  v_ids upgrade_check.ids%rowtype;
  v_status text;
  v_count int;
begin
  select * into v_ids from upgrade_check.ids;

  -- legacy rows are readable through the new Office RPC and report "never determined"
  select count(*) into v_count from public.office_get_applicant_bank(v_ids.app4, 'Mannheim') where bank_lookup_status is null and bank_name is null;
  perform upgrade_check.expect('legacy row (submitted applicant) is readable through office_get_applicant_bank as never determined', v_count = 1);

  -- an old-style caller (the five original named arguments) still works and stores no identification
  perform public.update_bank_details(p_applicant_id => v_ids.app1, p_account_holder => 'Max Mustermann',
    p_iban => 'DE89370400440532013000', p_tax_id => null, p_social_security_number => null);
  perform upgrade_check.expect('old-style update_bank_details call works and stores no identification',
    (select bank_lookup_status is null and iban = 'DE89370400440532013000' from public.applicant_profiles where applicant_id = v_ids.app1));

  -- the new call stores an identification bound to the IBAN
  perform public.update_bank_details(v_ids.app1, 'Max Mustermann', 'DE89370400440532013000', null, null,
    '37040044', 'Commerzbank', 'COBADEFFXXX', 'identified', '2026-09-07');
  perform upgrade_check.expect('identification is stored with the IBAN',
    (select bank_name = 'Commerzbank' and bic = 'COBADEFFXXX' and bank_lookup_source = 'bundesbank_blz' and bank_identified_at is not null
       from public.applicant_profiles where applicant_id = v_ids.app1));

  -- another bank's IBAN clears it in the same statement
  update public.applicant_profiles set iban = 'DE02120300000000202051' where applicant_id = v_ids.app1;
  perform upgrade_check.expect('changing the IBAN to another bank clears the identification',
    (select bank_lookup_status is null and bank_name is null from public.applicant_profiles where applicant_id = v_ids.app1));

  -- late identification for the wrong IBAN is refused silently; the right one is stored
  select public.set_bank_identification(v_ids.app1, '37040044', 'Commerzbank', 'COBADEFFXXX', 'identified', '2026-09-07') into v_status;
  perform upgrade_check.expect('set_bank_identification persists nothing for a different IBAN', v_status is null);
  select public.set_bank_identification(v_ids.app1, '12030000', 'Deutsche Kreditbank Berlin', 'BYLADEM1001', 'identified', '2026-09-07') into v_status;
  perform upgrade_check.expect('set_bank_identification stores the matching identification', v_status = 'identified');

  -- foreign IBAN draft keeps working
  perform public.update_bank_details(v_ids.app2, 'Max Mustermann', 'GB29NWBK60161331926819', null, null,
    null, null, null, 'not_applicable', '2026-09-07');
  perform upgrade_check.expect('a foreign IBAN is stored as not_applicable with no bank data',
    (select bank_lookup_status = 'not_applicable' and bank_name is null and bank_code is null from public.applicant_profiles where applicant_id = v_ids.app2));

  -- the BANK-01 rules and the applicant lifecycle rules are untouched
  begin
    perform public.update_bank_details(v_ids.app1, '   ', 'DE89370400440532013000', null, null);
    raise exception 'UPGRADE CHECK FAILED: a blank account holder was accepted';
  exception when sqlstate 'P0004' then
    perform upgrade_check.expect('BANK-01: a blank account holder is still refused (P0004)', true);
  end;
  begin
    perform public.update_bank_details(v_ids.app4, 'Max Mustermann', 'DE02120300000000202051', null, null);
    raise exception 'UPGRADE CHECK FAILED: a submitted applicant could change the bank details';
  exception when sqlstate 'P0003' then
    perform upgrade_check.expect('a submitted applicant is still locked (P0003)', true);
  end;
end $$;

select 'ALL UPGRADE CHECKS PASSED' as result;
