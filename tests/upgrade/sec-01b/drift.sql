-- ISOLATED LOCAL DATABASES ONLY. Never run on production. Run as postgres. Recreates what the owner found in
-- production: Supabase's legacy default privileges, broad browser grants on application tables, sequences and the
-- functions that survived SEC-01 A, and a stand-in for the platform function rls_auto_enable() (no event trigger).
-- The two staff tables keep their column grants, as in production. Idempotent.
alter default privileges for role postgres in schema public grant all on tables to anon, authenticated, service_role;
alter default privileges for role postgres in schema public grant all on sequences to anon, authenticated, service_role;
alter default privileges for role postgres in schema public grant all on functions to anon, authenticated, service_role;

create or replace function public.rls_auto_enable() returns event_trigger language plpgsql security definer set search_path = pg_catalog as $$
declare r record;
begin
  for r in select * from pg_event_trigger_ddl_commands() where command_tag = 'CREATE TABLE' and schema_name = 'public' loop
    execute format('alter table %s enable row level security', r.object_identity);
  end loop;
end $$;

do $$
declare
  r record;
begin
  for r in select c.oid::regclass as rel from pg_class c
           where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p') and c.relname not in ('office_users', 'lohn_users')
  loop
    execute format('grant all on table %s to anon, authenticated', r.rel);
  end loop;
  for r in select c.oid::regclass as rel from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind = 'S' loop
    execute format('grant all on sequence %s to anon, authenticated', r.rel);
  end loop;
end $$;

-- Further shapes: PUBLIC table and sequence grants, a column grant on an application table, a view, a materialized
-- view, a procedure and an aggregate-free routine with PUBLIC execute.
create table if not exists public.sec01b_drift_public_table (id serial primary key);
grant all on table public.sec01b_drift_public_table to public;
grant all on sequence public.sec01b_drift_public_table_id_seq to public;
grant select (id) on table public.applicant_documents to authenticated;
create or replace view public.sec01b_drift_view as select id from public.applicants;
grant all on public.sec01b_drift_view to anon, authenticated, public;
create materialized view if not exists public.sec01b_drift_matview as select id from public.applicants;
grant all on public.sec01b_drift_matview to anon, authenticated;
create or replace procedure public.sec01b_drift_procedure() language sql as 'select 1';
grant execute on procedure public.sec01b_drift_procedure() to public, anon, authenticated;

grant execute on function public.derive_is_eu_citizen_from_nationality(text), public.set_updated_at(), public.rls_auto_enable()
  to public, anon, authenticated;
