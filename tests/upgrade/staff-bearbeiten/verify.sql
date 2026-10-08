-- Runs AFTER the migration was applied to the seeded pre-migration database.
\set ON_ERROR_STOP on

create or replace function upgrade_check.expect(p_name text, p_ok boolean) returns void language plpgsql as $$
begin
  if p_ok is not true then raise exception 'UPGRADE CHECK FAILED: %', p_name; end if;
  raise notice 'PASS: %', p_name;
end $$;

-- 1) the migration wrote nothing: every seeded row is byte-for-byte unchanged
select upgrade_check.expect('applicants unchanged', not exists (select 1 from upgrade_check.rows_before b join public.applicants t on t.id::text = b.k where b.tbl = 'applicants' and to_jsonb(t) is distinct from b.j) and (select count(*) = 3 from upgrade_check.rows_before where tbl = 'applicants'));
select upgrade_check.expect('profiles unchanged (no data rewrite, no backfill)', not exists (select 1 from upgrade_check.rows_before b join public.applicant_profiles t on t.applicant_id::text = b.k where b.tbl = 'profiles' and to_jsonb(t) is distinct from b.j) and (select count(*) = 3 from upgrade_check.rows_before where tbl = 'profiles'));
select upgrade_check.expect('workflow rows unchanged (no status change)', not exists (select 1 from upgrade_check.rows_before b join public.applicant_office_workflow t on t.applicant_id::text = b.k where b.tbl = 'workflow' and to_jsonb(t) is distinct from b.j) and (select count(*) = 2 from upgrade_check.rows_before where tbl = 'workflow'));
select upgrade_check.expect('workflow history unchanged', (select count(*) from public.applicant_workflow_events e join upgrade_check.ids i on e.applicant_id in (i.app1, i.app2, i.app3)) = (select count(*) from upgrade_check.rows_before where tbl = 'workflow_events'));
select upgrade_check.expect('zvoove links unchanged', not exists (select 1 from upgrade_check.rows_before b join public.zvoove_links t on t.id::text = b.k where b.tbl = 'links' and to_jsonb(t) is distinct from b.j) and (select count(*) = 2 from upgrade_check.rows_before where tbl = 'links'));
select upgrade_check.expect('export attempts unchanged', not exists (select 1 from upgrade_check.rows_before b join public.applicant_zvoove_export_attempts t on t.id::text = b.k where b.tbl = 'attempts' and to_jsonb(t) is distinct from b.j) and (select count(*) = 1 from upgrade_check.rows_before where tbl = 'attempts'));
select upgrade_check.expect('staff accounts unchanged', not exists (select 1 from upgrade_check.rows_before b join public.office_users t on t.id::text = b.k where b.tbl = 'office_users' and to_jsonb(t) is distinct from b.j) and not exists (select 1 from upgrade_check.rows_before b join public.lohn_users t on t.id::text = b.k where b.tbl = 'lohn_users' and to_jsonb(t) is distinct from b.j));

-- 2) no fake history: the new tables start empty
select upgrade_check.expect('no history events or field rows exist after the upgrade (no backfill)',
  (select count(*) = 0 from public.applicant_change_events) and (select count(*) = 0 from public.applicant_change_event_fields));

-- 3) existing functions: none dropped, none changed, none gained any privilege
select upgrade_check.expect('no pre-existing function was dropped', not exists (select 1 from upgrade_check.functions_before b where to_regprocedure(b.sig) is null));
select upgrade_check.expect('every pre-existing function keeps its SECURITY DEFINER flag and search_path',
  not exists (select 1 from upgrade_check.functions_before b join pg_proc p on p.oid::regprocedure::text = b.sig where p.prosecdef is distinct from b.prosecdef or p.proconfig::text is distinct from b.cfg));
