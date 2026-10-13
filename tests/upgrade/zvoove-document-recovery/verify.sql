-- Runs AFTER both migrations were applied to the seeded pre-ticket database.
\set ON_ERROR_STOP on

create or replace function upgrade_check.expect(p_name text, p_ok boolean) returns void language plpgsql as $$
begin
  if p_ok is not true then raise exception 'UPGRADE CHECK FAILED: %', p_name; end if;
  raise notice 'PASS: %', p_name;
end $$;

-- 1) export rows survive unchanged (old columns identical; new columns NULL)
select upgrade_check.expect('document-export rows survive unchanged, new columns NULL',
  (select count(*) = 3 from upgrade_check.rows_before where tbl = 'exports')
  and not exists (
    select 1 from upgrade_check.rows_before b
    join public.applicant_zvoove_document_exports t on t.id::text = b.k
    where b.tbl = 'exports'
      and (to_jsonb(t) - array['failure_stage', 'file_size_bytes', 'reconciliation_outcome']) is distinct from b.j
  )
  and not exists (
    select 1 from public.applicant_zvoove_document_exports t
    where t.id::text like '99000000-%'
      and (t.failure_stage is not null or t.file_size_bytes is not null or t.reconciliation_outcome is not null)
  ));

-- 2) documents survive unchanged; every one has side NULL
select upgrade_check.expect('documents survive unchanged, all with side NULL (completion untouched)',
  (select count(*) = 4 from upgrade_check.rows_before where tbl = 'documents')
  and not exists (
    select 1 from upgrade_check.rows_before b
    join public.applicant_documents t on t.id::text = b.k
    where b.tbl = 'documents' and (to_jsonb(t) - 'side') is distinct from b.j
  )
  and not exists (select 1 from public.applicant_documents where id::text like '99000000-%' and side is not null));

select upgrade_check.expect('attempts untouched',
  not exists (select 1 from upgrade_check.rows_before b join public.applicant_zvoove_export_attempts t on t.id::text = b.k
              where b.tbl = 'attempts' and to_jsonb(t) is distinct from b.j));

-- 3) what Office sees is identical before and after
select upgrade_check.expect('Office-visible export states are identical (incident row still reads reconciliation_required)',
  not exists (
    select 1 from upgrade_check.states_before b
    full join public.office_get_document_export_states('99000000-0000-4000-8000-0000000000a1', 'Mannheim') n on n.document_id = b.document_id
    where n.export_state is distinct from b.export_state or n.target_resource_type is distinct from b.target_resource_type
  )
  and (select export_state from public.office_get_document_export_states('99000000-0000-4000-8000-0000000000a1', 'Mannheim') where document_id = '99000000-0000-4000-8000-0000000000d1') = 'reconciliation_required');

select upgrade_check.expect('office_get_applicant_documents still returns every document, now with side NULL',
  (select count(*) filter (where document_id is not null) = 4 and bool_and(side is null) from public.office_get_applicant_documents('99000000-0000-4000-8000-0000000000a1', 'Mannheim')));

-- 4) the incident's row is recoverable by the new function: it satisfies every guard the
--    function checks (uncertain, no file ids, older than 10 minutes, current target)
select upgrade_check.expect('the incident-shaped row passes the recovery preconditions',
  exists (
    select 1 from public.applicant_zvoove_document_exports e
    join public.zvoove_links l on l.applicant_id = '99000000-0000-4000-8000-0000000000a1'
      and l.resource_type = e.resolved_resource_type and l.zvoove_resource_id = e.resolved_resource_id
    where e.id = '99000000-0000-4000-8000-0000000000f1' and e.status = 'reconciliation_required'
      and e.zvoove_contact_id is null and e.zvoove_contact_db_id is null and e.created_at < now() - interval '10 minutes'));

-- 5) the OLD manual function is disabled, and service_role can no longer call it
select upgrade_check.expect('old reconciliation function: service_role has no execute privilege',
  not has_function_privilege('service_role', 'public.zvoove_resolve_document_export_reconciliation(uuid, uuid, text)', 'execute')
  and not has_function_privilege('anon', 'public.zvoove_resolve_document_export_reconciliation(uuid, uuid, text)', 'execute')
  and not has_function_privilege('authenticated', 'public.zvoove_resolve_document_export_reconciliation(uuid, uuid, text)', 'execute'));

do $$
begin
  perform * from public.zvoove_resolve_document_export_reconciliation('99000000-0000-4000-8000-0000000000f1', gen_random_uuid(), 'x');
  raise exception 'UPGRADE CHECK FAILED: the old function still ran';
exception when sqlstate 'P0003' then
  raise notice 'PASS: old reconciliation function raises P0003 even for the owner';
end $$;

select upgrade_check.expect('the incident row is still unresolved after attempting the old function',
  (select status = 'reconciliation_required' and reconciliation_resolved_at is null from public.applicant_zvoove_document_exports where id = '99000000-0000-4000-8000-0000000000f1'));

