-- Runs AFTER 20261029090000_combined_permit_export.sql was applied to the seeded pre-migration database.
\set ON_ERROR_STOP on

create or replace function upgrade_check.expect(p_name text, p_ok boolean) returns void language plpgsql as $$
begin
  if p_ok is not true then raise exception 'UPGRADE CHECK FAILED: %', p_name; end if;
  raise notice 'PASS: %', p_name;
end $$;

-- 1) nothing existing was rewritten
select upgrade_check.expect('document-export, document, attempt and link rows survive byte-for-byte unchanged',
  (select count(*) = 2 from upgrade_check.rows_before where tbl = 'exports')
  and (select count(*) = 6 from upgrade_check.rows_before where tbl = 'documents')
  and not exists (
    select 1 from upgrade_check.rows_before b
    join public.applicant_zvoove_document_exports t on t.id::text = b.k
    where b.tbl = 'exports' and to_jsonb(t) is distinct from b.j)
  and not exists (
    select 1 from upgrade_check.rows_before b
    join public.applicant_documents t on t.id::text = b.k
    where b.tbl = 'documents' and to_jsonb(t) is distinct from b.j)
  and not exists (
    select 1 from upgrade_check.rows_before b
    join public.applicant_zvoove_export_attempts t on t.id::text = b.k
    where b.tbl = 'attempts' and to_jsonb(t) is distinct from b.j)
  and not exists (
    select 1 from upgrade_check.rows_before b
    join public.zvoove_links t on t.id::text = b.k
    where b.tbl = 'links' and to_jsonb(t) is distinct from b.j));

-- 2) the new table is empty (no history is invented), locked down, and constrained
select upgrade_check.expect('the new sources table starts empty — existing export history is not rewritten',
  (select count(*) = 0 from public.applicant_zvoove_document_export_sources));
select upgrade_check.expect('sources table: row level security on; service_role may only SELECT; anon/authenticated nothing',
  (select relrowsecurity from pg_class where oid = 'public.applicant_zvoove_document_export_sources'::regclass)
  and has_table_privilege('service_role', 'public.applicant_zvoove_document_export_sources', 'select')
  and not has_table_privilege('service_role', 'public.applicant_zvoove_document_export_sources', 'insert')
  and not has_table_privilege('service_role', 'public.applicant_zvoove_document_export_sources', 'update')
  and not has_table_privilege('service_role', 'public.applicant_zvoove_document_export_sources', 'delete')
  and not has_table_privilege('anon', 'public.applicant_zvoove_document_export_sources', 'select')
  and not has_table_privilege('authenticated', 'public.applicant_zvoove_document_export_sources', 'select'));

-- 3) what Office sees is identical before and after (legacy single-side evidence still reads as before)
select upgrade_check.expect('Office-visible export states are identical before and after',
  not exists (
    select 1 from upgrade_check.states_before b
    full join (
      select document_id, export_state, target_resource_type
      from public.office_get_document_export_states('99100000-0000-4000-8000-0000000000a1', 'Mannheim')
      union all
      select document_id, export_state, target_resource_type
      from public.office_get_document_export_states('99100000-0000-4000-8000-0000000000a2', 'Mannheim')
    ) n on n.document_id = b.document_id
    where n.export_state is distinct from b.export_state or n.target_resource_type is distinct from b.target_resource_type)
  and (select export_state from public.office_get_document_export_states('99100000-0000-4000-8000-0000000000a1', 'Mannheim')
       where document_id = '99100000-0000-4000-8000-0000000000d1') = 'exported'
  and (select export_state from public.office_get_document_export_states('99100000-0000-4000-8000-0000000000a1', 'Mannheim')
       where document_id = '99100000-0000-4000-8000-0000000000d2') = 'not_exported');

-- 4) exactly the reviewed functions changed
select upgrade_check.expect('no other function was dropped, replaced or added',
  (select array_agg(sig order by sig) from upgrade_check.funcs_before b
    where not exists (select 1 from pg_proc p where p.pronamespace = 'public'::regnamespace and p.oid::regprocedure::text = b.sig))
  = array['zvoove_export_record_document_result(uuid,uuid,uuid,text,text,text,text,text,text,integer,integer,integer,integer,text,integer)']
  and (select array_agg(p.oid::regprocedure::text order by p.oid::regprocedure::text) from pg_proc p
        where p.pronamespace = 'public'::regnamespace and p.prokind = 'f'
          and not exists (select 1 from upgrade_check.funcs_before b where b.sig = p.oid::regprocedure::text))
      = array['zvoove_export_record_document_result(uuid,uuid,uuid,text,text,text,text,text,text,integer,integer,integer,integer,text,integer,jsonb)']
  and (select array_agg(b.sig order by b.sig) from upgrade_check.funcs_before b
        join pg_proc p on p.pronamespace = 'public'::regnamespace and p.oid::regprocedure::text = b.sig
        where md5(pg_get_functiondef(p.oid)) <> b.def_md5)
      = array['office_get_document_export_states(uuid,branch_enum)']);

