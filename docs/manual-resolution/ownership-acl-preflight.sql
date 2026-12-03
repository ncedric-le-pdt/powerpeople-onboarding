-- Ownership and ACL preflight for migrations 20261206095000 and 20261206100000. READ-ONLY, aggregate/structural output only.
--
-- Production is not uniform: the `postgres` role is not a superuser and some public objects are owned by `supabase_admin`
-- (the information-request functions and table, 11 public objects in total at the PR #196 deployment). A plain
-- `psql -U postgres` migration fails on any foreign-owned object it redefines or alters. This preflight states, for every
-- pre-existing object the two migrations touch, who owns it and what its ACL is, and prints a status per row:
--   ok       the object is owned by postgres and carries no browser/PUBLIC privilege: a plain postgres run works
--   BLOCKER  the migration would fail or misbehave as postgres (foreign owner, name collision, missing dependency, ...)
--   WARN     not blocking, review it (e.g. a browser/PUBLIC privilege that SEC-01 B removes anyway)
-- Any BLOCKER row means: do not run the migration as postgres; use the ownership-preserving wrapper described in
-- docs/manual-resolution/operational-outcome-lifecycle.md (run as supabase_admin in ONE transaction with
-- `set local role postgres` for postgres-owned parts and `reset role` for the foreign-owned slice).
-- This work's migrations touch NO supabase_admin-owned object at the time of writing; the rows below prove it per database.
--
--   git show <commit>:docs/manual-resolution/ownership-acl-preflight.sql | docker exec -i -e PGOPTIONS='-c default_transaction_read_only=on' supabase-db psql -U postgres -d postgres -X -v ON_ERROR_STOP=1 -P pager=off

set default_transaction_read_only = on;

-- A. functions the migrations REPLACE (they must exist, be postgres-owned, security definer, search_path '' and not browser-executable)
with expected(sig, migration) as (
  values
    ('public.internal_archive_applicant(uuid,text,uuid,text,timestamptz)', '20261206100000'),
    ('public.internal_run_applicant_auto_archive(integer,timestamptz,uuid[])', '20261206100000'),
    ('public.internal_archive_scope(public.branch_enum,text,text,text,timestamptz)', '20261206100000'),
    ('public.office_list_archived_applicants(text,text,integer,integer,public.branch_enum,text)', '20261206100000'),
    ('public.office_list_applicants(text,public.applicant_status_enum,public.current_status_enum,integer,integer,text,text,text[],public.branch_enum,text)', '20261206100000'),
    ('public.internal_belehrung_dashboard_summary(public.branch_enum)', '20261206095000'),
    ('public.internal_belehrung_dashboard_list(public.branch_enum,text,integer,integer)', '20261206095000'),
    ('public.office_list_belehrung_osh_exports(public.branch_enum)', '20261206095000')
), resolved as (
  select e.sig, e.migration, to_regprocedure(e.sig) as oid from expected e
)
select 'A replaced function' as check_name, r.sig as object, r.migration,
       coalesce(pg_get_userbyid(p.proowner), '(missing)') as owner,
       p.prosecdef as security_definer,
       coalesce(p.proconfig::text, '-') as config,
       coalesce((select string_agg(distinct (case when a.grantee = 0 then 'PUBLIC' else pg_get_userbyid(a.grantee)::text end), ',')
                   from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where a.privilege_type = 'EXECUTE'), '-') as execute_grantees,
       case
         when r.oid is null then 'BLOCKER: missing'
         when pg_get_userbyid(p.proowner) <> 'postgres' then 'BLOCKER: not owned by postgres'
         when not p.prosecdef then 'WARN: not security definer'
         when exists (select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                       where a.privilege_type = 'EXECUTE' and (a.grantee = 0 or pg_get_userbyid(a.grantee) in ('anon', 'authenticated'))) then 'WARN: browser/PUBLIC execute (SEC-01 B removes it)'
         else 'ok'
       end as status
from resolved r left join pg_proc p on p.oid = r.oid
order by r.sig;

-- B. tables whose constraints the migrations replace
with expected(rel, migration) as (
  values ('public.belehrung_osh_exports', '20261206095000'), ('public.belehrung_completion_exports', '20261206095000'),
         ('public.applicant_archives', '20261206100000')
)
select 'B altered table' as check_name, e.rel as object, e.migration,
       coalesce(pg_get_userbyid(c.relowner), '(missing)') as owner,
       case when c.oid is null then 'BLOCKER: missing'
            when pg_get_userbyid(c.relowner) <> 'postgres' then 'BLOCKER: not owned by postgres'
            else 'ok' end as status
from expected e left join pg_class c on c.oid = to_regclass(e.rel)
order by 2;

-- C. constraints that are dropped and re-added must exist under these names
with expected(rel, con) as (
  values ('public.belehrung_osh_exports', 'belehrung_osh_exports_status_check'),
         ('public.belehrung_completion_exports', 'belehrung_completion_exports_status_check'),
         ('public.belehrung_completion_exports', 'belehrung_completion_exports_block_reason_consistency'),
         ('public.applicant_archives', 'applicant_archives_source_check')
)
select 'C constraint' as check_name, e.rel || '.' || e.con as object,
       case when exists (select 1 from pg_constraint k where k.conrelid = to_regclass(e.rel) and k.conname = e.con) then 'ok' else 'BLOCKER: constraint name not found' end as status
from expected e
order by 2;

-- D. new objects: the names must be free
with new_objects(kind, name) as (
  values ('table', 'belehrung_transfer_resolutions'),
         ('function', 'internal_belehrung_transfer_errors'), ('function', 'office_resolve_belehrung_transfer_error'),
         ('function', 'office_list_belehrung_transfer_resolutions'), ('function', 'guard_belehrung_transfer_resolution_immutable'),
         ('function', 'internal_applicant_closure_at'), ('function', 'internal_applicant_effective_outcome'),
         ('function', 'internal_applicant_outcome_clock'), ('function', 'internal_applicant_lohn_state'),
         ('function', 'internal_applicants_due_for_outcome_archive')
)
select 'D new object name' as check_name, n.kind || ' ' || n.name as object,
       case when n.kind = 'table' and to_regclass('public.' || n.name) is not null then 'BLOCKER: already exists'
            when n.kind = 'function' and exists (select 1 from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = n.name) then 'BLOCKER: already exists'
            else 'ok' end as status
from new_objects n
order by 2;

-- E. what the second migration depends on (deployed with PR #196) and the settings it reads
select 'E dependency' as check_name, d.sig as object,
       coalesce(pg_get_userbyid(p.proowner), '(missing)') as owner,
       case when to_regprocedure(d.sig) is null then 'BLOCKER: missing (deploy PR #196 first)'
            when pg_get_userbyid(p.proowner) <> 'postgres' then 'WARN: not owned by postgres (callable by the owner of the new functions only if privileges allow)'
            else 'ok' end as status
from (values ('public.internal_lohn_work_states(public.branch_enum,uuid[])'), ('public.internal_lohn_completed_since(uuid)'),
             ('public.internal_applicant_has_open_office_work(uuid,boolean)'), ('public.internal_applicant_has_unresolved_partial_export(uuid)'),
             ('public.internal_applicant_qualifying_activity(uuid)'), ('public.internal_lifecycle_archive_days()'),
             ('public.internal_belehrung_osh_monitor(public.branch_enum)'), ('public.internal_belehrung_dashboard_base(public.branch_enum)'),
             ('public.internal_belehrung_confirmed_exports(public.branch_enum)'), ('public.internal_office_actor_is_admin(uuid)'),
             ('public.internal_office_actor_in_branch(uuid,public.branch_enum)')) d(sig)
left join pg_proc p on p.oid = to_regprocedure(d.sig)
order by 2;

select 'E setting' as check_name, s.key as object,
       case when exists (select 1 from public.applicant_lifecycle_settings x where x.key = s.key) then 'ok' else 'BLOCKER: setting missing' end as status
from (values ('lohn_archive_rule_effective_at'), ('office_inactivity_archive_days'), ('auto_archive_enabled')) s(key)
order by 2;

select 'E trigger' as check_name, 'trg_lohn_archive_clock on applicant_archives' as object,
       case when exists (select 1 from pg_trigger t where t.tgrelid = 'public.applicant_archives'::regclass and t.tgname = 'trg_lohn_archive_clock' and not t.tgisinternal)
            then 'ok' else 'BLOCKER: PR #196 archive clock trigger missing' end as status;

-- F. every public object that is NOT owned by postgres (the slice that needs the ownership-preserving wrapper in general).
--    Expected today: the information-request functions and table. None of them is touched by these migrations.
select 'F foreign-owned public object' as check_name, o.kind || ' ' || o.name as object, o.owner,
       case when o.name like 'information_request_lookup(%' or o.name like 'information_request_submit_answer(%' or o.name = 'applicant_information_requests' then 'ok: known, not touched here'
            else 'WARN: review, not touched by these migrations' end as status
from (
  select 'function' as kind, p.oid::regprocedure::text as name, pg_get_userbyid(p.proowner) as owner
    from pg_proc p where p.pronamespace = 'public'::regnamespace and pg_get_userbyid(p.proowner) <> 'postgres'
      and not exists (select 1 from pg_depend d where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e')
  union all
  select case c.relkind when 'r' then 'table' when 'v' then 'view' when 'S' then 'sequence' else 'relation' end, c.relname::text, pg_get_userbyid(c.relowner)
    from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'v', 'm', 'S', 'p') and pg_get_userbyid(c.relowner) <> 'postgres'
) o
order by 2;

-- G. the executing role (informational)
select 'G role' as check_name, current_user::text as object,
       'superuser=' || (select rolsuper::text from pg_roles where rolname = current_user)
       || ' member_of_supabase_admin=' || pg_has_role(current_user, 'supabase_admin', 'member')::text as status;
