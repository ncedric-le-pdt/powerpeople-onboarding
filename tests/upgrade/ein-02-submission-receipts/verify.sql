-- Runs AFTER 20261029090000_submission_receipts.sql and 20261030090000_receipt_rollout_erasure_history.sql were applied to the seeded pre-EIN-02 database.
\set ON_ERROR_STOP on

create or replace function upgrade_check.expect(p_name text, p_ok boolean) returns void language plpgsql as $$
begin
  if p_ok is not true then raise exception 'UPGRADE CHECK FAILED: %', p_name; end if;
  raise notice 'PASS: %', p_name;
end $$;

-- 1) every existing row survives unchanged (the export table only gained a NULL column)
select upgrade_check.expect('export rows survive unchanged; the new submission_receipt_id is NULL',
  (select count(*) = 2 from upgrade_check.rows_before where tbl = 'exports')
  and not exists (
    select 1 from upgrade_check.rows_before b join public.applicant_zvoove_document_exports t on t.id::text = b.k
    where b.tbl = 'exports' and (to_jsonb(t) - 'submission_receipt_id') is distinct from b.j)
  and not exists (select 1 from public.applicant_zvoove_document_exports where id::text like '99100000-%' and submission_receipt_id is not null));

select upgrade_check.expect('documents, attempts, submissions and applicants survive unchanged',
  not exists (
    select 1 from upgrade_check.rows_before b
    left join public.applicant_documents d on b.tbl = 'documents' and d.id::text = b.k
    left join public.applicant_zvoove_export_attempts a on b.tbl = 'attempts' and a.id::text = b.k
    left join public.applicant_submissions s on b.tbl = 'submissions' and s.id::text = b.k
    left join public.applicants p on b.tbl = 'applicants' and p.id::text = b.k
    where b.tbl in ('documents', 'attempts', 'submissions', 'applicants')
      and coalesce(to_jsonb(d), to_jsonb(a), to_jsonb(s), to_jsonb(p)) is distinct from b.j));

-- 2) what Office and Lohn already saw is identical
select upgrade_check.expect('Office-visible document export states are identical',
  not exists (
    select 1 from upgrade_check.states_before b
    full join public.office_get_document_export_states('99100000-0000-4000-8000-0000000000a1', 'Mannheim') n on n.document_id = b.document_id
    where n.export_state is distinct from b.export_state or n.target_resource_type is distinct from b.target_resource_type));

select upgrade_check.expect('Lohn work-item states and new-document counts are identical',
  not exists (
    select 1 from upgrade_check.lohn_before b
    full join (select s.applicant_id, s.state, s.new_document_count from public.internal_lohn_review_states('Mannheim') s
               where s.applicant_id::text like '99100000-%') n on n.applicant_id = b.applicant_id
    where n.state is distinct from b.state or n.new_document_count is distinct from b.new_document_count));

-- 3) no existing function was changed or dropped
select upgrade_check.expect('every pre-existing export / Lohn / evidence function is byte-identical',
  (select count(*) from upgrade_check.defs_before) >= 11
  and not exists (
    select 1 from upgrade_check.defs_before b
    left join pg_proc p on p.pronamespace = 'public'::regnamespace and p.proname = b.name
      and pg_get_function_identity_arguments(p.oid) = b.args
    where p.oid is null or md5(pg_get_functiondef(p.oid)) <> b.def_md5));

-- 4) exactly the new objects exist, privileged for service_role only
select upgrade_check.expect('the new functions exist and are executable by service_role only',
  (select count(*) = 9 from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname in (
     'claim_submission_receipt_generation', 'finalize_submission_receipt', 'fail_submission_receipt_generation',
     'list_submission_receipts_needing_generation', 'office_get_submission_receipt', 'lohn_get_submission_receipt',
     'zvoove_export_record_receipt_result', 'zvoove_resolve_receipt_export_by_evidence', 'guard_submission_receipt_immutable'))
  and not exists (
    select 1 from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname in (
     'claim_submission_receipt_generation', 'finalize_submission_receipt', 'fail_submission_receipt_generation',
     'list_submission_receipts_needing_generation', 'office_get_submission_receipt', 'lohn_get_submission_receipt',
     'zvoove_export_record_receipt_result', 'zvoove_resolve_receipt_export_by_evidence')
     and (has_function_privilege('anon', p.oid, 'execute') or has_function_privilege('authenticated', p.oid, 'execute')
          or not has_function_privilege('service_role', p.oid, 'execute'))));

