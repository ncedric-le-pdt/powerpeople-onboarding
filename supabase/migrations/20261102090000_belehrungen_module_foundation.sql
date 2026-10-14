-- Belehrungen module foundation (B1).
--
-- The Office module "Belehrungen" replaces the earlier PDF-based
-- Belehrungen workflow (20260907090000_belehrungen_data_model.sql) with a
-- video-based employee instruction system. B1 lays the foundation only:
-- the read side of the Office module plus the additive schema for the
-- future workflow. No video content, questionnaire, email or renewal job
-- exists yet, and nothing here writes any row.
--
-- Purely additive. No existing table, column, constraint, grant or
-- function is modified. The four tables from 20260907090000
-- (applicant_belehrungen, belehrung_returns, belehrung_send_attempts,
-- belehrung_return_tokens) are left exactly as they are: they hold the
-- PDF-era model and may contain production rows, so they are neither
-- dropped nor reused. The new module does not read or write them.
--
-- What "Exportiert" means. An applicant is a confirmed Zvoove export when
-- applicant_zvoove_export_attempts holds a FULL-scope attempt that ended
-- 'success', 'already_current' or 'partial_success' — exactly the three
-- outcomes zvoove_export_finalize_attempt moves the workflow to
-- 'exported' on. A clicked export button, a ZIP export, a pending/failed
-- attempt or a manually entered Personalnummer is not evidence. The
-- Personalnummer is read from zvoove_links (unique per applicant, the
-- single source of truth) and never copied, so it cannot drift.
--
-- The list of exported employees is derived live from that evidence
-- (internal_belehrung_confirmed_exports) rather than mirrored into a
-- table: there is no sync job to fall behind and no second record that
-- could duplicate an employee. Old and new exports are covered
-- identically.
--
-- Future status model (belehrung_cycles / belehrung_invitations):
--   Confirmed Zvoove export -> invitation email -> Folgebelehrung ->
--   Sicherheitsbelehrung -> final submission -> annual renewal.
--   * belehrung_cycles: one row per renewal period per applicant.
--     origin 'initial' | 'annual' | 'manual_early' (manual early renewal
--     is a new cycle, never an edit of an old one, so completed cycles
--     are an immutable history of completion dates). At most one
--     unsubmitted cycle per applicant. A cycle can only be created for a
--     confirmed-export applicant (trigger below).
--   * Progress lives on the cycle: folgebelehrung_completed_at,
--     sicherheitsbelehrung_completed_at, submitted_at, and
--     next_renewal_due_on (set at submission).
--   * belehrung_invitations: append-only sending history per cycle.
--   * No questionnaire answers are stored anywhere.
--   The cycle status maps to the dashboard cards one-to-one:
--     'invited'     -> Geschickt   (invitation sent, nothing completed yet)
--     'in_progress' -> Noch offen  (at least one instruction started/done)
--     'submitted'   -> Abgegeben
--   'pending' is a cycle created but not yet invited; it appears under
--   Exportiert only. Until the workflow tickets exist these tables are
--   empty and the three views correctly show their empty state.
--
-- Invitation policy (B1 builds no sending; this is the schema B2/B5 rely on).
--   * B2: MANUAL invitations — Office selects one or many Exportiert
--     employees and sends. B5 (later, optional): AUTOMATIC invitations
--     on a confirmed export. Manual stays available when automation is on.
--   * belehrung_settings is a one-row table; automatic_invitations_enabled
--     is FALSE and nothing in B1 can change it (no write grant, no RPC).
--     automatic_enabled_at records the moment automation was switched on,
--     so B5 can only act on exports confirmed AFTER that instant — it can
--     never retroactively invite previously exported employees.
--   * Duplicate prevention is a database guarantee, not application
--     discipline: at most one live ('pending' or 'sent') invitation per
--     cycle (partial unique index), and invitations carry an optional
--     unique idempotency_key (e.g. 'auto:<export attempt id>') so a
--     retried automatic trigger or a double-clicked bulk send inserts
--     the same row at most once.
--   * invitations.trigger records 'manual' vs 'automatic' for the history.
--
-- Security. Both tables: RLS enabled, no policy, all default privileges
-- revoked (new public tables otherwise grant full CRUD to anon,
-- authenticated and service_role; service_role has BYPASSRLS so only an
-- explicit REVOKE narrows it). service_role gets SELECT only; every
-- write belongs to a future SECURITY DEFINER RPC. Neither table holds
-- applicant PII (no name, email or phone) — identity is the applicant_id
-- reference. The three Office RPCs are SECURITY DEFINER, executable by
-- service_role only, and branch-scoped inside the function: an unknown
-- applicant, another branch's applicant and a non-exported applicant are
-- all the same P0002, so none can be told apart.

