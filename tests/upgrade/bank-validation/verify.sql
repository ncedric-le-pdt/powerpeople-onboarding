-- Runs AFTER the BANK-01 migration was applied to the seeded pre-migration database.
\set ON_ERROR_STOP on

create or replace function upgrade_check.expect(p_name text, p_ok boolean) returns void language plpgsql as $$
begin
  if p_ok is not true then raise exception 'UPGRADE CHECK FAILED: %', p_name; end if;
  raise notice 'PASS: %', p_name;
end $$;

-- 1) the migration wrote nothing: no row rewrite, no backfill, no status change
select upgrade_check.expect('applicants unchanged', not exists (select 1 from upgrade_check.rows_before b join public.applicants t on t.id::text = b.k where b.tbl = 'applicants' and to_jsonb(t) is distinct from b.j) and (select count(*) = 5 from upgrade_check.rows_before where tbl = 'applicants'));
select upgrade_check.expect('profiles unchanged, legacy-invalid bank data included', not exists (select 1 from upgrade_check.rows_before b join public.applicant_profiles t on t.applicant_id::text = b.k where b.tbl = 'profiles' and to_jsonb(t) is distinct from b.j) and (select count(*) = 5 from upgrade_check.rows_before where tbl = 'profiles'));
select upgrade_check.expect('workflow rows, workflow history and links unchanged',
  not exists (select 1 from upgrade_check.rows_before b join public.applicant_office_workflow t on t.applicant_id::text = b.k where b.tbl = 'workflow' and to_jsonb(t) is distinct from b.j)
  and (select count(*) from public.applicant_workflow_events e join upgrade_check.ids i on e.applicant_id in (i.app1, i.app2, i.app3, i.app4, i.app5)) = (select count(*) from upgrade_check.rows_before where tbl = 'workflow_events')
  and not exists (select 1 from upgrade_check.rows_before b join public.zvoove_links t on t.id::text = b.k where b.tbl = 'links' and to_jsonb(t) is distinct from b.j));

-- 2) every pre-existing function: none dropped, flags and search_path intact, privileges identical
select upgrade_check.expect('no pre-existing function was dropped', not exists (select 1 from upgrade_check.functions_before b where to_regprocedure(b.sig) is null));
select upgrade_check.expect('every function keeps its SECURITY DEFINER flag and search_path',
  not exists (select 1 from upgrade_check.functions_before b join pg_proc p on p.oid::regprocedure::text = b.sig where p.prosecdef is distinct from b.prosecdef or p.proconfig::text is distinct from b.cfg));
select upgrade_check.expect('every function keeps its owner',
  not exists (select 1 from upgrade_check.functions_before b join pg_proc p on p.oid::regprocedure::text = b.sig where pg_get_userbyid(p.proowner) is distinct from b.owner));
select upgrade_check.expect('no function gained or lost any privilege',
  not exists (
    select 1 from upgrade_check.functions_before b
    join pg_proc p on p.oid::regprocedure::text = b.sig
    cross join lateral (
      select coalesce(string_agg(distinct (case when a.grantee = 0 then 'PUBLIC' else a.grantee::regrole::text end) || ':' || a.privilege_type, ',' order by (case when a.grantee = 0 then 'PUBLIC' else a.grantee::regrole::text end) || ':' || a.privilege_type), '') as acl
      from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
    ) now_acl
    where now_acl.acl is distinct from b.acl
  ));
select upgrade_check.expect('no new public function was added',
  (select count(*) from pg_proc where pronamespace = 'public'::regnamespace) = (select count(*) from upgrade_check.functions_before));

-- 3) existing drafts stay accessible, bad or incomplete
select upgrade_check.expect('legacy-invalid and incomplete drafts are still readable',
  (select count(*) = 5 from public.applicant_profiles p join upgrade_check.ids i on p.applicant_id in (i.app1, i.app2, i.app3, i.app4, i.app5))
  and (select account_holder is null and iban is null from public.applicant_profiles p join upgrade_check.ids i on p.applicant_id = i.app5));

