-- SEC-01 B: browser roles keep only what the application needs from the database.
--
-- The application server reaches the database as service_role and, for the two staff self-reads, with the signed-in
-- user's own token. A database that kept Supabase's legacy default privileges still grants the browser roles (anon,
-- authenticated) broad rights on every table (down to TRUNCATE), on sequences and on a few functions. This migration
-- removes them. After it, the only privilege left to a browser role is: authenticated may read id, full_name, branch
-- (and, for office_users, role) of the two staff tables, and row security limits that to the user's own active row.
--
-- Privileges only: no object is redefined, no owner changes, no row changes. Idempotent. service_role and the owners of
-- the application objects must end with exactly the effective privileges they had on tables, columns, sequences and
-- callable functions, including rights held only through PUBLIC: this is checked.
--
-- Apply as postgres, in one transaction: psql -1 -v ON_ERROR_STOP=1. Any failed check rolls everything back.
-- A REVOKE issued by a role that neither owns an object nor made the grant only prints a warning and leaves the grant.
-- The first block therefore refuses to run when that would happen (for example for an object owned by supabase_admin)
-- and names what to run as the owner first: docs/sec-01b/rollout.md. Only objects that actually carry a browser or
-- PUBLIC grant are revoked, so an object owned by another role that carries none is never touched.

set local lock_timeout = '5s';

-- 1. Execution role and ownership.
do $$
declare
  v_bad text;