select upgrade_check.expect('no pre-existing function gained any privilege',
  not exists (
    select 1 from upgrade_check.functions_before b
    join pg_proc p on p.oid::regprocedure::text = b.sig
    cross join lateral (
      select coalesce(string_agg(distinct (case when a.grantee = 0 then 'PUBLIC' else a.grantee::regrole::text end) || ':' || a.privilege_type, ',' order by (case when a.grantee = 0 then 'PUBLIC' else a.grantee::regrole::text end) || ':' || a.privilege_type), '') as acl
      from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
    ) now_acl
    where now_acl.acl is distinct from b.acl
  ));

-- 4) new objects: exact set, SECURITY DEFINER where intended, locked down
select upgrade_check.expect('the four staff RPCs are SECURITY DEFINER with an empty search_path, service_role only',
  (select count(*) = 4 from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname in (
     'staff_get_applicant_edit_state', 'staff_get_applicant_section', 'staff_list_applicant_changes', 'staff_update_applicant_profile'))
  and not exists (
    select 1 from pg_proc p
    where p.pronamespace = 'public'::regnamespace
      and p.proname in ('staff_get_applicant_edit_state', 'staff_get_applicant_section', 'staff_list_applicant_changes', 'staff_update_applicant_profile')
      and (not p.prosecdef or p.proconfig is distinct from array['search_path=""']
           or has_function_privilege('anon', p.oid, 'execute') or has_function_privilege('authenticated', p.oid, 'execute')
           or has_function_privilege('public', p.oid, 'execute') or not has_function_privilege('service_role', p.oid, 'execute'))
  ));
select upgrade_check.expect('internal helpers have no grants for anybody',
  not exists (
    select 1 from pg_proc p
    where p.pronamespace = 'public'::regnamespace
      and (p.proname like 'internal\_staff\_%' or p.proname in ('internal_is_valid_iban', 'internal_is_valid_tax_id', 'internal_is_valid_social_security_number', 'internal_mask_last4', 'guard_applicant_change_history_immutable'))
      and (has_function_privilege('anon', p.oid, 'execute') or has_function_privilege('authenticated', p.oid, 'execute')
           or has_function_privilege('public', p.oid, 'execute') or has_function_privilege('service_role', p.oid, 'execute'))
  ));
select upgrade_check.expect('history tables: nothing for anon/authenticated, service_role read-only columns',
  not exists (
    select 1 from (values ('public.applicant_change_events'), ('public.applicant_change_event_fields')) t(n)
    where has_table_privilege('anon', t.n, 'select,insert,update,delete,truncate')
       or has_table_privilege('authenticated', t.n, 'select,insert,update,delete,truncate')
       or has_table_privilege('service_role', t.n, 'insert,update,delete,truncate')
       or has_table_privilege('service_role', t.n, 'select')
       or not has_any_column_privilege('service_role', t.n, 'select')
  ));

-- 5) the applicant-side protection (T6/T7) is unchanged
do $$
declare v_app1 uuid; v_app2 uuid; v_state text;
begin
  select app1, app2 into v_app1, v_app2 from upgrade_check.ids;
  perform public.update_address(v_app1, 'Weiterhin Straße', '1', null, '10115', 'Berlin', 'Deutschland', '+49 151 23456789');
  begin
    perform public.update_address(v_app2, 'Darf nicht', '1', null, '10115', 'Berlin', 'Deutschland', '+49 151 23456789');
    raise exception 'UPGRADE CHECK FAILED: a submitted applicant could still be edited by the applicant writer';
  exception when sqlstate 'P0003' then
    null;
  end;
  raise notice 'PASS: applicant writers still refuse a submitted applicant (P0003) and still serve an in-progress one';
end $$;

-- 6) the new staff functions work on the upgraded data
do $$
declare
  v_ids upgrade_check.ids%rowtype;
  v_version timestamptz; v_outcome text; v_reason text; v_n integer;
