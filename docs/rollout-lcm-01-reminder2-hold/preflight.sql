-- Read-only preflight for 20261130000000_reminder2_archive_hold.sql. Prints the properties of every function the
-- correction replaces or relies on, then "PREFLIGHT OK" or stops with the mismatches. Changes nothing.
begin transaction isolation level repeatable read read only;

\echo '== functions: signature, fingerprint, owner, security definer, configuration, privileges'
select p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' as signature,
       md5(pg_get_functiondef(p.oid)) as fingerprint,
       pg_get_userbyid(p.proowner) as owner,
       p.prosecdef as secdef,
       array_to_string(p.proconfig, ',') as config,
       p.proacl::text as privileges
from pg_proc p join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public'
  and p.proname in ('claim_automatic_document_reminder', 'internal_applicants_due_for_auto_archive',
    'internal_requirement_manually_closed', 'internal_run_applicant_auto_archive',
    'internal_applicant_reminder2_hold_until', 'internal_applicant_has_unresolved_partial_export',
    'internal_applicant_export_currency', 'internal_applicant_qualifying_activity',
    'automatic_reminder_claim_staleness_threshold', 'internal_list_automatic_reminder_candidates')
order by 1;

\echo '== callers of the auto-archive due list'
select p.proname as caller
from pg_proc p join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public' and p.proname <> 'internal_applicants_due_for_auto_archive'
  and p.prosrc like '%internal_applicants_due_for_auto_archive%'
order by 1;

do $$
declare
  v_problems text[] := '{}';
  r record;
begin
  for r in
    select * from (values
      ('claim_automatic_document_reminder', 'p_applicant_id uuid, p_category text, p_recipient_email text, p_missing_document_types text[]', '736abbb17578ea5f8c6c35d33d1d475e', '{postgres=X/postgres,service_role=X/postgres}'),
      ('internal_applicants_due_for_auto_archive', 'p_now timestamp with time zone, p_days integer, p_applicant_ids uuid[]', '4d192d4fb331f2457049fea61b2e4ffa', '{postgres=X/postgres}'),
      ('internal_requirement_manually_closed', 'p_requirement_id uuid', 'aeb9807de165f3b59ab6a9a393b4a865', '{postgres=X/postgres}'),
      ('internal_run_applicant_auto_archive', 'p_batch_size integer, p_now timestamp with time zone, p_applicant_ids uuid[]', 'd4286513382e691f731e12dcafee7e4b', null)
    ) as e(name, args, fingerprint, privileges)
  loop
    if (select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname = r.name) <> 1 then
      v_problems := v_problems || (r.name || ': expected exactly one function');
    elsif not exists (
      select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and p.proname = r.name
        and pg_get_function_identity_arguments(p.oid) = r.args
        and md5(pg_get_functiondef(p.oid)) = r.fingerprint
        and pg_get_userbyid(p.proowner) = 'postgres'
        and p.prosecdef
        and array_to_string(p.proconfig, ',') = 'search_path=""'
        and (r.privileges is null or p.proacl::text = r.privileges)
    ) then
      v_problems := v_problems || (r.name || ': signature, fingerprint, owner, security definer, search path or privileges differ');
    end if;
  end loop;

  if exists (select 1 from pg_proc p where p.proname = 'internal_applicant_reminder2_hold_until') then
    v_problems := v_problems || 'the hold function already exists'::text;
  end if;
  foreach r.name in array array['internal_applicant_has_unresolved_partial_export', 'internal_applicant_export_currency',
    'internal_applicant_qualifying_activity', 'automatic_reminder_claim_staleness_threshold'] loop
    if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname = r.name) then
      v_problems := v_problems || ('missing dependency ' || r.name);
    end if;
  end loop;
  foreach r.name in array array['applicants', 'applicant_document_reminders', 'applicant_onboarding_suppressions',
    'applicant_operational_outcomes', 'applicant_archives', 'applicant_archive_events', 'applicant_document_requirements',
    'applicant_documents', 'applicant_document_requirement_waivers'] loop
    if to_regclass('public.' || r.name) is null then
      v_problems := v_problems || ('missing table ' || r.name);
    end if;
  end loop;

  if array_length(v_problems, 1) is not null then
    raise exception 'PREFLIGHT FAILED: %', array_to_string(v_problems, '; ');
  end if;
  raise notice 'PREFLIGHT OK';
end $$;

rollback;