-- 6) new objects, signatures and grants
select upgrade_check.expect('evidence-recovery function exists, SECURITY DEFINER, empty search_path, service_role only',
  (select p.prosecdef and 'search_path=""' = any(p.proconfig)
     from pg_proc p where p.oid = 'public.zvoove_resolve_document_export_by_evidence(uuid, uuid, uuid, text, text, text, text, uuid, text, text, integer, integer, integer)'::regprocedure)
  and has_function_privilege('service_role', 'public.zvoove_resolve_document_export_by_evidence(uuid, uuid, uuid, text, text, text, text, uuid, text, text, integer, integer, integer)', 'execute')
  and not has_function_privilege('anon', 'public.zvoove_resolve_document_export_by_evidence(uuid, uuid, uuid, text, text, text, text, uuid, text, text, integer, integer, integer)', 'execute')
  and not has_function_privilege('authenticated', 'public.zvoove_resolve_document_export_by_evidence(uuid, uuid, uuid, text, text, text, text, uuid, text, text, integer, integer, integer)', 'execute'));

select upgrade_check.expect('record function keeps the previous parameters and gains two optional ones; privileges unchanged',
  (select pronargs = 15 and pronargdefaults = 7 from pg_proc where proname = 'zvoove_export_record_document_result' and pronamespace = 'public'::regnamespace)
  and (select count(*) = 1 from pg_proc where proname = 'zvoove_export_record_document_result' and pronamespace = 'public'::regnamespace)
  and has_function_privilege('service_role', 'public.zvoove_export_record_document_result(uuid, uuid, uuid, text, text, text, text, text, text, integer, integer, integer, integer, text, integer)', 'execute')
  and not has_function_privilege('authenticated', 'public.zvoove_export_record_document_result(uuid, uuid, uuid, text, text, text, text, text, text, integer, integer, integer, integer, text, integer)', 'execute'));

select upgrade_check.expect('prepare_document_upload and office_get_applicant_documents: exactly one overload each, service_role only',
  (select count(*) = 1 from pg_proc where proname = 'prepare_document_upload' and pronamespace = 'public'::regnamespace)
  and (select count(*) = 1 from pg_proc where proname = 'office_get_applicant_documents' and pronamespace = 'public'::regnamespace)
  and has_function_privilege('service_role', 'public.prepare_document_upload(uuid, uuid, text, text, bigint, uuid, text)', 'execute')
  and not has_function_privilege('authenticated', 'public.prepare_document_upload(uuid, uuid, text, text, bigint, uuid, text)', 'execute')
  and not has_function_privilege('anon', 'public.office_get_applicant_documents(uuid, public.branch_enum)', 'execute'));

-- 7) an upload made the OLD way (no side) still works, and so does the new way
select upgrade_check.expect('old-style prepare_document_upload call (no side) still works and stores side NULL',
  (select count(*) = 1 from public.prepare_document_upload('99000000-0000-4000-8000-0000000000a2', '99000000-0000-4000-8000-0000000000c4', 'x.png', 'image/png', 100, null)));
select upgrade_check.expect('new-style call with a side works for the remaining slot',
  (select count(*) = 1 from public.prepare_document_upload('99000000-0000-4000-8000-0000000000a2', '99000000-0000-4000-8000-0000000000c4', 'y.png', 'image/png', 100, null, 'front')));
select upgrade_check.expect('the two new uploads are stored as NULL and front',
  (select array_agg(side order by side nulls first) = array[null, 'front']::text[]
     from public.applicant_documents where applicant_id = '99000000-0000-4000-8000-0000000000a2'));

select upgrade_check.expect('set_document_side exists, SECURITY DEFINER, empty search_path, service_role only',
  (select p.prosecdef and 'search_path=""' = any(p.proconfig) from pg_proc p where p.oid = 'public.set_document_side(uuid, uuid, text)'::regprocedure)
  and has_function_privilege('service_role', 'public.set_document_side(uuid, uuid, text)', 'execute')
  and not has_function_privilege('authenticated', 'public.set_document_side(uuid, uuid, text)', 'execute')
  and not has_function_privilege('anon', 'public.set_document_side(uuid, uuid, text)', 'execute'));

-- an older, unlabeled permit file (applicant B, in progress) can be labeled; only its side changes
select public.confirm_document_upload('99000000-0000-4000-8000-0000000000a2', id)
  from public.applicant_documents where applicant_id = '99000000-0000-4000-8000-0000000000a2' and side is null \gset
create table upgrade_check.b_before as
  select to_jsonb(d) - 'side' as j from public.applicant_documents d
  where d.applicant_id = '99000000-0000-4000-8000-0000000000a2' and d.side is null;
select public.set_document_side('99000000-0000-4000-8000-0000000000a2', d.id, 'back')
  from public.applicant_documents d where d.applicant_id = '99000000-0000-4000-8000-0000000000a2' and d.side is null;
select upgrade_check.expect('an older uploaded permit file can be labeled, and only its side changes',
  (select count(*) = 1 from public.applicant_documents where applicant_id = '99000000-0000-4000-8000-0000000000a2' and side = 'back')
  and (select (to_jsonb(d) - 'side' - 'updated_at') = (j - 'updated_at')
         from public.applicant_documents d, upgrade_check.b_before where d.applicant_id = '99000000-0000-4000-8000-0000000000a2' and d.side = 'back'));

-- 8) constraints
select upgrade_check.expect('side / failure_stage / outcome constraints are in place',
  exists (select 1 from pg_constraint where conname = 'applicant_documents_side_check')
  and exists (select 1 from pg_constraint where conname = 'applicant_zvoove_document_exports_failure_stage_check')
  and exists (select 1 from pg_constraint where conname = 'applicant_zvoove_document_exports_reconciliation_outcome_check')
  and exists (select 1 from pg_constraint where conname = 'applicant_zvoove_document_exports_success_has_no_stage'));

select 'ALL UPGRADE CHECKS PASSED';