-- 4) update_bank_details: new validation, existing behavior intact
do $$
declare
  v_ids upgrade_check.ids%rowtype; v_hint text; v_step integer;
begin
  select * into v_ids from upgrade_check.ids;

  begin
    perform public.update_bank_details(v_ids.app5, '  ', 'DE89370400440532013000', null, null);
    raise exception 'UPGRADE CHECK FAILED: blank holder accepted';
  exception when sqlstate 'P0004' then
    get stacked diagnostics v_hint = pg_exception_hint;
    if v_hint <> 'account_holder:invalid' then raise exception 'UPGRADE CHECK FAILED: wrong hint %', v_hint; end if;
  end;
  begin
    perform public.update_bank_details(v_ids.app5, 'Erika Beispiel', 'DE89370400440532013001', null, null);
    raise exception 'UPGRADE CHECK FAILED: invalid IBAN accepted';
  exception when sqlstate 'P0004' then
    get stacked diagnostics v_hint = pg_exception_hint;
    if v_hint <> 'iban:invalid' then raise exception 'UPGRADE CHECK FAILED: wrong hint %', v_hint; end if;
  end;
  select current_step into v_step from public.applicants where id = v_ids.app5;
  if v_step >= 5 then raise exception 'UPGRADE CHECK FAILED: a refused save advanced current_step'; end if;

  -- a valid save works and repairs the legacy-invalid drafts
  perform public.update_bank_details(v_ids.app5, 'Erika Beispiel', 'de89 3704 0044 0532 0130 00', null, null);
  perform public.update_bank_details(v_ids.app2, 'Max Mustermann', 'DE89370400440532013000', null, null);
  select current_step into v_step from public.applicants where id = v_ids.app5;
  if v_step < 5 then raise exception 'UPGRADE CHECK FAILED: valid save did not advance current_step'; end if;

  -- a submitted applicant still gets the edit-lock error, ahead of validation
  begin
    perform public.update_bank_details(v_ids.app4, '', 'x', null, null);
    raise exception 'UPGRADE CHECK FAILED: submitted applicant was writable';
  exception when sqlstate 'P0003' then null;
  end;
  raise notice 'PASS: update_bank_details validates, still advances current_step, still refuses a submitted applicant first';
end $$;

-- 5) submit_applicant_onboarding
do $$
declare
  v_ids upgrade_check.ids%rowtype; v_hint text; v_status text; v_submitted_at timestamptz;
begin
  select * into v_ids from upgrade_check.ids;

  -- app3 still has the legacy-invalid IBAN: refused with the bank hint, nothing written
  begin
    perform public.submit_applicant_onboarding(v_ids.app3, true, true, false, 'upg-v2');
    raise exception 'UPGRADE CHECK FAILED: legacy-invalid IBAN submitted';
  exception when sqlstate 'P0004' then
    get stacked diagnostics v_hint = pg_exception_hint;
    if v_hint is distinct from 'bank_details_invalid' then raise exception 'UPGRADE CHECK FAILED: wrong hint %', v_hint; end if;
  end;
  select status::text into v_status from public.applicants where id = v_ids.app3;
  if v_status <> 'in_progress' then raise exception 'UPGRADE CHECK FAILED: refused applicant changed status'; end if;

  -- an incomplete draft keeps the generic completeness error, without the bank hint
  begin
    perform public.submit_applicant_onboarding(v_ids.app5, true, true, false, 'upg-v2');
    raise exception 'UPGRADE CHECK FAILED: incomplete draft submitted';
  exception when sqlstate 'P0004' then
    get stacked diagnostics v_hint = pg_exception_hint;
    if coalesce(v_hint, '') <> '' then raise exception 'UPGRADE CHECK FAILED: unexpected hint %', v_hint; end if;
  end;

  -- valid applicants submit (app1 as it was, app2 after its repair above)
  perform public.submit_applicant_onboarding(v_ids.app1, true, true, false, 'upg-v2');
  perform public.submit_applicant_onboarding(v_ids.app2, true, true, false, 'upg-v2');
  if (select count(*) from public.applicants where id in (v_ids.app1, v_ids.app2) and status = 'submitted') <> 2 then
    raise exception 'UPGRADE CHECK FAILED: valid applicants did not submit';
  end if;

  -- repeated submission of the already-submitted, legacy-invalid app4 is an idempotent no-op
  select submitted_at into v_submitted_at from public.applicants where id = v_ids.app4;
  perform public.submit_applicant_onboarding(v_ids.app4, true, true, false, 'upg-v2');
  if (select submitted_at from public.applicants where id = v_ids.app4) is distinct from v_submitted_at then
    raise exception 'UPGRADE CHECK FAILED: replay changed submitted_at';
  end if;
  raise notice 'PASS: submit refuses legacy-invalid bank data, keeps the generic error for incomplete drafts, submits valid ones and replays idempotently';
