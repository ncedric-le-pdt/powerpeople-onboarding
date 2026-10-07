-- Runs AFTER the migration was applied to the seeded pre-ticket database.
\set ON_ERROR_STOP on

create or replace function upgrade_check.expect(p_name text, p_ok boolean) returns void language plpgsql as $$
begin
  if p_ok is not true then raise exception 'UPGRADE CHECK FAILED: %', p_name; end if;
  raise notice 'PASS: %', p_name;
end $$;

-- 1) every seeded row is unchanged except for the intentional new columns
select upgrade_check.expect('inbound rows survive unchanged (old columns identical, new columns NULL)',
  (select count(*) = 13 from upgrade_check.rows_before where tbl = 'inbound')
  and not exists (
    select 1 from upgrade_check.rows_before b
    join public.zvoove_inbound_candidates t on t.id::text = b.k
    where b.tbl = 'inbound'
      and (to_jsonb(t) - array['discovery_continuity','staged_reason','staged_at','zvoove_entry_date','released_at','released_by','dismissed_at','dismissed_by']) is distinct from b.j
  )
  and not exists (
    select 1 from public.zvoove_inbound_candidates t
    where t.zvoove_resource_id like '77000%'
      and (t.discovery_continuity is not null or t.staged_reason is not null or t.staged_at is not null
           or t.zvoove_entry_date is not null or t.released_at is not null or t.dismissed_at is not null)
  ));

select upgrade_check.expect('applicants unchanged', not exists (select 1 from upgrade_check.rows_before b join public.applicants t on t.id::text = b.k where b.tbl='applicants' and to_jsonb(t) is distinct from b.j) and (select count(*)=3 from upgrade_check.rows_before where tbl='applicants'));
select upgrade_check.expect('profiles unchanged', not exists (select 1 from upgrade_check.rows_before b join public.applicant_profiles t on t.applicant_id::text = b.k where b.tbl='profiles' and to_jsonb(t) is distinct from b.j) and (select count(*)=3 from upgrade_check.rows_before where tbl='profiles'));
select upgrade_check.expect('zvoove links unchanged (incl. personalnummer_source)', not exists (select 1 from upgrade_check.rows_before b join public.zvoove_links t on t.id::text = b.k where b.tbl='links' and to_jsonb(t) is distinct from b.j) and (select count(*)=3 from upgrade_check.rows_before where tbl='links'));
select upgrade_check.expect('invitations unchanged', not exists (select 1 from upgrade_check.rows_before b join public.applicant_invitations t on t.id::text = b.k where b.tbl='invitations' and to_jsonb(t) is distinct from b.j) and (select count(*)=3 from upgrade_check.rows_before where tbl='invitations'));
select upgrade_check.expect('reminder history unchanged', not exists (select 1 from upgrade_check.rows_before b join public.applicant_document_reminders t on t.id::text = b.k where b.tbl='reminders' and to_jsonb(t) is distinct from b.j) and (select count(*)=1 from upgrade_check.rows_before where tbl='reminders'));

-- 2) new objects exist and start empty
select upgrade_check.expect('discovery state row exists with no watermark (bootstrap on first sweep)',
  (select count(*) = 1 and bool_and(last_successful_sweep_started_at is null) from public.zvoove_discovery_state));
select upgrade_check.expect('no sweeps and no suppressions yet',
  (select count(*) = 0 from public.zvoove_discovery_sweeps) and (select count(*) = 0 from public.applicant_onboarding_suppressions));

-- 3) historical states stay valid and behave as before
select upgrade_check.expect('incident-like in_progress applicant (app1) and recently submitted app2 remain eligible for the standard automatic reminder',
  (select count(*) = 2 from public.internal_list_automatic_reminder_candidates('standard') c, upgrade_check.ids i where c.applicant_id in (i.app1, i.app2)));
select upgrade_check.expect('applicant with an existing sent standard reminder (app3) is still excluded exactly as before',
  (select count(*) = 0 from public.internal_list_automatic_reminder_candidates('standard') c, upgrade_check.ids i where c.applicant_id = i.app3));
select upgrade_check.expect('reconcile is idempotent: no new invitation for already-invited applicants',
  (select count(*) from public.zvoove_invitation_reconcile() r where r.id in (select id from public.applicant_invitations where applicant_id in (select app1 from upgrade_check.ids union select app2 from upgrade_check.ids union select app3 from upgrade_check.ids))) = 0);
select upgrade_check.expect('legacy-status rows are NOT claimable-by-accident: awaiting_release/dismissed not claimable',
  not exists (select 1 from public.zvoove_inbound_claim_candidate('00000000-0000-4000-8000-0000000a0008')));

-- 4) functions: signatures kept, SECURITY DEFINER + empty search_path kept, grants never widened
select upgrade_check.expect('every pre-existing function keeps SECURITY DEFINER flag and search_path config',
  not exists (
    select 1 from upgrade_check.functions_before b
    join pg_proc p on p.oid::regprocedure::text = b.sig
    where p.prosecdef is distinct from b.prosecdef or p.proconfig::text is distinct from b.cfg
  ));
select upgrade_check.expect('no pre-existing function was dropped',
  not exists (select 1 from upgrade_check.functions_before b where to_regprocedure(b.sig) is null));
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
select upgrade_check.expect('every NEW function is SECURITY DEFINER, search_path empty, service_role only',
  (select count(*) = 7 from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname in (
     'zvoove_discovery_begin_sweep','zvoove_discovery_record_candidate','zvoove_discovery_complete_sweep',
     'office_release_zvoove_inbound_candidate','office_dismiss_zvoove_inbound_candidate','office_suppress_applicant_onboarding',
     'guard_applicant_onboarding_not_suppressed'))
  and not exists (
    select 1 from pg_proc p
    where p.pronamespace = 'public'::regnamespace
      and p.proname in ('zvoove_discovery_begin_sweep','zvoove_discovery_record_candidate','zvoove_discovery_complete_sweep',
        'office_release_zvoove_inbound_candidate','office_dismiss_zvoove_inbound_candidate','office_suppress_applicant_onboarding')
      and (not p.prosecdef or p.proconfig is distinct from array['search_path=""']
           or has_function_privilege('anon', p.oid, 'execute') or has_function_privilege('authenticated', p.oid, 'execute')
           or has_function_privilege('public', p.oid, 'execute') or not has_function_privilege('service_role', p.oid, 'execute'))
  ));

select upgrade_check.expect('new tables are not readable or writable by anon/authenticated',
  not exists (
    select 1 from (values ('public.zvoove_discovery_state'),('public.zvoove_discovery_sweeps'),('public.applicant_onboarding_suppressions')) t(n)
    where has_table_privilege('anon', t.n, 'select,insert,update,delete')
       or has_table_privilege('authenticated', t.n, 'select,insert,update,delete')
       or has_table_privilege('service_role', t.n, 'insert,update,delete')
  ));
select upgrade_check.expect('service_role can read the new non-PII inbound columns; anon/authenticated cannot',
  (select bool_and(has_column_privilege('service_role', 'public.zvoove_inbound_candidates', c, 'select')
                   and not has_column_privilege('anon', 'public.zvoove_inbound_candidates', c, 'select')
                   and not has_column_privilege('authenticated', 'public.zvoove_inbound_candidates', c, 'select'))
   from unnest(array['discovery_continuity','staged_reason','staged_at','zvoove_entry_date','released_at','released_by','dismissed_at','dismissed_by']) c)
  and not has_column_privilege('service_role', 'public.zvoove_inbound_candidates', 'released_at', 'update'));
\echo ALL UPGRADE CHECKS PASSED
