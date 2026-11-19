-- Read-only fingerprint of a database: exact row counts of every base table in the application
-- and platform schemas, plus an md5 of every public function body and table signature.
-- Run the identical file against the source and against the restored copy and diff the output.
set default_transaction_read_only = on;
select 'COUNT ' || table_schema || '.' || table_name || ' ' ||
       (xpath('/row/c/text()', query_to_xml(format('select count(*) as c from %I.%I', table_schema, table_name), false, true, '')))[1]::text
from information_schema.tables
where table_schema in ('public', 'auth', 'storage') and table_type = 'BASE TABLE'
order by 1;
select 'FUNC ' || p.oid::regprocedure::text || ' ' || md5(pg_get_functiondef(p.oid))
from pg_proc p join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public' and p.prokind = 'f'
order by 1;
select 'TABLE ' || c.relname || ' ' || md5(string_agg(a.attname || ':' || format_type(a.atttypid, a.atttypmod) || ':' || a.attnotnull::text, ',' order by a.attnum))
from pg_class c join pg_namespace n on n.oid = c.relnamespace
join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
where n.nspname = 'public' and c.relkind = 'r'
group by c.relname
order by 1;