begin
  select * into v_ids from upgrade_check.ids;

  -- Office on the submitted, not exported applicant
  select version into v_version from public.staff_get_applicant_edit_state(v_ids.office_user, 'office', v_ids.app2);
  select outcome into v_outcome from public.staff_update_applicant_profile(
    v_ids.office_user, 'office', v_ids.app2, 'address',
    '{"street":"Neue Straße","house_number":"12a","address_addition":null,"postal_code":"10115","city":"Berlin","country":"Deutschland","contact_phone":"+49 151 23456789"}'::jsonb,
    v_version);
  if v_outcome <> 'saved' then raise exception 'UPGRADE CHECK FAILED: office save returned %', v_outcome; end if;
  select count(*) into v_n from public.applicant_change_events where applicant_id = v_ids.app2 and actor_role = 'office';
  if v_n <> 1 then raise exception 'UPGRADE CHECK FAILED: expected one event'; end if;

  -- Office after the handover, in-progress applicant: blocked
  select version into v_version from public.staff_get_applicant_edit_state(v_ids.office_user, 'office', v_ids.app3);
  select outcome, block_reason into v_outcome, v_reason from public.staff_update_applicant_profile(
    v_ids.office_user, 'office', v_ids.app3, 'address',
    '{"street":"Nein","house_number":"12a","address_addition":null,"postal_code":"10115","city":"Berlin","country":"Deutschland","contact_phone":"+49 151 23456789"}'::jsonb,
    v_version);
  if v_outcome <> 'blocked' or v_reason <> 'exported_locked' then raise exception 'UPGRADE CHECK FAILED: office edit of an exported applicant was not blocked'; end if;
  select can_edit, block_reason into v_outcome, v_reason from public.staff_get_applicant_edit_state(v_ids.office_user, 'office', v_ids.app1);
  if v_outcome::boolean or v_reason <> 'not_submitted' then raise exception 'UPGRADE CHECK FAILED: in-progress applicant was editable'; end if;

  -- Lohn on the exported applicant
  select version into v_version from public.staff_get_applicant_edit_state(v_ids.lohn_user, 'lohn', v_ids.app3);
  select outcome into v_outcome from public.staff_update_applicant_profile(
    v_ids.lohn_user, 'lohn', v_ids.app3, 'bank', '{"account_holder":"Max Mustermann","iban":"DE02120300000000202051"}'::jsonb, v_version);
  if v_outcome <> 'saved' then raise exception 'UPGRADE CHECK FAILED: lohn save returned %', v_outcome; end if;

  -- Lohn on a pre-export applicant: not part of the population
  begin
    perform * from public.staff_get_applicant_edit_state(v_ids.lohn_user, 'lohn', v_ids.app2);
    raise exception 'UPGRADE CHECK FAILED: lohn could see a pre-export applicant';
  exception when sqlstate 'P0002' then
    null;
  end;
  raise notice 'PASS: staff functions work on the upgraded data (Office pre-export, Office locked after handover, Lohn after handover, Lohn invisible pre-export)';
end $$;

select upgrade_check.expect('the sensitive IBAN change was stored masked only',
  (select count(*) = 1 from public.applicant_change_event_fields f join public.applicant_change_events e on e.id = f.event_id
   join upgrade_check.ids i on e.applicant_id = i.app3
   where f.field_key = 'iban' and f.redaction = 'masked_last4' and f.previous_value = '"•••• 3000"'::jsonb and f.new_value = '"•••• 2051"'::jsonb));

-- 7) erasure: deleting the applicant removes its history; the history cannot be deleted otherwise
do $$
declare v_app2 uuid; v_n integer;
begin
  select app2 into v_app2 from upgrade_check.ids;
  begin
    delete from public.applicant_change_events where applicant_id = v_app2;
    raise exception 'UPGRADE CHECK FAILED: history was deletable';
  exception when sqlstate 'P0003' then
    null;
  end;
  raise notice 'PASS: history rows cannot be deleted individually';
end $$;

\echo ALL UPGRADE CHECKS PASSED