begin
  if current_user <> 'postgres' then
    raise exception 'SEC-01B: must run as postgres, not %', current_user;
  end if;
  select string_agg(distinct object || ' (grantor ' || pg_get_userbyid(grantor) || ')', ', ') into v_bad
  from (
    select c.oid::regclass::text as object, a.grantor, a.grantee
    from pg_class c, aclexplode(c.relacl) a where c.relnamespace = 'public'::regnamespace
    union all
    select c.oid::regclass::text || '.' || t.attname, a.grantor, a.grantee
    from pg_class c join pg_attribute t on t.attrelid = c.oid and not t.attisdropped, aclexplode(t.attacl) a
    where c.relnamespace = 'public'::regnamespace
    union all
    select p.oid::regprocedure::text, a.grantor, a.grantee
    from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
    where p.pronamespace = 'public'::regnamespace
      and not exists (select 1 from pg_depend d where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e')
  ) acl
  where (grantee = 0 or grantee in ('anon'::regrole, 'authenticated'::regrole))
    and not pg_has_role(current_user, grantor, 'usage');
  if v_bad is not null then
    raise exception 'SEC-01B: browser grants that postgres cannot revoke. Run the statements printed by docs/sec-01b/preflight.sql (section 1b) as the named grantor first: %', v_bad;
  end if;
end $$;

-- 2. What the roles that run application code can do today: service_role (the application server) and every
-- non-superuser role that owns an object in public (postgres: every SECURITY DEFINER body runs as its owner). Effective
-- rights, so rights held only through PUBLIC count: removing PUBLIC must not take one away. The Supabase service roles
-- (auth, storage, dashboard, ...) work in their own schemas and do not use application functions, so they are not part
-- of the comparison. Trigger and event trigger functions are left out: PostgreSQL does not check EXECUTE when a trigger
-- fires. docs/sec-01b/preflight.sql section 10 prints the same rows, so the owner can compare before any owner step.
create or replace temporary view sec01b_effective as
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
  and has_function_privilege(r.rolname, f.oid, 'execute');
create temporary table sec01b_effective_before on commit drop as select * from sec01b_effective;

-- 3. Tables, views, sequences: only those that carry a browser or PUBLIC grant (on the relation or on a column).
-- Revoking at relation level also removes column grants, so the staff self-reads are granted anew below.
do $$
declare
  r record;
begin
  for r in
    select c.oid::regclass as rel, c.relkind from pg_class c
    where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p', 'v', 'm', 'f', 'S')
      and (exists (select 1 from aclexplode(c.relacl) a where a.grantee = 0 or a.grantee in ('anon'::regrole, 'authenticated'::regrole))
           or exists (select 1 from pg_attribute t, aclexplode(t.attacl) a
                      where t.attrelid = c.oid and not t.attisdropped
                        and (a.grantee = 0 or a.grantee in ('anon'::regrole, 'authenticated'::regrole))))
  loop
    execute format('revoke all on %s %s from public, anon, authenticated',
                   case when r.relkind = 'S' then 'sequence' else 'table' end, r.rel);
  end loop;
end $$;
grant select (id, full_name, branch, role) on public.office_users to authenticated;
grant select (id, full_name, branch) on public.lohn_users to authenticated;

-- 4. Routines.
do $$
declare
  r record;
begin
  for r in
    select p.oid::regprocedure as fn from pg_proc p
    where p.pronamespace = 'public'::regnamespace and p.prokind in ('f', 'p')
      and not exists (select 1 from pg_depend d where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e')
      and (has_function_privilege('anon', p.oid, 'execute') or has_function_privilege('authenticated', p.oid, 'execute'))
  loop
    execute format('revoke all on routine %s from public, anon, authenticated', r.fn);
  end loop;
end $$;

-- 5. Future objects created by postgres, in public and in any schema. PostgreSQL's built-in EXECUTE for PUBLIC on new
-- functions stays: it cannot be removed per schema, and removing it for every schema would also close functions of
-- extensions that anon and authenticated call. Every migration keeps revoking it, and
-- tests/integration/database/browser-privileges.test.ts fails when one does not.
alter default privileges for role postgres in schema public revoke all on tables from anon, authenticated;
alter default privileges for role postgres in schema public revoke all on sequences from anon, authenticated;
alter default privileges for role postgres in schema public revoke all on functions from anon, authenticated;
alter default privileges for role postgres revoke all on tables from anon, authenticated;
alter default privileges for role postgres revoke all on sequences from anon, authenticated;
alter default privileges for role postgres revoke all on functions from anon, authenticated;

-- 6. Result. Nothing may remain except the two staff self-reads, and no other role may have lost anything.
do $$
declare
  v_bad text;
begin
  select string_agg(x, ', ') into v_bad from (
    select 'execute ' || p.oid::regprocedure::text as x from pg_proc p
    where p.pronamespace = 'public'::regnamespace
      and not exists (select 1 from pg_depend d where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e')
      and (has_function_privilege('anon', p.oid, 'execute') or has_function_privilege('authenticated', p.oid, 'execute'))
    union all
    select r || ' relation ' || c.relname from pg_class c cross join unnest(array['anon', 'authenticated']) r
    where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p', 'v', 'm', 'f')
      and (has_table_privilege(r, c.oid, 'select, insert, update, delete, truncate, references, trigger, maintain')
           or has_any_column_privilege(r, c.oid, 'insert, update, references')
           or ((r = 'anon' or c.relname not in ('office_users', 'lohn_users')) and has_any_column_privilege(r, c.oid, 'select')))
    union all
    select r || ' sequence ' || c.relname from pg_class c cross join unnest(array['anon', 'authenticated']) r
    where c.relnamespace = 'public'::regnamespace and c.relkind = 'S' and has_sequence_privilege(r, c.oid, 'usage, select, update')
    union all
    select 'staff column ' || c.relname || '.' || a.attname from pg_class c
    join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
    where c.relnamespace = 'public'::regnamespace and c.relname in ('office_users', 'lohn_users')
      and has_column_privilege('authenticated', c.oid, a.attnum, 'select')
          is distinct from (a.attname in ('id', 'full_name', 'branch') or (c.relname = 'office_users' and a.attname = 'role'))
    union all
    select 'default privilege of postgres, type ' || d.defaclobjtype::text from pg_default_acl d, aclexplode(d.defaclacl) a
    where d.defaclrole = 'postgres'::regrole and d.defaclnamespace in (0, 'public'::regnamespace)
      and a.grantee in ('anon'::regrole, 'authenticated'::regrole)
  ) t;
  if v_bad is not null then
    raise exception 'SEC-01B: unexpected privileges: %', v_bad;
  end if;

  select string_agg(distinct kind || ' ' || object || ' ' || role || ' ' || privilege, ', ') into v_bad from (
    select kind, object, role, privilege from sec01b_effective_before
    except
    select kind, object, role, privilege from sec01b_effective
  ) lost;
  if v_bad is not null then
    raise exception 'SEC-01B: a role that runs application code would lose privileges (kind, object, role, privilege): %. A right held only through PUBLIC: grant it to that role explicitly first', v_bad;
  end if;
end $$;