-- ---------------------------------------------------------------------
-- 1) belehrung_cycles
-- ---------------------------------------------------------------------
create table public.belehrung_cycles (
  id uuid primary key default gen_random_uuid(),
  -- RESTRICT, as on applicant_belehrungen: an instruction record is
  -- compliance evidence and must not vanish with an applicant delete.
  applicant_id uuid not null
    references public.applicants (id) on delete restrict,
  cycle_number integer not null
    check (cycle_number >= 1),
  origin text not null
    check (origin in ('initial', 'annual', 'manual_early')),
  status text not null default 'pending'
    check (status in ('pending', 'invited', 'in_progress', 'submitted')),
  -- Start of the renewal period this cycle covers.
  period_start date not null,
  folgebelehrung_completed_at timestamptz,
  sicherheitsbelehrung_completed_at timestamptz,
  submitted_at timestamptz,
  -- Set when the cycle is submitted; the date the next cycle is due.
  next_renewal_due_on date,
  -- Audit only: who triggered a manual early renewal (null = system).
  created_by uuid
    references auth.users (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint belehrung_cycles_applicant_cycle_number_key
    unique (applicant_id, cycle_number),
  -- A cycle is only 'submitted' once both instructions are completed,
  -- and the submission fields exist exactly then.
  constraint belehrung_cycles_submission_consistency check (
    (status = 'submitted'
      and submitted_at is not null
      and folgebelehrung_completed_at is not null
      and sicherheitsbelehrung_completed_at is not null
      and next_renewal_due_on is not null)
    or (status <> 'submitted'
      and submitted_at is null
      and next_renewal_due_on is null)
  )
);

-- At most one open (unsubmitted) cycle per applicant: no duplicate
-- concurrent cycles, and a manual early renewal cannot stack on top of a
-- cycle that is still running.
create unique index belehrung_cycles_one_open_per_applicant
  on public.belehrung_cycles (applicant_id)
  where status <> 'submitted';

create index idx_belehrung_cycles_status
  on public.belehrung_cycles (status);

create trigger set_belehrung_cycles_updated_at
  before update on public.belehrung_cycles
  for each row
  execute function set_updated_at();

alter table public.belehrung_cycles enable row level security;

revoke all on table public.belehrung_cycles from public;
revoke all on table public.belehrung_cycles from anon;
revoke all on table public.belehrung_cycles from authenticated;
revoke all on table public.belehrung_cycles from service_role;

grant select on public.belehrung_cycles to service_role;

-- ---------------------------------------------------------------------
-- 2) belehrung_invitations — append-only sending history per cycle.
-- ---------------------------------------------------------------------
create table public.belehrung_invitations (
  id uuid primary key default gen_random_uuid(),
  cycle_id uuid not null
    references public.belehrung_cycles (id) on delete cascade,
  status text not null default 'pending'
    check (status in ('pending', 'sent', 'failed')),
  trigger text not null default 'manual'
    check (trigger in ('manual', 'automatic')),
  -- Retry-safe key chosen by the sender (null = no key). Unique, so the
  -- same logical send can be recorded at most once.
  idempotency_key text
    check (idempotency_key is null or length(btrim(idempotency_key)) > 0),
  attempted_at timestamptz not null default now(),
  sent_at timestamptz,
  error_code text,
  -- Audit only: the Office user who triggered a manual send; null for an
  -- automatic send.
  initiated_by uuid
    references auth.users (id) on delete set null,
  created_at timestamptz not null default now(),
  constraint belehrung_invitations_status_consistency check (
    (status = 'sent' and sent_at is not null)
    or (status <> 'sent' and sent_at is null)
  )
);

