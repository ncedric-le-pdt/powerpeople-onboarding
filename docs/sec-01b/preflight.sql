-- SEC-01 B preflight (supabase/migrations/20261205090000_sec01b_privilege_hardening.sql). READ-ONLY; safe on production.
-- Run before and after the step and keep both outputs.
--   docker exec -i -e PGOPTIONS='-c default_transaction_read_only=on' supabase-db \
--     psql -U postgres -d postgres -X -P pager=off -v ON_ERROR_STOP=1 < preflight.sql
-- Section 1 is the verdict on ownership and execution role. Sections 2-9 are the record.
begin transaction read only;
set local search_path = public, extensions;

\echo '== 0. execution role and server'
select current_user, session_user, current_setting('server_version') as server,
       current_setting('server_version_num')::int >= 170000 as pg17_maintain_available,
       (select rolsuper from pg_roles where rolname = current_user) as superuser;

\echo '== 1. VERDICT: browser grants that this role cannot revoke (must be PASS)'
-- A REVOKE removes only grants made by a grantor whose privileges the executing role holds. Otherwise PostgreSQL
-- only warns ("no privileges could be revoked") and the grant stays.
with acl as (
  select 'relation' as kind, c.oid::regclass::text as object, c.relowner as owner, a.grantor, a.grantee
  from pg_class c, aclexplode(c.relacl) a where c.relnamespace = 'public'::regnamespace
  union all
  select 'column', c.oid::regclass::text || '.' || t.attname, c.relowner, a.grantor, a.grantee
  from pg_class c join pg_attribute t on t.attrelid = c.oid and not t.attisdropped, aclexplode(t.attacl) a
  where c.relnamespace = 'public'::regnamespace
  union all
  select 'function', p.oid::regprocedure::text, p.proowner, a.grantor, a.grantee
  from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
  where p.pronamespace = 'public'::regnamespace
    and not exists (select 1 from pg_depend d where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e')
), blocked as (
  select * from acl
  where (grantee = 0 or grantee in (select oid from pg_roles where rolname in ('anon', 'authenticated')))
    and not pg_has_role(current_user, grantor, 'usage')
)
select case when count(*) = 0 then 'PASS' else 'FAIL' end as verdict, count(*) as unrevocable_grants,
       string_agg(distinct kind || ' ' || object || ' (owner ' || pg_get_userbyid(owner) || ', grantor ' || pg_get_userbyid(grantor) || ')', '; ') as detail
from blocked;

\echo '== 1b. If the verdict is FAIL: statements to run as the named role BEFORE the migration (nothing is executed here)'
-- Columns: run_as | statement | postgres_keeps | service_role_keeps.
-- Each revoke removes browser or PUBLIC grants that postgres cannot remove; it revokes from public, anon and authenticated
-- only. A right that postgres or service_role holds only through PUBLIC would disappear with it. postgres_keeps and
-- service_role_keeps say whether that role keeps access without PUBLIC (owner, or an explicit grant). Where postgres would
-- lose it, a `grant ... to postgres` row comes first (postgres owns the SECURITY DEFINER functions that call the object).
-- service_role_keeps = f is expected for internal helper functions the application must not call. For anything the
-- application calls, stop and send this output to me.
-- Run the file as supabase_admin with search_path = public, extensions (see rollout.md); statements are schema-qualified.
with obj as (
  select 'table'::text as kind, pg_get_userbyid(c.relowner) as owner, c.relowner as owner_oid, c.relacl as acl,
         format('%I.%I', n.nspname, c.relname) as name, c.oid as oid
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p', 'v', 'm', 'f')
  union all
  select 'sequence', pg_get_userbyid(c.relowner), c.relowner, c.relacl, format('%I.%I', n.nspname, c.relname), c.oid
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where c.relnamespace = 'public'::regnamespace and c.relkind = 'S'
  union all
  select 'function', pg_get_userbyid(p.proowner), p.proowner, coalesce(p.proacl, acldefault('f', p.proowner)),
         format('%I.%I(%s)', n.nspname, p.proname, pg_get_function_identity_arguments(p.oid)), p.oid
  from pg_proc p join pg_namespace n on n.oid = p.pronamespace
  where p.pronamespace = 'public'::regnamespace and p.prokind in ('f', 'p')
    and not exists (select 1 from pg_depend d where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e')
), flagged as (
  select o.*, a.grantor,
         (select bool_or(pg_has_role('postgres', x.grantee, 'usage')) from aclexplode(o.acl) x where x.grantee <> 0) as pg_explicit,
         (select bool_or(pg_has_role('service_role', x.grantee, 'usage')) from aclexplode(o.acl) x where x.grantee <> 0) as sr_explicit
  from obj o, aclexplode(o.acl) a
  where (a.grantee = 0 or a.grantee in (select oid from pg_roles where rolname in ('anon', 'authenticated')))
    and not pg_has_role(current_user, a.grantor, 'usage')
), col as (
  select pg_get_userbyid(c.relowner) as owner, a.grantor, a.grantee,
         format('revoke all (%I) on table %I.%I from public, anon, authenticated;', t.attname, n.nspname, c.relname) as statement
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
  join pg_attribute t on t.attrelid = c.oid and not t.attisdropped, aclexplode(t.attacl) a
  where c.relnamespace = 'public'::regnamespace
)
select pg_get_userbyid(grantor) as run_as, statement, postgres_keeps, service_role_keeps from (
  select grantor, format('revoke all on %s %s from public, anon, authenticated;', kind, name) as statement,
         (owner = 'postgres' or coalesce(pg_explicit, false)) as postgres_keeps,
         (owner = 'service_role' or coalesce(sr_explicit, false)) as service_role_keeps
  from flagged
  union
  select grantor, format('grant execute on function %s to postgres;', name), null, null
  from flagged where kind = 'function' and not (owner = 'postgres' or coalesce(pg_explicit, false))
  union
  select grantor, statement, null, null from col
  where (grantee = 0 or grantee in (select oid from pg_roles where rolname in ('anon', 'authenticated')))
    and not pg_has_role(current_user, grantor, 'usage')
) u
order by 1, 2;

\echo '== 2. objects not owned by postgres (each needs a decision before any migration touches it)'
select 'relation' as kind, c.oid::regclass::text as object, pg_get_userbyid(c.relowner) as owner, null::boolean as definer, c.relacl::text as acl
from pg_class c where c.relnamespace = 'public'::regnamespace and pg_get_userbyid(c.relowner) <> 'postgres' and c.relkind <> 'i'
union all
select 'function', p.oid::regprocedure::text, pg_get_userbyid(p.proowner), p.prosecdef, p.proacl::text
from pg_proc p where p.pronamespace = 'public'::regnamespace and pg_get_userbyid(p.proowner) <> 'postgres'
union all
select 'type', t.oid::regtype::text, pg_get_userbyid(t.typowner), null, null
from pg_type t where t.typnamespace = 'public'::regnamespace and t.typtype in ('e', 'd') and pg_get_userbyid(t.typowner) <> 'postgres'
order by 1, 2;

\echo '== 3. functions a browser role can execute'
select p.oid::regprocedure as function, pg_get_userbyid(p.proowner) as owner, p.prosecdef as definer,
       has_function_privilege('anon', p.oid, 'execute') as anon, has_function_privilege('authenticated', p.oid, 'execute') as authenticated
from pg_proc p where p.pronamespace = 'public'::regnamespace
  and not exists (select 1 from pg_depend d where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e')
  and (has_function_privilege('anon', p.oid, 'execute') or has_function_privilege('authenticated', p.oid, 'execute'))
order by p.oid::regprocedure::text;

\echo '== 4. browser privileges on relations, grouped'
select r as role, privileges, count(*) as relations, string_agg(relname, ', ' order by relname) as names
from (
  select r, c.relname, concat_ws(',',
    case when has_any_column_privilege(r, c.oid, 'select') then 'SELECT' end,
    case when has_any_column_privilege(r, c.oid, 'insert') then 'INSERT' end,
    case when has_any_column_privilege(r, c.oid, 'update') then 'UPDATE' end,
    case when has_table_privilege(r, c.oid, 'delete') then 'DELETE' end,
    case when has_table_privilege(r, c.oid, 'truncate') then 'TRUNCATE' end,
    case when has_table_privilege(r, c.oid, 'references') then 'REFERENCES' end,
    case when has_table_privilege(r, c.oid, 'trigger') then 'TRIGGER' end,
    case when has_table_privilege(r, c.oid, 'maintain') then 'MAINTAIN' end) as privileges
  from pg_class c cross join unnest(array['anon', 'authenticated']) r
  where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p', 'v', 'm', 'f')) t
where privileges <> '' group by 1, 2 order by 1, 2;
select r as role, c.oid::regclass as sequence
from pg_class c cross join unnest(array['anon', 'authenticated']) r
where c.relnamespace = 'public'::regnamespace and c.relkind = 'S' and has_sequence_privilege(r, c.oid, 'usage,select,update') order by r, c.oid::regclass::text;

\echo '== 5. staff tables: whole-table read must be f; columns per role'
select c.relname, r as role, has_table_privilege(r, c.oid, 'select') as whole_table,
       string_agg(a.attname, ',' order by a.attnum) filter (where has_column_privilege(r, c.oid, a.attnum, 'select')) as can_select,
       string_agg(a.attname, ',' order by a.attnum) filter (where has_column_privilege(r, c.oid, a.attnum, 'insert')) as can_insert,
       string_agg(a.attname, ',' order by a.attnum) filter (where has_column_privilege(r, c.oid, a.attnum, 'update')) as can_update
from pg_class c join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
cross join unnest(array['anon', 'authenticated', 'service_role']) r
where c.relnamespace = 'public'::regnamespace and c.relname in ('office_users', 'lohn_users')
group by c.oid, c.relname, r order by 1, 2;

\echo '== 6. row security, views and policies'
select count(*) filter (where relkind in ('r', 'p')) as tables,
       count(*) filter (where relkind in ('r', 'p') and not relrowsecurity) as tables_without_rls,
       string_agg(relname, ', ') filter (where relkind in ('r', 'p') and not relrowsecurity) as names,
       string_agg(relname || coalesce(' ' || reloptions::text, ''), ', ') filter (where relkind in ('v', 'm')) as views
from pg_class where relnamespace = 'public'::regnamespace;
select schemaname, tablename, policyname, cmd, roles, qual, with_check from pg_policies order by 1, 2, 3;

\echo '== 7. SECURITY DEFINER functions: owner and search_path (every row should pin an empty path)'
select pg_get_userbyid(proowner) as owner, coalesce(array_to_string(proconfig, ';'), '<not set>') as settings, count(*)
from pg_proc where pronamespace = 'public'::regnamespace and prosecdef group by 1, 2 order by 1, 2;

\echo '== 8. default privileges, schema CREATE, event triggers'
select pg_get_userbyid(d.defaclrole) as creator, coalesce(n.nspname, '<all schemas>') as schema, d.defaclobjtype as type, d.defaclacl
from pg_default_acl d left join pg_namespace n on n.oid = d.defaclnamespace
where d.defaclnamespace = 0 or n.nspname = 'public' order by 1, 2, 3;
select r as role, has_schema_privilege(r, 'public', 'create') as can_create_in_public from unnest(array['anon', 'authenticated', 'service_role']) r;
select e.evtname, e.evtenabled, p.oid::regprocedure as function from pg_event_trigger e join pg_proc p on p.oid = e.evtfoid
where p.pronamespace = 'public'::regnamespace;

\echo '== 9. fingerprints: identical before and after (privileges are not part of them)'
select count(*) as functions, md5(string_agg(p.oid::regprocedure::text || pg_get_userbyid(p.proowner) || md5(pg_get_functiondef(p.oid)), ',' order by p.oid::regprocedure::text collate "C")) as definitions_and_owners
from pg_proc p where p.pronamespace = 'public'::regnamespace and p.prokind = 'f';
select md5(string_agg(c.relname || x.privilege_type, ',' order by c.relname collate "C", x.privilege_type)) as service_role_relation_grants
from pg_class c, aclexplode(c.relacl) x where c.relnamespace = 'public'::regnamespace and x.grantee = 'service_role'::regrole;
\echo '== 10. effective rights of service_role and of the owners of application objects (same rows the migration compares)'
-- Take this section once as a baseline before ANY owner statement and compare it after the owner step and after the
-- migration: an owner statement that removes a right held only through PUBLIC shows up here, not in section 9.
select kind, object, role, privilege from (
  with roles as (
    select r.rolname::text as rolname from pg_roles r
    where not r.rolsuper and r.rolname !~ '^pg_' and r.rolname not in ('anon', 'authenticated', 'authenticator')
      and (r.rolname = 'service_role'
           or r.oid in (select c.relowner from pg_class c where c.relnamespace = 'public'::regnamespace)
           or r.oid in (select p.proowner from pg_proc p where p.pronamespace = 'public'::regnamespace))
  )
  select 'relation'::text as kind, c.oid::regclass::text as object, r.rolname as role, p as privilege
  from pg_class c cross join roles r
  cross join unnest(array['select', 'insert', 'update', 'delete', 'truncate', 'references', 'trigger', 'maintain']) p
  where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p', 'v', 'm', 'f') and has_table_privilege(r.rolname, c.oid, p)
  union all
  select 'column', c.oid::regclass::text, r.rolname, p
  from pg_class c cross join roles r
  cross join unnest(array['select', 'insert', 'update', 'references']) p
  where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p', 'v', 'm', 'f') and has_any_column_privilege(r.rolname, c.oid, p)
  union all
  select 'sequence', c.oid::regclass::text, r.rolname, p
  from pg_class c cross join roles r cross join unnest(array['usage', 'select', 'update']) p
  where c.relnamespace = 'public'::regnamespace and c.relkind = 'S' and has_sequence_privilege(r.rolname, c.oid, p)
  union all
  select 'function', f.oid::regprocedure::text, r.rolname, 'execute'
  from pg_proc f cross join roles r
  where f.pronamespace = 'public'::regnamespace and f.prorettype not in ('trigger'::regtype, 'event_trigger'::regtype)
    and not exists (select 1 from pg_depend d where d.classid = 'pg_proc'::regclass and d.objid = f.oid and d.deptype = 'e')
    and has_function_privilege(r.rolname, f.oid, 'execute')
) e order by 1, 2, 3, 4;
rollback;