end $$;

-- 6) staff_update_applicant_profile
do $$
declare
  v_ids upgrade_check.ids%rowtype; v_version timestamptz; v_outcome text; v_hint text;
begin
  select * into v_ids from upgrade_check.ids;

  -- an unrelated section is NOT blocked by app4's legacy blank holder
  select version into v_version from public.staff_get_applicant_edit_state(v_ids.office_user, 'office', v_ids.app4);
  select outcome into v_outcome from public.staff_update_applicant_profile(
    v_ids.office_user, 'office', v_ids.app4, 'address',
    '{"street":"Neue Straße","house_number":"12a","address_addition":null,"postal_code":"10115","city":"Berlin","country":"Deutschland","contact_phone":"+49 151 23456789"}'::jsonb,
    v_version);
  if v_outcome <> 'saved' then raise exception 'UPGRADE CHECK FAILED: unrelated save returned %', v_outcome; end if;

  -- the bank section itself is refused until corrected, even though nothing else changed
  select version into v_version from public.staff_get_applicant_edit_state(v_ids.office_user, 'office', v_ids.app4);
  begin
    perform public.staff_update_applicant_profile(v_ids.office_user, 'office', v_ids.app4, 'bank',
      '{"account_holder":null,"iban":"DE89370400440532013000"}'::jsonb, v_version);
    raise exception 'UPGRADE CHECK FAILED: blank holder saved';
  exception when sqlstate 'P0004' then
    get stacked diagnostics v_hint = pg_exception_hint;
    if v_hint <> 'account_holder:invalid' then raise exception 'UPGRADE CHECK FAILED: wrong hint %', v_hint; end if;
  end;

  -- a tab-only holder is blank here too (consistent with the other two RPCs)
  begin
    perform public.staff_update_applicant_profile(v_ids.office_user, 'office', v_ids.app4, 'bank',
      '{"account_holder":"\t","iban":"DE89370400440532013000"}'::jsonb, v_version);
    raise exception 'UPGRADE CHECK FAILED: tab-only holder saved';
  exception when sqlstate 'P0004' then
    get stacked diagnostics v_hint = pg_exception_hint;
    if v_hint <> 'account_holder:invalid' then raise exception 'UPGRADE CHECK FAILED: wrong hint %', v_hint; end if;
  end;

  select outcome into v_outcome from public.staff_update_applicant_profile(v_ids.office_user, 'office', v_ids.app4, 'bank',
    '{"account_holder":"Erika Beispiel","iban":"de02 1203 0000 0000 2020 51"}'::jsonb, v_version);
  if v_outcome <> 'saved' then raise exception 'UPGRADE CHECK FAILED: valid bank correction returned %', v_outcome; end if;
  raise notice 'PASS: staff bank save re-validates, unrelated saves are unaffected, a valid correction is saved';
end $$;

select upgrade_check.expect('the audit trail stored the IBAN change masked only',
  (select count(*) = 1 from public.applicant_change_event_fields f join public.applicant_change_events e on e.id = f.event_id
   join upgrade_check.ids i on e.applicant_id = i.app4
   where f.field_key = 'iban' and f.redaction = 'masked_last4' and f.new_value::text like '%2051%' and f.new_value::text not like '%DE02%'));

\echo ALL UPGRADE CHECKS PASSED
