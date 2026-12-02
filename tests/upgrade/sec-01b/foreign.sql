-- ISOLATED LOCAL DATABASES ONLY. Run as supabase_admin. Recreates the production situation behind the ADM-01 apply
-- failure: application objects owned by supabase_admin. Supabase's default privileges for that role give the browser
-- roles rights on them, and postgres cannot revoke those.
alter default privileges for role supabase_admin in schema public grant all on tables to anon, authenticated, service_role;
alter default privileges for role supabase_admin in schema public grant all on functions to anon, authenticated, service_role;
create table if not exists public.sec01b_foreign_table (id int primary key);
create or replace function public.sec01b_foreign_function() returns int language sql security definer set search_path = '' as 'select 1';
grant all on table public.sec01b_foreign_table to anon, authenticated;
grant execute on function public.sec01b_foreign_function() to public, anon, authenticated;

-- An object owned by supabase_admin that carries NO browser grant and on which postgres holds nothing: a blanket
-- REVOKE over the schema would fail on it ("permission denied"); the migration must not touch it.
create table if not exists public.sec01b_foreign_quiet (id int);
revoke all on table public.sec01b_foreign_quiet from public, anon, authenticated, service_role, postgres;
-- A function whose only grant, besides the owner's, is PUBLIC: removing PUBLIC would take the right away from every
-- other role. The preflight must show it with an empty other_grantees.
create or replace function public.sec01b_foreign_public_only() returns int language sql security definer set search_path = '' as 'select 2';
revoke all on function public.sec01b_foreign_public_only() from postgres, service_role, anon, authenticated;
