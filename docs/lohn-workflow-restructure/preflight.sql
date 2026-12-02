-- Read-only preflight for 20261206090000_lohn_nachreichung_offen_and_archive_rule.sql: ownership, ACL, security
-- definer / search_path of every function the migration replaces or relies on, absence of the objects it creates, the
-- constraints it replaces, and that ADM-01 (Administrator-only document actions) is in place. Prints the properties,
-- then "PREFLIGHT OK" or stops with the mismatches. Changes nothing.
begin transaction isolation level repeatable read read only;

\echo '== replaced functions: signature, fingerprint (record it: the rollback restores these), owner, security definer, configuration, privileges'
select p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' as signature,
       md5(pg_get_functiondef(p.oid)) as fingerprint,
       pg_get_userbyid(p.proowner) as owner,
       p.prosecdef as secdef,
       array_to_string(p.proconfig, ',') as config,
       p.proacl::text as privileges
from pg_proc p join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public'
  and p.proname in ('internal_applicants_due_for_auto_archive', 'information_request_lookup', 'information_request_submit_answer',
                    'lohn_get_review_counts', 'lohn_list_reviews', 'internal_office_lifecycle_preview', 'office_complete_document_requirement', 'office_set_document_not_required')
order by 1;

\echo '== settings today (the release changes none; it adds lohn_archive_rule_effective_at)'
select key, value from public.applicant_lifecycle_settings order by key;

\echo '== who calls the replaced auto-archive due list'
select p.proname as caller
from pg_proc p join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public' and p.proname <> 'internal_applicants_due_for_auto_archive'
  and p.prosrc like '%internal_applicants_due_for_auto_archive%'
order by 1;

do $$
declare
  v_problems text[] := '{}';
  r record;
  v_name text;