-- One live invitation per cycle: a pending or already-sent invitation
-- blocks a second one. A 'failed' attempt does not, so a retry is allowed.
create unique index belehrung_invitations_one_live_per_cycle
  on public.belehrung_invitations (cycle_id)
  where status in ('pending', 'sent');

create unique index belehrung_invitations_idempotency_key_key
  on public.belehrung_invitations (idempotency_key)
  where idempotency_key is not null;

create index idx_belehrung_invitations_cycle_id_attempted_at
  on public.belehrung_invitations (cycle_id, attempted_at desc);

alter table public.belehrung_invitations enable row level security;

revoke all on table public.belehrung_invitations from public;
revoke all on table public.belehrung_invitations from anon;
revoke all on table public.belehrung_invitations from authenticated;
revoke all on table public.belehrung_invitations from service_role;

grant select on public.belehrung_invitations to service_role;

-- ---------------------------------------------------------------------
-- 2b) belehrung_settings — single-row module settings.
-- ---------------------------------------------------------------------
create table public.belehrung_settings (
  singleton boolean primary key default true check (singleton),
  -- OFF by default; only an explicit future activation may change it.
  automatic_invitations_enabled boolean not null default false,
  -- When automation was switched on. Automatic invitations may only be
  -- considered for exports confirmed at or after this instant.
  automatic_enabled_at timestamptz,
  automatic_enabled_by uuid
    references auth.users (id) on delete set null,
  updated_at timestamptz not null default now(),
  constraint belehrung_settings_enabled_has_timestamp check (
    (automatic_invitations_enabled and automatic_enabled_at is not null)
    or (not automatic_invitations_enabled)
  )
);

insert into public.belehrung_settings (singleton) values (true);

create trigger set_belehrung_settings_updated_at
  before update on public.belehrung_settings
  for each row
  execute function set_updated_at();

alter table public.belehrung_settings enable row level security;

revoke all on table public.belehrung_settings from public;
revoke all on table public.belehrung_settings from anon;
revoke all on table public.belehrung_settings from authenticated;
revoke all on table public.belehrung_settings from service_role;

grant select on public.belehrung_settings to service_role;

-- ---------------------------------------------------------------------
-- 3) Confirmed-export evidence.
-- ---------------------------------------------------------------------
-- internal_*: not callable by anyone but other SECURITY DEFINER
-- functions (execute revoked from every role).
create function public.internal_belehrung_confirmed_exports(p_branch public.branch_enum)
returns table (
  applicant_id uuid,
  personalnummer text,
  exported_at timestamptz
)
language sql
stable
security definer
set search_path = ''
as $$
  select a.id, l.personalnummer, ev.first_confirmed_at
  from public.applicants a
  join public.applicant_profiles p on p.applicant_id = a.id
  join public.zvoove_links l on l.applicant_id = a.id
  cross join lateral (
    select min(att.resolved_at) as first_confirmed_at
    from public.applicant_zvoove_export_attempts att
    where att.applicant_id = a.id
      and att.scope = 'full'
      and att.status in ('success', 'already_current', 'partial_success')
      and att.resolved_at is not null
  ) ev
  where p.branch = p_branch
    and a.status <> 'archived'
    and ev.first_confirmed_at is not null;
$$;

revoke all on function public.internal_belehrung_confirmed_exports(public.branch_enum) from public;
revoke all on function public.internal_belehrung_confirmed_exports(public.branch_enum) from anon;
revoke all on function public.internal_belehrung_confirmed_exports(public.branch_enum) from authenticated;
revoke all on function public.internal_belehrung_confirmed_exports(public.branch_enum) from service_role;

-- A cycle may only exist for an applicant with a confirmed full export.
create function public.internal_belehrung_cycle_requires_export()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not exists (
    select 1
    from public.applicant_zvoove_export_attempts att
    where att.applicant_id = new.applicant_id
      and att.scope = 'full'
      and att.status in ('success', 'already_current', 'partial_success')
      and att.resolved_at is not null
  ) then
    raise exception 'applicant has no confirmed zvoove export' using errcode = 'P0003';
  end if;
  return new;
