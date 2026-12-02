-- SEC-01 B2, OPTIONAL and separate from the migration. Run as supabase_admin (platform-owned; an image upgrade can
-- reset it):
--   docker exec -i supabase-db psql -U supabase_admin -d postgres -X -1 -v ON_ERROR_STOP=1 < owner-b2-supabase-admin-defaults.sql
-- Objects that supabase_admin creates in public from now on (for example through a Studio session that connects as
-- that role: unverified) no longer give anon and authenticated any right. Existing objects are not touched.
-- Only schema public: defaults for other schemas (auth, storage, realtime) belong to Supabase's own services and are
-- not touched. If preflight section 8 shows an entry for supabase_admin in '<all schemas>', stop and ask: it also reaches
-- new objects in public and needs a separate decision.
-- Undo: grant the same privileges again with `alter default privileges ... grant`.
alter default privileges for role supabase_admin in schema public revoke all on tables from anon, authenticated;
alter default privileges for role supabase_admin in schema public revoke all on sequences from anon, authenticated;
alter default privileges for role supabase_admin in schema public revoke all on functions from anon, authenticated;