select upgrade_check.expect('the receipt table is private: RLS on, no table privilege for anon/authenticated, no write for service_role',
  (select relrowsecurity from pg_class where oid = 'public.submission_receipts'::regclass)
  and not has_table_privilege('anon', 'public.submission_receipts', 'select')
  and not has_table_privilege('authenticated', 'public.submission_receipts', 'select')
  and not has_table_privilege('service_role', 'public.submission_receipts', 'insert,update,delete')
  and not has_column_privilege('service_role', 'public.submission_receipts', 'storage_path', 'select')
  and not has_column_privilege('service_role', 'public.submission_receipts', 'pdf_sha256', 'select'));

select upgrade_check.expect('the storage bucket exists, is private and accepts PDF only',
  exists (select 1 from storage.buckets where id = 'submission-receipts' and public = false
          and allowed_mime_types = array['application/pdf']));

select upgrade_check.expect('applicant_document_id is nullable but every row still names exactly one subject (constraint validated)',
  (select is_nullable = 'YES' from information_schema.columns where table_name = 'applicant_zvoove_document_exports' and column_name = 'applicant_document_id')
  and (select convalidated from pg_constraint where conname = 'applicant_zvoove_document_exports_exactly_one_subject'));

-- 5) the migration creates no receipt and no export row by itself: nothing is backfilled
select upgrade_check.expect('nothing is backfilled: no receipt for existing submissions, none for legacy applicants',
  (select count(*) = 0 from public.submission_receipts));

-- 5b) rollout boundary: the pre-existing snapshot is historical; the new RPCs are service_role only
select upgrade_check.expect('applying the migrations does NOT activate generation: no boundary, status null, nothing eligible',
  (select count(*) = 0 from public.submission_receipt_rollout)
  and public.receipt_rollout_status() is null
  and not public.internal_receipt_generation_allowed('99100000-0000-4000-8000-0000000000b1')
  and not exists (select 1 from public.list_submission_receipts_needing_generation(50, array['99100000-0000-4000-8000-0000000000a1']::uuid[])));
select upgrade_check.expect('a historical snapshot-holder is neither claimed nor swept, and reads as not_available',
  (select outcome from public.claim_submission_receipt_generation('99100000-0000-4000-8000-0000000000a1', true)) = 'historical_not_authorized'
  and not exists (select 1 from public.list_submission_receipts_needing_generation(50, array['99100000-0000-4000-8000-0000000000a1']::uuid[]))
  and (select state from public.office_get_submission_receipt('99100000-0000-4000-8000-0000000000a1', 'Mannheim')) = 'not_available'
  and (select count(*) = 0 from public.submission_receipts));
do $$
declare
  v_first boolean;
  v_second boolean;
begin
  -- sequential statements: SQL boolean operands have no guaranteed evaluation order
  select activated_now into v_first from public.activate_receipt_rollout();
  select activated_now into v_second from public.activate_receipt_rollout();
  if v_first is not true or v_second is not false then raise exception 'UPGRADE CHECK FAILED: activation is not explicit and idempotent'; end if;
  if (select count(*) from public.submission_receipt_rollout) <> 1 then raise exception 'UPGRADE CHECK FAILED: boundary row count'; end if;
  if not (select s.created_at < r.active_since from public.applicant_submissions s, public.submission_receipt_rollout r where s.id = '99100000-0000-4000-8000-0000000000b1') then
    raise exception 'UPGRADE CHECK FAILED: seeded snapshot is not historical'; end if;
  if public.internal_receipt_generation_allowed('99100000-0000-4000-8000-0000000000b1') then raise exception 'UPGRADE CHECK FAILED: historical became eligible'; end if;
  if (select outcome from public.claim_submission_receipt_generation('99100000-0000-4000-8000-0000000000a1', true)) <> 'historical_not_authorized' then
    raise exception 'UPGRADE CHECK FAILED: historical claim after activation'; end if;
  raise notice 'PASS: explicit activation records the time once, is idempotent and leaves the seeded snapshot historical';
