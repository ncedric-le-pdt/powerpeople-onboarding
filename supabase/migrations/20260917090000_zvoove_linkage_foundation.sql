-- Zvoove integration — linkage schema & office→branch mapping foundation
-- (Ticket T1).
--
-- Scope is deliberately narrow: durable identity linkage between a
-- PowerPeople applicant and its Zvoove Temp-Staffing-DE identity, plus
-- the Zvoove office → PowerPeople branch mapping that linkage depends
-- on. No HTTP client, no automatic import/polling, no invitation email,
-- no export/audit state — those belong to their own later tickets and
-- must not be modeled here prematurely.
--
-- Confirmed business rule (architecture review): Zvoove's Personalnummer
-- is stable across a person's Bewerber → Mitarbeiter transition, so it
-- is the authoritative business-identity linkage PowerPeople stores.
-- The Zvoove API resource id happens to equal the Personalnummer for
-- every record observed so far, but the two are conceptually different
-- (business identifier vs. integration/API identifier) and must not be
-- hard-coded as permanently equal — zvoove_resource_id is therefore a
-- separate, nullable, cached column that a future resolver (not part of
-- this ticket) may populate/refresh, never derived from personalnummer
-- by this migration.

-- ---------------------------------------------------------------------
-- zvoove_office_branches
-- Small, ops-managed config table (seeded here, extended by future
-- migrations as new Zvoove offices come online) — not written to by
-- application code, so service_role gets SELECT only, matching this
-- table's role as static lookup data rather than a business table.
-- ---------------------------------------------------------------------
create table public.zvoove_office_branches (
  zvoove_office_id integer primary key,
  branch public.branch_enum not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  -- Composite unique, in addition to the primary key, purely so
  -- zvoove_links can carry a composite foreign key against
  -- (zvoove_office_id, branch) below — Postgres requires the referenced
  -- side to have a unique constraint on exactly those columns, and the
  -- primary key alone (zvoove_office_id only) doesn't satisfy that.
  constraint zvoove_office_branches_office_branch_key unique (zvoove_office_id, branch)
);

create trigger set_zvoove_office_branches_updated_at
  before update on public.zvoove_office_branches
  for each row
  execute function set_updated_at();

alter table public.zvoove_office_branches enable row level security;

-- Confirmed initial mapping: Zvoove office 100 is Mannheim. Adding a
-- new branch/office later is one more row here, not an application
-- code change.
insert into public.zvoove_office_branches (zvoove_office_id, branch)
values (100, 'Mannheim');

grant select (zvoove_office_id, branch, created_at, updated_at)
  on public.zvoove_office_branches to service_role;

-- ---------------------------------------------------------------------
-- applicant_profiles: composite unique needed as an FK target.
-- Enforces, at the database level, that a zvoove_links row can never
-- disagree with the applicant's own current branch — see
-- zvoove_links_applicant_branch_fkey below. applicant_id is already
-- this table's primary key (and therefore already unique on its own);
-- this adds a second, wider unique constraint so (applicant_id, branch)
-- can be referenced by a composite foreign key. It has no effect on any
-- existing query or write path — update_personal_data can still set
-- branch freely for any applicant with no zvoove_links row. Only once a
-- zvoove_links row exists does changing that applicant's branch become
-- impossible without first updating (or removing) the link, by ordinary
-- foreign-key semantics (ON UPDATE NO ACTION, the default) — a
-- deliberate consequence, not an oversight: an applicant's branch must
-- not silently drift out from under an active Zvoove linkage.
alter table public.applicant_profiles
  add constraint applicant_profiles_applicant_id_branch_key unique (applicant_id, branch);

