set default_transaction_read_only = on;
select 'F '||p.oid::regprocedure::text||' '||md5(pg_get_functiondef(p.oid)) from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public' and p.prokind='f' order by 1;
select 'T '||c.relname||' '||md5(string_agg(a.attname||':'||format_type(a.atttypid,a.atttypmod)||':'||a.attnotnull::text, ',' order by a.attnum)) from pg_class c join pg_namespace n on n.oid=c.relnamespace join pg_attribute a on a.attrelid=c.oid and a.attnum>0 and not a.attisdropped where n.nspname='public' and c.relkind='r' group by c.relname order by 1;
select 'G '||tgrelid::regclass::text||' '||tgname from pg_trigger where not tgisinternal order by 1;
select 'V '||version();