end;
$$;

revoke all on function public.internal_belehrung_cycle_requires_export() from public;
revoke all on function public.internal_belehrung_cycle_requires_export() from anon;
revoke all on function public.internal_belehrung_cycle_requires_export() from authenticated;
revoke all on function public.internal_belehrung_cycle_requires_export() from service_role;

create trigger belehrung_cycles_require_confirmed_export
  before insert on public.belehrung_cycles
  for each row
  execute function public.internal_belehrung_cycle_requires_export();

-- The applicant's CURRENT cycle: the highest cycle_number. One row per
-- applicant; this is what the Geschickt / Noch offen / Abgegeben views
-- classify an employee by.
create function public.internal_belehrung_current_cycles()
returns table (
  applicant_id uuid,
  cycle_id uuid,
  cycle_number integer,
  origin text,
  status text,
  folgebelehrung_completed_at timestamptz,
  sicherheitsbelehrung_completed_at timestamptz,
  submitted_at timestamptz,
  next_renewal_due_on date,
  invited_at timestamptz,
  updated_at timestamptz
)
language sql
stable
security definer
set search_path = ''
as $$
  select distinct on (c.applicant_id)
    c.applicant_id, c.id, c.cycle_number, c.origin, c.status,
    c.folgebelehrung_completed_at, c.sicherheitsbelehrung_completed_at,
    c.submitted_at, c.next_renewal_due_on,
    (select max(i.sent_at) from public.belehrung_invitations i
       where i.cycle_id = c.id and i.status = 'sent'),
    c.updated_at
  from public.belehrung_cycles c
  order by c.applicant_id, c.cycle_number desc;
$$;

revoke all on function public.internal_belehrung_current_cycles() from public;
revoke all on function public.internal_belehrung_current_cycles() from anon;
revoke all on function public.internal_belehrung_current_cycles() from authenticated;
revoke all on function public.internal_belehrung_current_cycles() from service_role;

-- ---------------------------------------------------------------------
-- 4) office_get_belehrungen_summary — the four card counts.
-- ---------------------------------------------------------------------
create function public.office_get_belehrungen_summary(
  p_office_branch public.branch_enum default null
)
returns table (
  count_exportiert bigint,
  count_geschickt bigint,
  count_noch_offen bigint,
  count_abgegeben bigint
)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if p_office_branch is null then
    raise exception 'office branch is required' using errcode = 'P0004';
  end if;

  return query
  select
    count(*),
    count(*) filter (where cc.status = 'invited'),
    count(*) filter (where cc.status = 'in_progress'),
    count(*) filter (where cc.status = 'submitted')
  from public.internal_belehrung_confirmed_exports(p_office_branch) e
  left join public.internal_belehrung_current_cycles() cc
    on cc.applicant_id = e.applicant_id;
end;
$$;

revoke all on function public.office_get_belehrungen_summary(public.branch_enum) from public;
revoke all on function public.office_get_belehrungen_summary(public.branch_enum) from anon;
revoke all on function public.office_get_belehrungen_summary(public.branch_enum) from authenticated;
grant execute on function public.office_get_belehrungen_summary(public.branch_enum) to service_role;