begin
  -- 1. replaced functions: exactly one, owned by postgres, security definer, empty search path
  foreach v_name in array array['internal_applicants_due_for_auto_archive', 'information_request_lookup',
    'information_request_submit_answer', 'lohn_get_review_counts', 'lohn_list_reviews'] loop
    if (select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname = v_name) <> 1 then
      v_problems := v_problems || (v_name || ': expected exactly one function');
    elsif not exists (
      select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.proname = v_name
        and pg_get_userbyid(p.proowner) = 'postgres' and p.prosecdef and array_to_string(p.proconfig, ',') = 'search_path=""'
    ) then
      v_problems := v_problems || (v_name || ': owner, security definer or search path differ');
    end if;
  end loop;

  -- 2. the migration is not applied yet, and the previous migrations it builds on are
  if exists (select 1 from pg_proc p where p.proname = 'internal_lohn_work_states') then
    v_problems := v_problems || 'the migration (or part of it) is already applied: internal_lohn_work_states exists'::text;
  end if;
  if not exists (select 1 from pg_proc p where p.proname = 'internal_applicants_due_for_auto_archive' and p.prosrc like '%internal_applicant_reminder2_hold_until%') then
    v_problems := v_problems || 'internal_applicants_due_for_auto_archive does not contain the Reminder 2 hold (20261130000000 not applied)'::text;
  end if;
  foreach v_name in array array['internal_lohn_outstanding_rows', 'internal_lohn_completed_since', 'trg_lohn_archive_clock',
    'lohn_list_outstanding_requirements', 'lohn_resolve_outstanding_requirement', 'lohn_close_information_request'] loop
    if exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname = v_name) then
      v_problems := v_problems || ('already exists: ' || v_name);
    end if;
  end loop;
  if exists (select 1 from pg_trigger t where t.tgname = 'trg_lohn_archive_clock') then
    v_problems := v_problems || 'trigger trg_lohn_archive_clock already exists'::text;
  end if;
  if exists (select 1 from information_schema.columns where table_schema = 'public'
             and ((table_name in ('applicant_document_requirement_waivers', 'applicant_document_requirement_completions') and column_name = 'reason')
               or (table_name = 'applicant_information_requests' and column_name in ('resolution_kind', 'resolution_reason', 'resolved_by_name')))) then
    v_problems := v_problems || 'one of the new columns already exists'::text;
  end if;
  if exists (select 1 from public.applicant_lifecycle_settings where key = 'lohn_archive_rule_effective_at') then
    v_problems := v_problems || 'setting lohn_archive_rule_effective_at already exists'::text;
  end if;

  -- 3. dependencies the new code calls
  foreach v_name in array array['internal_applicant_reminder2_hold_until', 'internal_applicant_qualifying_activity',
    'internal_applicant_export_currency', 'internal_applicant_export_state', 'internal_applicant_has_open_office_work',
    'internal_applicant_has_unresolved_partial_export', 'internal_office_document_issue_rows', 'internal_lohn_search_match',
    'internal_lohn_user_branch', 'internal_lifecycle_archive_days', 'internal_requirement_manually_closed',
    'internal_document_lohn_rejected', 'is_retired_document_type', 'internal_lohn_review_states', 'internal_run_applicant_auto_archive',
    'internal_archive_applicant', 'internal_run_applicant_lifecycle_routing'] loop
    if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname = v_name) then
      v_problems := v_problems || ('missing dependency ' || v_name);
    end if;
  end loop;

  -- 4. tables the migration alters or writes: present and owned by postgres
  foreach v_name in array array['applicant_document_requirement_waivers', 'applicant_document_requirement_completions',
    'applicant_information_requests', 'applicant_archives', 'applicant_lifecycle_settings', 'lohn_users',
    'lohn_review_completions', 'lohn_acknowledged_documents', 'lohn_document_checks', 'applicant_zvoove_export_attempts',
    'applicant_zvoove_document_exports', 'applicant_operational_outcomes'] loop
    if to_regclass('public.' || v_name) is null then
      v_problems := v_problems || ('missing table ' || v_name);
    elsif (select pg_get_userbyid(c.relowner) from pg_class c where c.oid = to_regclass('public.' || v_name)) <> 'postgres' then
      v_problems := v_problems || ('table not owned by postgres: ' || v_name);
    end if;
  end loop;

  -- 5. constraints the migration replaces
  for r in select * from (values
      ('applicant_document_requirement_waivers', 'applicant_document_requirement_waivers_actor_context'),
      ('applicant_document_requirement_completions', 'applicant_document_requirement_completions_actor_context'),
      ('applicant_information_requests', 'applicant_information_requests_resolved_needs_answer')) as e(tbl, con) loop
    if not exists (select 1 from pg_constraint c where c.conname = r.con and c.conrelid = to_regclass('public.' || r.tbl)) then
      v_problems := v_problems || ('missing constraint ' || r.con);
    end if;
  end loop;

  -- 6. ADM-01 is deployed: the two document actions are Administrator-only, and stay so
  foreach v_name in array array['office_complete_document_requirement', 'office_set_document_not_required'] loop
    if not exists (select 1 from pg_proc p where p.proname = v_name and p.prosrc like '%internal_office_actor_is_admin%') then
      v_problems := v_problems || (v_name || ' is not Administrator-only (ADM-01 missing)');
    end if;
  end loop;

  -- 6b. the production settings the release is designed for (it changes none of them)
  for r in select * from (values ('retention_handoff_enabled', 'false'), ('retention_deletion_enabled', 'false'),
      ('auto_archive_enabled', 'true'), ('lifecycle_routing_enabled', 'true'), ('office_inactivity_archive_days', '5'),
      ('retention_handoff_days', '30')) as e(k, v) loop
    if (select s.value from public.applicant_lifecycle_settings s where s.key = r.k) is distinct from r.v then
      v_problems := v_problems || ('setting ' || r.k || ' is not ' || r.v);
    end if;
  end loop;

  -- 7. archive source values the trigger relies on
  if not exists (select 1 from pg_constraint c where c.conrelid = to_regclass('public.applicant_archives') and pg_get_constraintdef(c.oid) like '%auto_export%' and pg_get_constraintdef(c.oid) like '%manual%') then
    v_problems := v_problems || 'applicant_archives.source constraint does not list auto_export and manual'::text;
  end if;

  if array_length(v_problems, 1) is not null then
    raise exception 'PREFLIGHT FAILED: %', array_to_string(v_problems, '; ');
  end if;
  raise notice 'PREFLIGHT OK';
end $$;

rollback;