end $$;
select upgrade_check.expect('the erasure and authorization functions are service_role only',
  not exists (
    select 1 from pg_proc p where p.pronamespace = 'public'::regnamespace
      and p.proname in ('delete_applicant_after_storage_cleanup', 'authorize_historical_receipt_generation')
      and (has_function_privilege('anon', p.oid, 'execute') or has_function_privilege('authenticated', p.oid, 'execute')
           or not has_function_privilege('service_role', p.oid, 'execute')))
  and (select count(*) = 2 from pg_proc p where p.pronamespace = 'public'::regnamespace
       and p.proname in ('delete_applicant_after_storage_cleanup', 'authorize_historical_receipt_generation')));
-- the separate decision (recorded directly here: the upgrade database has no Office user to call the RPC as)
insert into public.submission_receipt_historical_authorizations (applicant_id, authorized_by, reason)
values ('99100000-0000-4000-8000-0000000000a1', gen_random_uuid(), 'upgrade test authorization');

-- 6) the new lifecycle works on the upgraded data (a legacy submission without snapshot stays without)
do $$
declare
  v_claim record;
  v_state text;
begin
  select * into v_claim from public.claim_submission_receipt_generation('99100000-0000-4000-8000-0000000000a1', false);
  if v_claim.outcome <> 'claimed' then raise exception 'UPGRADE CHECK FAILED: claim on the seeded snapshot'; end if;
  raise notice 'PASS: a receipt can be claimed for the pre-existing snapshot';

  perform public.finalize_submission_receipt(v_claim.receipt_id, v_claim.claim_token,
    '99100000-0000-4000-8000-0000000000a1/' || v_claim.receipt_id || '-' || v_claim.claim_token || '.pdf',
    repeat('9', 64), 100, 'receipt-pdf/1');

  select o.state into v_state from public.office_get_submission_receipt('99100000-0000-4000-8000-0000000000a1', 'Mannheim') o;
  if v_state <> 'finalized' then raise exception 'UPGRADE CHECK FAILED: office read'; end if;
  raise notice 'PASS: Office reads the finalized receipt';
end $$;

-- Lohn: only when the upgrade database has a Lohn user of the branch (the integration suite covers it fully)
do $$
declare
  v_lohn uuid;
  v_state text;
begin
  select u.id into v_lohn from public.lohn_users u where u.branch = 'Mannheim' limit 1;
  if v_lohn is null then
    raise notice 'PASS: Lohn read skipped (no Lohn user in the upgrade database)';
    return;
  end if;
  select l.state into v_state from public.lohn_get_submission_receipt(v_lohn, '99100000-0000-4000-8000-0000000000a1') l;
  if v_state <> 'finalized' then raise exception 'UPGRADE CHECK FAILED: lohn read'; end if;
  raise notice 'PASS: Lohn reads the same finalized receipt of the exported applicant';
end $$;

select upgrade_check.expect('a legacy submission without snapshot has no receipt (state not_available)',
  (select state from public.office_get_submission_receipt('99100000-0000-4000-8000-0000000000a2', 'Mannheim')) = 'not_available'
  and (select outcome from public.claim_submission_receipt_generation('99100000-0000-4000-8000-0000000000a2', false)) = 'no_submission');

select upgrade_check.expect('exactly the one receipt created above exists', (select count(*) = 1 from public.submission_receipts));
do $$
begin
  begin
    update public.submission_receipts set pdf_sha256 = repeat('8', 64);
    raise exception 'UPGRADE CHECK FAILED: finalized receipt was updated';
  exception when sqlstate 'P0003' then
    raise notice 'PASS: the finalized receipt refused an update';
  end;
end $$;

select 'ALL UPGRADE CHECKS PASSED' as result;