-- ---------------------------------------------------------------------
-- 5) office_list_belehrungen — one paged view per card.
-- ---------------------------------------------------------------------
-- Returns only what the lists show: name, Personalnummer and the status
-- timestamps. Email and phone are exposed by the detail RPC only.
create function public.office_list_belehrungen(
  p_view text,
  p_page integer default 1,
  p_page_size integer default 25,
  p_office_branch public.branch_enum default null
)
returns table (
  items jsonb,
  total_count bigint
)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_offset integer;
begin
  if p_office_branch is null then
    raise exception 'office branch is required' using errcode = 'P0004';
  end if;

  if p_view is null or p_view not in ('exportiert', 'geschickt', 'noch_offen', 'abgegeben') then
    raise exception 'invalid view' using errcode = 'P0004';
  end if;

  if p_page is null or p_page < 1 then
    raise exception 'page must be >= 1' using errcode = 'P0004';
  end if;

  if p_page_size is null or p_page_size < 1 or p_page_size > 100 then
    raise exception 'page_size must be between 1 and 100' using errcode = 'P0004';
  end if;

  v_offset := (p_page - 1) * p_page_size;

  return query
  with filtered as (
    select
      e.applicant_id,
      e.personalnummer,
      e.exported_at,
      cc.status as cycle_status,
      cc.invited_at,
      cc.folgebelehrung_completed_at,
      cc.sicherheitsbelehrung_completed_at,
      cc.submitted_at,
      cc.next_renewal_due_on,
      p.first_name,
      p.last_name
    from public.internal_belehrung_confirmed_exports(p_office_branch) e
    join public.applicant_profiles p on p.applicant_id = e.applicant_id
    left join public.internal_belehrung_current_cycles() cc
      on cc.applicant_id = e.applicant_id
    where p_view = 'exportiert'
       or (p_view = 'geschickt' and cc.status = 'invited')
       or (p_view = 'noch_offen' and cc.status = 'in_progress')
       or (p_view = 'abgegeben' and cc.status = 'submitted')
  ),
  paged as (
    select f.*
    from filtered f
    order by f.exported_at desc, f.applicant_id
    limit p_page_size
    offset v_offset
  )
  select
    coalesce(
      (select jsonb_agg(
        jsonb_build_object(
          'applicant_id', pg.applicant_id,
          'first_name', pg.first_name,
          'last_name', pg.last_name,
          'personalnummer', pg.personalnummer,
          'exported_at', pg.exported_at,
          'cycle_status', pg.cycle_status,
          'invited_at', pg.invited_at,
          'folgebelehrung_completed_at', pg.folgebelehrung_completed_at,
          'sicherheitsbelehrung_completed_at', pg.sicherheitsbelehrung_completed_at,
          'submitted_at', pg.submitted_at,
          'next_renewal_due_on', pg.next_renewal_due_on
        )
        order by pg.exported_at desc, pg.applicant_id
      ) from paged pg),
      '[]'::jsonb
    ),
    (select count(*) from filtered);
end;
$$;

revoke all on function public.office_list_belehrungen(text, integer, integer, public.branch_enum) from public;
revoke all on function public.office_list_belehrungen(text, integer, integer, public.branch_enum) from anon;
revoke all on function public.office_list_belehrungen(text, integer, integer, public.branch_enum) from authenticated;
grant execute on function public.office_list_belehrungen(text, integer, integer, public.branch_enum) to service_role;

-- ---------------------------------------------------------------------
-- 6) office_get_belehrung_employee — the simplified detail record.
-- ---------------------------------------------------------------------
-- Exactly: name, Personalnummer, email, phone. P0002 for an unknown
-- applicant, another branch's applicant and an applicant without a
-- confirmed export alike.
create function public.office_get_belehrung_employee(
  p_applicant_id uuid,
  p_office_branch public.branch_enum default null
)
returns table (
  applicant_id uuid,
  first_name text,
  last_name text,
  personalnummer text,
  email text,
  phone text
)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if p_office_branch is null or p_applicant_id is null then
    raise exception 'office branch and applicant id are required' using errcode = 'P0004';
  end if;

  return query
  select e.applicant_id, p.first_name, p.last_name, e.personalnummer, a.email, p.contact_phone
  from public.internal_belehrung_confirmed_exports(p_office_branch) e
  join public.applicants a on a.id = e.applicant_id
  join public.applicant_profiles p on p.applicant_id = e.applicant_id
  where e.applicant_id = p_applicant_id;

  if not found then
    raise exception 'belehrung employee not found' using errcode = 'P0002';
  end if;
end;
$$;

revoke all on function public.office_get_belehrung_employee(uuid, public.branch_enum) from public;
revoke all on function public.office_get_belehrung_employee(uuid, public.branch_enum) from anon;
revoke all on function public.office_get_belehrung_employee(uuid, public.branch_enum) from authenticated;
grant execute on function public.office_get_belehrung_employee(uuid, public.branch_enum) to service_role;
