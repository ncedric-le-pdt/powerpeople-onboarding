-- SEC-01 B: the privileges browser roles may hold in schema public. Prints one line per violation; no output = pass.
-- Independent of the migration's own check: it reads the access lists themselves (aclexplode), not has_*_privilege().
-- Allowed: authenticated may SELECT the listed columns of the two staff tables. Nothing else, for anon, authenticated
-- or PUBLIC, on any relation, column, sequence or function, and no default privilege of postgres for them.
with entries as (
  select 'relation' as kind, c.oid::regclass::text as object, null::text as col, a.grantee, a.privilege_type as priv
  from pg_class c, aclexplode(c.relacl) a
  where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p', 'v', 'm', 'f', 'S')
  union all
  select 'column', c.oid::regclass::text, t.attname, a.grantee, a.privilege_type
  from pg_class c join pg_attribute t on t.attrelid = c.oid and not t.attisdropped, aclexplode(t.attacl) a
  where c.relnamespace = 'public'::regnamespace
  union all
  select 'function', p.oid::regprocedure::text, null, a.grantee, a.privilege_type
  from pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
  where p.pronamespace = 'public'::regnamespace
    and not exists (select 1 from pg_depend d where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e')
  union all
  select 'default-privilege', pg_get_userbyid(d.defaclrole) || ' ' || d.defaclobjtype::text, null, a.grantee, a.privilege_type
  from pg_default_acl d, aclexplode(d.defaclacl) a
  where d.defaclrole = 'postgres'::regrole and d.defaclnamespace in (0, 'public'::regnamespace)
), allowed(object, col) as (
  values ('office_users', 'id'), ('office_users', 'full_name'), ('office_users', 'branch'), ('office_users', 'role'),
         ('lohn_users', 'id'), ('lohn_users', 'full_name'), ('lohn_users', 'branch')
)
select kind || ' ' || object || coalesce('.' || col, '') || ' ' || case grantee when 0 then 'PUBLIC' else pg_get_userbyid(grantee) end || ' ' || priv
from entries e
where grantee in (0, 'anon'::regrole, 'authenticated'::regrole)
  and not (kind = 'column' and priv = 'SELECT' and grantee = 'authenticated'::regrole
           and exists (select 1 from allowed a where a.object = e.object and a.col = e.col))
order by 1;