-- ---------------------------------------------------------------------
-- zvoove_links
-- One row per PowerPeople applicant that has a Zvoove identity.
-- Identity/linkage only — no import state, no invitation state, no
-- export/audit state. Those are purpose-built tables for their own
-- tickets (T3+), matching this codebase's established convention of
-- small, single-purpose tables over one broad one.
-- ---------------------------------------------------------------------
create table public.zvoove_links (
  id uuid primary key default gen_random_uuid(),
  applicant_id uuid not null
    references public.applicants (id) on delete cascade,
  -- Stable business identity (confirmed requirement). Stored verbatim —
  -- never lower-cased/trimmed/reformatted — so it can never silently
  -- diverge from what Zvoove itself considers the Personalnummer.
  personalnummer text not null
    check (length(btrim(personalnummer)) > 0),
  -- Two-value, integration-specific field: a CHECK constraint, not a
  -- new native enum type, matching this codebase's own established
  -- convention for closed vocabularies scoped to one feature (see
  -- belehrung_type/delivery_status/return_status in
  -- 20260907090000_belehrungen_data_model.sql) rather than the
  -- Postgres-native-enum convention reserved for cross-feature/global
  -- vocabularies like branch_enum.
  resource_type text not null
    check (resource_type in ('candidate', 'employee')),
  -- Cached API resource id. Nullable and deliberately never required or
  -- derived by this migration or its RPCs — no resolver exists yet
  -- (future ticket). No uniqueness constraint: nothing here has
  -- demonstrated that Zvoove resource ids are themselves globally
  -- unique across candidate and employee, and personalnummer already
  -- carries the uniqueness guarantee this table needs.
  zvoove_resource_id text,
  zvoove_office_id integer not null,
  branch public.branch_enum not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint zvoove_links_applicant_id_key unique (applicant_id),
  constraint zvoove_links_personalnummer_key unique (personalnummer),
  -- DB-enforced office/branch consistency: a row can only claim
  -- (zvoove_office_id, branch) if that exact pair already exists in
  -- zvoove_office_branches — an unmapped office id, or a mismatched
  -- branch for a known office id (e.g. office 100 with branch
  -- 'Hannover'), is rejected by Postgres itself, not left to
  -- application-code discipline.
  constraint zvoove_links_office_branch_fkey
    foreign key (zvoove_office_id, branch)
    references public.zvoove_office_branches (zvoove_office_id, branch),
  -- DB-enforced applicant/branch consistency: a row's branch must equal
  -- the linked applicant's own applicant_profiles.branch at all times —
  -- cross-branch linkage (e.g. a Mannheim applicant linked through a
  -- Hannover-mapped Zvoove office) is impossible by construction, not
  -- merely checked in application code.
  constraint zvoove_links_applicant_branch_fkey
    foreign key (applicant_id, branch)
    references public.applicant_profiles (applicant_id, branch)
);

create index idx_zvoove_links_zvoove_office_id on public.zvoove_links (zvoove_office_id);

create trigger set_zvoove_links_updated_at
  before update on public.zvoove_links
  for each row
  execute function set_updated_at();

alter table public.zvoove_links enable row level security;