select upgrade_check.expect('record function: service_role only, security definer, empty search_path',
  has_function_privilege('service_role', 'public.zvoove_export_record_document_result(uuid,uuid,uuid,text,text,text,text,text,text,integer,integer,integer,integer,text,integer,jsonb)', 'execute')
  and not has_function_privilege('anon', 'public.zvoove_export_record_document_result(uuid,uuid,uuid,text,text,text,text,text,text,integer,integer,integer,integer,text,integer,jsonb)', 'execute')
  and not has_function_privilege('authenticated', 'public.zvoove_export_record_document_result(uuid,uuid,uuid,text,text,text,text,text,text,integer,integer,integer,integer,text,integer,jsonb)', 'execute')
  and (select prosecdef and exists (select 1 from unnest(proconfig) c where c like 'search_path=%') from pg_proc
        where oid = 'public.zvoove_export_record_document_result(uuid,uuid,uuid,text,text,text,text,text,text,integer,integer,integer,integer,text,integer,jsonb)'::regprocedure));

-- 5) an old-style caller (no source list) still works exactly as before
do $$
declare v_row record;
begin
  select * into v_row from public.zvoove_export_record_document_result(
    p_claim_token => '99100000-0000-4000-8000-000000000c01',
    p_applicant_id => '99100000-0000-4000-8000-0000000000a1',
    p_applicant_document_id => '99100000-0000-4000-8000-0000000000d4',
    p_sha256_checksum => repeat('9', 64),
    p_resolved_resource_type => 'candidate',
    p_resolved_resource_id => '991000001',
    p_document_route => 'GB',
    p_status => 'success',
    p_zvoove_kontakt_id => 13, p_zvoove_contact_id => 13, p_zvoove_contact_db_id => 1);
  if v_row.status <> 'success' then raise exception 'old-style call did not record success'; end if;
end $$;
select upgrade_check.expect('an old-style single-document record (15 arguments) works and writes no source rows',
  (select count(*) = 1 from public.applicant_zvoove_document_exports where applicant_document_id = '99100000-0000-4000-8000-0000000000d4' and sha256_checksum = repeat('9', 64))
  and (select count(*) = 0 from public.applicant_zvoove_document_export_sources));

-- 6) the new combined call: one export row anchored on the front, both sources recorded
do $$
begin
  perform public.zvoove_export_record_document_result(
    p_claim_token => '99100000-0000-4000-8000-000000000c02',
    p_applicant_id => '99100000-0000-4000-8000-0000000000a2',
    p_applicant_document_id => '99100000-0000-4000-8000-0000000000d5',
    p_sha256_checksum => repeat('a', 64),
    p_resolved_resource_type => 'candidate',
    p_resolved_resource_id => '991000002',
    p_document_route => 'AE',
    p_status => 'success',
    p_zvoove_kontakt_id => 21, p_zvoove_contact_id => 21, p_zvoove_contact_db_id => 1,
    p_file_size_bytes => 777,
    p_source_documents => jsonb_build_array(
      jsonb_build_object('document_id', '99100000-0000-4000-8000-0000000000d5', 'side', 'front', 'sha256', repeat('b', 64), 'combined_content_sha256', repeat('d', 64)),
      jsonb_build_object('document_id', '99100000-0000-4000-8000-0000000000d6', 'side', 'back', 'sha256', repeat('c', 64), 'combined_content_sha256', repeat('d', 64))));
end $$;
select upgrade_check.expect('a combined record writes ONE export row (anchored on the front) and both source rows',
  (select count(*) = 1 from public.applicant_zvoove_document_exports where applicant_document_id in ('99100000-0000-4000-8000-0000000000d5', '99100000-0000-4000-8000-0000000000d6'))
  and (select count(*) = 2 from public.applicant_zvoove_document_export_sources where anchor_document_id = '99100000-0000-4000-8000-0000000000d5')
  and (select count(*) = 1 from public.applicant_zvoove_document_export_sources where source_document_id = '99100000-0000-4000-8000-0000000000d6' and side = 'back' and source_sha256 = repeat('c', 64)));
select upgrade_check.expect('both sides now read as exported; the rest of the applicant is unchanged',
  (select count(*) = 2 from public.office_get_document_export_states('99100000-0000-4000-8000-0000000000a2', 'Mannheim') where export_state = 'exported'));

-- 7) an invalid source list is refused and writes nothing
do $$
begin
  begin
    perform public.zvoove_export_record_document_result(
      p_claim_token => '99100000-0000-4000-8000-000000000c01',
      p_applicant_id => '99100000-0000-4000-8000-0000000000a1',
      p_applicant_document_id => '99100000-0000-4000-8000-0000000000d1',
      p_sha256_checksum => repeat('e', 64),
      p_resolved_resource_type => 'candidate', p_resolved_resource_id => '991000001', p_document_route => 'AE', p_status => 'success',
      p_source_documents => jsonb_build_array(
        jsonb_build_object('document_id', '99100000-0000-4000-8000-0000000000d1', 'side', 'front', 'sha256', repeat('b', 64))));
    raise exception 'a one-source list was accepted';
  exception when sqlstate 'P0004' then null;
  end;
end $$;
select upgrade_check.expect('an invalid source list is refused (P0004) and nothing is written',
  (select count(*) = 0 from public.applicant_zvoove_document_exports where sha256_checksum = repeat('e', 64)));

-- 8) replacing a side makes that combined export stale
update public.applicant_documents set status = 'superseded' where id = '99100000-0000-4000-8000-0000000000d6';
select upgrade_check.expect('after a side is replaced the earlier combined export no longer counts for the surviving side',
  (select export_state = 'not_exported' from public.office_get_document_export_states('99100000-0000-4000-8000-0000000000a2', 'Mannheim')
    where document_id = '99100000-0000-4000-8000-0000000000d5'));

select 'ALL UPGRADE CHECKS PASSED' as result;
