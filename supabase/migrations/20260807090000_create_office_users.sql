-- Office authorization allowlist (Ticket 5.13.1).
--
-- Office staff authenticate via Supabase Auth (a real auth.users row —
-- unlike applicants, who never get one; see lib/applicants/* for that
-- entirely separate, token-based system). Authentication alone is not
-- authorization: a Supabase Auth account only grants access to the
-- Office area if it also has a matching row here. Provisioning
-- (inserting rows into this table) is out of scope for this ticket —
-- office-user management is a later ticket — so there are deliberately
-- no INSERT/UPDATE/DELETE policies for `authenticated`; rows are created
-- only by a privileged (service-role) actor for now.
--
-- id both the primary key and the foreign key to auth.users, exactly
-- like applicant_profiles' relationship to applicants — a strict
-- one-to-one between a Supabase Auth account and its office profile.

create table office_users (
  id uuid primary key
    references auth.users (id) on delete cascade,
  full_name text not null,
  created_at timestamptz not null default now()
);

alter table office_users enable row level security;

-- Enabling RLS does not itself grant anything (confirmed by
-- 20260728142500_grant_applicants_select_service_role.sql's own root-
-- cause note for the exact same mistake on public.applicants) — RLS only
-- restricts rows for a role that already holds the underlying table
-- privilege. Without this grant, `authenticated` would get a bare
-- insufficient_privilege (42501) error even for its own row, before RLS
-- ever gets a chance to evaluate. Column-level, and only the two columns
-- lib/office/authorization.ts's checkOfficeAuthorization() actually
-- reads — same narrow-grant convention as every applicant_profiles
-- access migration.
grant select (id, full_name) on office_users to authenticated;

-- service_role bypasses RLS (lib/supabase/admin.ts's own comment
-- confirms this project relies on that), but bypassing RLS is not the
-- same as holding the underlying table privilege — the same
-- insufficient_privilege gap applies here too. Needed for provisioning
-- (out of scope as a feature this ticket, but the local/test fixture
-- path in tests/helpers/office-fixtures.ts upserts through this exact
-- client, and any real manual provisioning would too). full_name is the
-- only column ever written explicitly on INSERT — id comes from
-- auth.users via the FK and created_at has a default. SELECT is also
-- required here, confirmed empirically: `INSERT ... ON CONFLICT DO
-- UPDATE` (upsert) needs it in addition to INSERT/UPDATE, since
-- evaluating the conflict target and building the UPDATE reads the
-- existing row. UPDATE on `id` is also required, also confirmed
-- empirically: PostgREST's merge-duplicates upsert puts every payload
-- column — including the conflict/PK column itself — in the DO UPDATE
-- SET clause (id = excluded.id, a harmless no-op self-assignment since
-- id is the conflict target), and Postgres checks UPDATE privilege on
-- any column named in a SET clause even when the assigned value can't
-- actually change it.
grant select (id, full_name), insert (id, full_name), update (id, full_name)
  on office_users to service_role;

-- A signed-in office user may read only their own row — enough for the
-- login/session authorization check this ticket needs. No policy grants
-- reading other rows; a future office-user-management ticket adds that
-- deliberately, scoped to whatever admin capability it introduces.
create policy "office users can read own row"
  on office_users
  for select
  to authenticated
  using (auth.uid() = id);