-- No applicant-facing or Office-facing policy — same posture as every
-- other business table in this schema (RLS enabled, zero policies,
-- access exclusively through service_role-executed SECURITY DEFINER
-- RPCs below). Personalnummer and the cached Zvoove resource id must
-- never become applicant-readable; keeping this table on the same
-- service-role-only rail as applicant_recovery_tokens/applicant_documents
-- means no applicant-facing code path can reach it even by mistake
-- without deliberately using the admin/service-role client outside its
-- own established lib/applicants/* conventions.
grant select (
  id, applicant_id, personalnummer, resource_type, zvoove_resource_id,
  zvoove_office_id, branch, created_at, updated_at
) on public.zvoove_links to service_role;

-- ---------------------------------------------------------------------
-- zvoove_create_link
-- Creates the linkage row for an applicant that already has a branch
-- set (Personal Data step already completed, or — for a future
-- Zvoove-triggered import — set in the same transaction as this call by
-- that later ticket's own RPC). Branch is deliberately NOT a caller-
-- supplied parameter: it is always read from the applicant's own
-- applicant_profiles.branch, so a caller can never assert a branch that
-- disagrees with the applicant's actual one — the composite foreign
-- keys above are a database-level backstop for this same invariant, not
-- the only line of defense.
--
-- Service-role only (see grants below) — this is infrastructure for
-- future trusted server-side services (import, export), never reachable
-- from a browser/applicant/office session directly. Do not add this
-- function name to any client-facing allowlist.
-- ---------------------------------------------------------------------
create function public.zvoove_create_link(
  p_applicant_id uuid,
  p_personalnummer text,
  p_resource_type text,
  p_zvoove_resource_id text,
  p_zvoove_office_id integer
)
returns table (
  id uuid,
  applicant_id uuid,
  personalnummer text,
  resource_type text,
  zvoove_resource_id text,
  zvoove_office_id integer,
  branch public.branch_enum,
  created_at timestamptz,
  updated_at timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_branch public.branch_enum;
begin
  select p.branch into v_branch
  from public.applicant_profiles p
  where p.applicant_id = p_applicant_id;

  if not found then
    raise exception 'applicant profile not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  if v_branch is null then
    raise exception 'applicant branch is not set'
      using errcode = 'P0004';
  end if;

  if p_resource_type not in ('candidate', 'employee') then
    raise exception 'resource_type must be candidate or employee'
      using errcode = 'P0004';
  end if;

  if p_personalnummer is null or length(btrim(p_personalnummer)) = 0 then
    raise exception 'personalnummer must not be blank'
      using errcode = 'P0004';
  end if;

  begin
    insert into public.zvoove_links (
      applicant_id, personalnummer, resource_type, zvoove_resource_id,
      zvoove_office_id, branch
    ) values (
      p_applicant_id, p_personalnummer, p_resource_type, p_zvoove_resource_id,
      p_zvoove_office_id, v_branch
    );
  exception
    when unique_violation then
      raise exception 'applicant or personalnummer is already linked to zvoove'
        using errcode = 'P0003';
    when foreign_key_violation then
      raise exception 'zvoove office is not mapped to this applicant''s branch'
        using errcode = 'P0004';
  end;

  return query
  select l.id, l.applicant_id, l.personalnummer, l.resource_type, l.zvoove_resource_id,
    l.zvoove_office_id, l.branch, l.created_at, l.updated_at
  from public.zvoove_links l
  where l.applicant_id = p_applicant_id;
end;
$$;

revoke all on function public.zvoove_create_link(uuid, text, text, text, integer) from public;
revoke all on function public.zvoove_create_link(uuid, text, text, text, integer) from anon;
revoke all on function public.zvoove_create_link(uuid, text, text, text, integer) from authenticated;
grant execute on function public.zvoove_create_link(uuid, text, text, text, integer) to service_role;

-- ---------------------------------------------------------------------
-- zvoove_get_link_by_personalnummer
-- Zero-or-one-row lookup for future server-side idempotency checks
-- (e.g. "has this Zvoove candidate already been imported?") — returns
-- an empty result rather than raising when no link exists, since
-- absence is an ordinary, expected outcome here, not an error.
-- ---------------------------------------------------------------------
create function public.zvoove_get_link_by_personalnummer(
  p_personalnummer text
)
returns table (
  id uuid,
  applicant_id uuid,
  personalnummer text,
  resource_type text,
  zvoove_resource_id text,
  zvoove_office_id integer,
  branch public.branch_enum,
  created_at timestamptz,
  updated_at timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
begin
  return query
  select l.id, l.applicant_id, l.personalnummer, l.resource_type, l.zvoove_resource_id,
    l.zvoove_office_id, l.branch, l.created_at, l.updated_at
  from public.zvoove_links l
  where l.personalnummer = p_personalnummer;
end;
$$;

revoke all on function public.zvoove_get_link_by_personalnummer(text) from public;
revoke all on function public.zvoove_get_link_by_personalnummer(text) from anon;
revoke all on function public.zvoove_get_link_by_personalnummer(text) from authenticated;
grant execute on function public.zvoove_get_link_by_personalnummer(text) to service_role;

-- ---------------------------------------------------------------------
-- zvoove_get_link_by_applicant
-- Zero-or-one-row lookup for future Office/export use, resolving
-- linkage from an already-authenticated/authorized applicant_id. Not
-- branch-scoped itself (no p_office_branch parameter) — this is raw
-- linkage infrastructure for trusted server-side callers, matching the
-- ticket's "narrow RPC access" instruction; a future Office-facing
-- export RPC (its own ticket) is expected to wrap this with the same
-- p_office_branch enforcement every other office_* RPC already has,
-- rather than this foundation ticket anticipating that shape.
-- ---------------------------------------------------------------------
create function public.zvoove_get_link_by_applicant(
  p_applicant_id uuid
)
returns table (
  id uuid,
  applicant_id uuid,
  personalnummer text,
  resource_type text,
  zvoove_resource_id text,
  zvoove_office_id integer,
  branch public.branch_enum,
  created_at timestamptz,
  updated_at timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
begin
  return query
  select l.id, l.applicant_id, l.personalnummer, l.resource_type, l.zvoove_resource_id,
    l.zvoove_office_id, l.branch, l.created_at, l.updated_at
  from public.zvoove_links l
  where l.applicant_id = p_applicant_id;
end;
$$;

revoke all on function public.zvoove_get_link_by_applicant(uuid) from public;
revoke all on function public.zvoove_get_link_by_applicant(uuid) from anon;
revoke all on function public.zvoove_get_link_by_applicant(uuid) from authenticated;
grant execute on function public.zvoove_get_link_by_applicant(uuid) to service_role;

-- ---------------------------------------------------------------------
-- zvoove_update_link_resource
-- Updates only the cached resource_type/zvoove_resource_id columns for
-- an existing link, keyed by applicant_id — the PowerPeople-owned
-- linkage identity, not personalnummer. personalnummer remains the
-- stable Zvoove-side business identifier (and stays unique), but this
-- RPC mutates PowerPeople's own stored integration relationship, and
-- the future resolver/export service that calls it will always be
-- operating in the context of a known PowerPeople applicant, so the
-- mutation handle is applicant_id, not an external business identifier.
-- applicant_id, personalnummer, zvoove_office_id, and branch are never
-- changed by this function — only resource_type, zvoove_resource_id,
-- and (via the existing trigger) updated_at. Does not implement any
-- candidate/employee detection itself — it only records whatever a
-- future resolver has already determined.
-- ---------------------------------------------------------------------
create function public.zvoove_update_link_resource(
  p_applicant_id uuid,
  p_resource_type text,
  p_zvoove_resource_id text
)
returns table (
  id uuid,
  applicant_id uuid,
  personalnummer text,
  resource_type text,
  zvoove_resource_id text,
  zvoove_office_id integer,
  branch public.branch_enum,
  created_at timestamptz,
  updated_at timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_resource_type not in ('candidate', 'employee') then
    raise exception 'resource_type must be candidate or employee'
      using errcode = 'P0004';
  end if;

  update public.zvoove_links l
  set
    resource_type = p_resource_type,
    zvoove_resource_id = p_zvoove_resource_id
  where l.applicant_id = p_applicant_id;

  if not found then
    raise exception 'zvoove link not found for applicant %', p_applicant_id
      using errcode = 'P0002';
  end if;

  return query
  select l.id, l.applicant_id, l.personalnummer, l.resource_type, l.zvoove_resource_id,
    l.zvoove_office_id, l.branch, l.created_at, l.updated_at
  from public.zvoove_links l
  where l.applicant_id = p_applicant_id;
end;
$$;

revoke all on function public.zvoove_update_link_resource(uuid, text, text) from public;
revoke all on function public.zvoove_update_link_resource(uuid, text, text) from anon;
revoke all on function public.zvoove_update_link_resource(uuid, text, text) from authenticated;
grant execute on function public.zvoove_update_link_resource(uuid, text, text) to service_role;
