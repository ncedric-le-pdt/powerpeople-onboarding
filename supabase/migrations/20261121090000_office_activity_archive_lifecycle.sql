-- Package 1: Office activity ledger, archive lifecycle, 5-day inactivity
-- archiving, retention handoff, complete Aktualisierung queue, Lohn search.
--
-- Purely additive on top of TASK3 (applicant_archives, applicant_archive_events,
-- internal_archive_applicant, the auto-archive job). Nothing here deletes data,
-- nothing here enables a job: every automation stays OFF by default and only
-- evaluates until a database owner flips the setting (see
-- docs/package-1-office-lifecycle.md).
--
-- Sections
--   1  Document applicability contract (one SQL function, tested against TS)
--   2  Office activity: classified event types, append-only ledger, recorder
--   3  Archive lifecycle: reasons, reactivation, manual archive, restore
--   4  Activity triggers (only the classified Office events; Belehrungen
--      tables are deliberately NOT hooked)
--   5  Effective last Office activity + historical ambiguity
--   6  Auto-archive after N full days of Office inactivity (default 5)
--   7  Retention handoff after 30 uninterrupted archive days (no deletion path)
--   8  Read-only historical preview
--   9  Aktualisierung queue: missing / rejected / requested / awaiting review
--  10  Lohn list search

-- =======================================================================
-- 1) Applicability contract
-- =======================================================================
-- Mirrors DOCUMENT_REQUIREMENT_DEFINITIONS / deriveApplicableDocumentRequirements
-- in lib/onboarding/document-requirements.ts and seed_applicant_document_requirements.
-- tests/unit/office/document-applicability-contract.test.ts compares this
-- function with the TypeScript function for the whole input matrix, so the
-- two cannot drift silently. Unknown / retired types never apply.
create function public.internal_document_applies(
  p_document_type text,
  p_current_status public.current_status_enum,
  p_is_eu_citizen boolean
)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select case p_document_type
    when 'residence_permit' then coalesce(p_is_eu_citizen = false, false)
    when 'work_permit' then coalesce(p_is_eu_citizen = false, false)
    when 'school_certificate' then coalesce(p_current_status = 'school_student', false)
    when 'university_enrollment_certificate' then coalesce(p_current_status = 'university_student', false)
    when 'infection_protection_instruction' then true
    else false
  end;
$$;

revoke all on function public.internal_document_applies(text, public.current_status_enum, boolean) from public, anon, authenticated, service_role;
grant execute on function public.internal_document_applies(text, public.current_status_enum, boolean) to service_role;

-- =======================================================================
-- 2) Office activity ledger
-- =======================================================================
-- The classification IS the table: an event type exists here only when it is
-- meaningful Office work. Every recorded event resets the inactivity clock;
-- `reactivates` says whether it also lifts an archived applicant out of Archiv.
-- Anything not listed (viewing, Belehrungen, OSH sync, reminders, polling, ...)
-- can never be recorded, because the ledger's foreign key rejects it.
create table public.applicant_office_activity_event_types (
  event_type text primary key,
  description text not null,
  reactivates boolean not null
);

insert into public.applicant_office_activity_event_types (event_type, description, reactivates) values
  ('document_uploaded', 'Applicant uploaded a missing or replacement document', true),
  ('office_document_approved', 'Office approved a document', true),
  ('office_document_rejected', 'Office rejected a document', true),
  ('lohn_document_approved', 'Lohn approved a document (resets the clock, never reactivates)', false),
  ('lohn_document_rejected', 'Lohn rejected a document and created a new actionable issue', true),
  ('office_document_requested', 'Office (or Lohn) requested a missing or replacement document', true),
  ('applicant_data_correction', 'Applicant answered an Office information request / corrected onboarding data', true),
  ('office_data_correction', 'Office corrected applicant data', true),
  ('restored', 'An authorized Office user restored the applicant (Wiederherstellen)', false);

create table public.applicant_office_activity_events (
  id uuid primary key default gen_random_uuid(),
  applicant_id uuid not null references public.applicants (id) on delete cascade,
  event_type text not null references public.applicant_office_activity_event_types (event_type),
  occurred_at timestamptz not null default now(),
  actor uuid references auth.users (id) on delete set null,
  source_table text,
  source_id uuid
);

create index idx_office_activity_events_applicant on public.applicant_office_activity_events (applicant_id, occurred_at desc);

alter table public.applicant_office_activity_event_types enable row level security;
alter table public.applicant_office_activity_events enable row level security;
revoke all on table public.applicant_office_activity_event_types from public, anon, authenticated, service_role;
revoke all on table public.applicant_office_activity_events from public, anon, authenticated, service_role;
grant select on public.applicant_office_activity_event_types to service_role;
grant select on public.applicant_office_activity_events to service_role;

-- =======================================================================
-- 3) Archive lifecycle
-- =======================================================================
alter table public.applicant_archives add column reason text;
alter table public.applicant_archive_events add column reason text;
alter table public.applicant_archive_events add column trigger_event text;

alter table public.applicant_archive_events drop constraint applicant_archive_events_event_type_check;
alter table public.applicant_archive_events
  add constraint applicant_archive_events_event_type_check
  check (event_type in ('archived', 'restored', 'reactivated'));

-- 3a) Retention handoff + hold tables (created here so the period-closing
-- helper can reference them; used by section 7).
create table public.applicant_retention_holds (
  id uuid primary key default gen_random_uuid(),
  applicant_id uuid not null references public.applicants (id) on delete cascade,
  reason text not null check (btrim(reason) <> ''),
  placed_by uuid references auth.users (id) on delete set null,
  placed_at timestamptz not null default now(),
  released_at timestamptz,
  released_by uuid references auth.users (id) on delete set null
);
create index idx_retention_holds_active on public.applicant_retention_holds (applicant_id) where released_at is null;

create table public.applicant_retention_handoffs (
  id uuid primary key default gen_random_uuid(),
  applicant_id uuid not null references public.applicants (id) on delete cascade,
  -- archived_at of the archive period this handoff belongs to. One handoff per
  -- applicant and period: repeated job runs cannot duplicate it, and periods
  -- are never combined.
  period_archived_at timestamptz not null,
  handed_off_at timestamptz not null default now(),
  status text not null check (status in ('ready_for_review', 'blocked_hold', 'blocked_export')),
  assessment jsonb not null,
  assessed_at timestamptz not null default now(),
  -- set when the period ends (restore or reactivation): the handoff is then history
  period_closed_at timestamptz,
  unique (applicant_id, period_archived_at)
);

alter table public.applicant_retention_holds enable row level security;
alter table public.applicant_retention_handoffs enable row level security;
revoke all on table public.applicant_retention_holds from public, anon, authenticated, service_role;
revoke all on table public.applicant_retention_handoffs from public, anon, authenticated, service_role;
grant select on public.applicant_retention_holds to service_role;
grant select on public.applicant_retention_handoffs to service_role;

-- 3b) Shared period-closing step: removes the archive row, appends the event,
-- closes the retention handoff of that period. History is never erased.
create function public.internal_close_archive_period(
  p_applicant_id uuid,
  p_event_type text,
  p_actor uuid,
  p_trigger_event text
)
returns timestamptz
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_period timestamptz;
begin
  if p_event_type not in ('restored', 'reactivated') then
    raise exception 'invalid archive period event' using errcode = 'P0004';
  end if;

  delete from public.applicant_archives ar
  where ar.applicant_id = p_applicant_id
  returning ar.archived_at into v_period;

  if v_period is null then
    return null;
  end if;

  insert into public.applicant_archive_events (applicant_id, event_type, source, actor, period_archived_at, trigger_event)
  values (p_applicant_id, p_event_type, null, p_actor, v_period, p_trigger_event);

  update public.applicant_retention_handoffs h
  set period_closed_at = now()
  where h.applicant_id = p_applicant_id
    and h.period_archived_at = v_period
    and h.period_closed_at is null;

  return v_period;
end;
$$;

revoke all on function public.internal_close_archive_period(uuid, text, uuid, text) from public, anon, authenticated, service_role;

-- 3c) internal_archive_applicant gains a reason (audit). Same idempotence and
-- the same hard refusal while an export is in flight / uncertain.
drop function public.internal_archive_applicant(uuid, text, uuid);
create function public.internal_archive_applicant(
  p_applicant_id uuid,
  p_source text,
  p_actor uuid default null,
  p_reason text default null
)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_in_flight boolean;
  v_archived_at timestamptz;
  v_reason text := nullif(btrim(p_reason), '');
begin
  if p_applicant_id is null or p_source is null or p_source not in ('auto_export', 'manual') then
    raise exception 'invalid archive request' using errcode = 'P0004';
  end if;
  if v_reason is not null and length(v_reason) > 500 then
    raise exception 'reason too long' using errcode = 'P0004';
  end if;

  perform 1 from public.applicants a where a.id = p_applicant_id for update;
  if not found then
    return 'not_found';
  end if;

  if exists (select 1 from public.applicant_archives ar where ar.applicant_id = p_applicant_id) then
    return 'already_archived';
  end if;

  select s.in_flight into v_in_flight from public.internal_applicant_export_state(p_applicant_id) s;
  if v_in_flight then
    return 'export_in_flight';
  end if;

  -- Automatic archiving additionally needs proof that the last successful export
  -- still represents the applicant's current data (a failed or missing newer
  -- export of changed data must keep the applicant active). A manual archive is
  -- an explicit Office decision with a reason and is not gated by this.
  if p_source = 'auto_export' and public.internal_applicant_export_currency(p_applicant_id) <> 'current' then
    return 'export_not_current';
  end if;

  insert into public.applicant_archives (applicant_id, source, archived_by, reason)
  values (p_applicant_id, p_source, p_actor, v_reason)
  returning archived_at into v_archived_at;

  insert into public.applicant_archive_events (applicant_id, event_type, source, actor, period_archived_at, reason)
  values (p_applicant_id, 'archived', p_source, p_actor, v_archived_at, v_reason);

  return 'archived';
end;
$$;

revoke all on function public.internal_archive_applicant(uuid, text, uuid, text) from public, anon, authenticated, service_role;

-- 3d) Manual archive (Archivieren). Outcomes: archived | already_archived |
-- export_in_flight. Branch mismatch / unknown applicant raise P0002. A reason
-- is mandatory so the audit event is meaningful.
create function public.office_archive_applicant(
  p_applicant_id uuid,
  p_office_user_id uuid,
  p_office_branch public.branch_enum,
  p_reason text
)
returns table (outcome text)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_reason text := nullif(btrim(p_reason), '');
begin
  if p_applicant_id is null or p_office_user_id is null or p_office_branch is null then
    raise exception 'applicant, office user and office branch are required' using errcode = 'P0004';
  end if;
  if v_reason is null then
    raise exception 'a reason is required' using errcode = 'P0004';
  end if;
  if length(v_reason) > 500 then
    raise exception 'reason too long' using errcode = 'P0004';
  end if;

  if not exists (
    select 1 from public.office_users u where u.id = p_office_user_id and u.branch = p_office_branch
  ) then
    raise exception 'applicant not found' using errcode = 'P0002';
  end if;

  if not exists (
    select 1
    from public.applicants a
    join public.applicant_profiles p on p.applicant_id = a.id
    where a.id = p_applicant_id and p.branch = p_office_branch
  ) then
    raise exception 'applicant not found' using errcode = 'P0002';
  end if;

  outcome := public.internal_archive_applicant(p_applicant_id, 'manual', p_office_user_id, v_reason);
  return next;
end;
$$;

revoke all on function public.office_archive_applicant(uuid, uuid, public.branch_enum, text) from public, anon, authenticated;
grant execute on function public.office_archive_applicant(uuid, uuid, public.branch_enum, text) to service_role;

-- 3e) Reactivation: controlled lifecycle transition triggered by meaningful
-- Office work. Closes the archive period (kept as history) and records the
-- triggering event. Idempotent: returns false when not archived.
create function public.internal_reactivate_applicant(
  p_applicant_id uuid,
  p_trigger_event text,
  p_actor uuid default null
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  return public.internal_close_archive_period(p_applicant_id, 'reactivated', p_actor, p_trigger_event) is not null;
end;
$$;

revoke all on function public.internal_reactivate_applicant(uuid, text, uuid) from public, anon, authenticated, service_role;

-- 3f) Restore (Wiederherstellen): same signature as TASK3, now through the
-- shared period-closing step, and it restarts the inactivity clock.
create or replace function public.office_restore_applicant(
  p_applicant_id uuid,
  p_office_user_id uuid,
  p_office_branch public.branch_enum
)
returns table (outcome text)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_period timestamptz;
begin
  if p_applicant_id is null or p_office_user_id is null or p_office_branch is null then
    raise exception 'applicant, office user and office branch are required' using errcode = 'P0004';
  end if;

  if not exists (
    select 1 from public.office_users u where u.id = p_office_user_id and u.branch = p_office_branch
  ) then
    raise exception 'applicant not found' using errcode = 'P0002';
  end if;

  perform 1
  from public.applicants a
  join public.applicant_profiles p on p.applicant_id = a.id
  where a.id = p_applicant_id and p.branch = p_office_branch
  for update of a;
  if not found then
    raise exception 'applicant not found' using errcode = 'P0002';
  end if;

  v_period := public.internal_close_archive_period(p_applicant_id, 'restored', p_office_user_id, null);

  if v_period is null then
    outcome := 'not_archived';
    return next;
    return;
  end if;

  insert into public.applicant_office_activity_events (applicant_id, event_type, actor, source_table)
  values (p_applicant_id, 'restored', p_office_user_id, 'applicant_archive_events');

  outcome := 'restored';
  return next;
end;
$$;

-- 3g) The recorder. Serializes with the archive job through the applicant row
-- lock: an archive run that already holds the lock makes this wait and then
-- reactivate; a recorder that holds it makes the job skip (SKIP LOCKED) or
-- re-check eligibility against the freshly recorded event.
create function public.internal_record_office_activity(
  p_applicant_id uuid,
  p_event_type text,
  p_actor uuid default null,
  p_source_table text default null,
  p_source_id uuid default null
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_reactivates boolean;
begin
  select t.reactivates into v_reactivates
  from public.applicant_office_activity_event_types t
  where t.event_type = p_event_type;
  if not found then
    raise exception 'unclassified office activity %', p_event_type using errcode = 'P0004';
  end if;

  perform 1 from public.applicants a where a.id = p_applicant_id for no key update;
  if not found then
    return;
  end if;

  insert into public.applicant_office_activity_events (applicant_id, event_type, actor, source_table, source_id)
  values (p_applicant_id, p_event_type, p_actor, p_source_table, p_source_id);

  if v_reactivates then
    perform public.internal_reactivate_applicant(p_applicant_id, p_event_type, p_actor);
  end if;
end;
$$;

revoke all on function public.internal_record_office_activity(uuid, text, uuid, text, uuid) from public, anon, authenticated, service_role;
grant execute on function public.internal_record_office_activity(uuid, text, uuid, text, uuid) to service_role;

-- =======================================================================
-- 4) Activity triggers: only classified Office events
-- =======================================================================
-- applicant_documents: upload (INSERT as 'uploaded' or a status moving to
-- 'uploaded') and Office review decisions (status -> verified / rejected).
-- A document turning 'superseded' is a side effect of a replacement upload,
-- which is recorded on its own, so it is not an event.
create function public.trg_office_activity_applicant_documents()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op = 'INSERT' then
    if new.status = 'uploaded' then
      perform public.internal_record_office_activity(new.applicant_id, 'document_uploaded', null, 'applicant_documents', new.id);
    end if;
  elsif new.status is distinct from old.status then
    if new.status = 'uploaded' then
      perform public.internal_record_office_activity(new.applicant_id, 'document_uploaded', null, 'applicant_documents', new.id);
    elsif new.status = 'verified' then
      perform public.internal_record_office_activity(new.applicant_id, 'office_document_approved', null, 'applicant_documents', new.id);
    elsif new.status = 'rejected' then
      perform public.internal_record_office_activity(new.applicant_id, 'office_document_rejected', null, 'applicant_documents', new.id);
    end if;
  end if;
  return null;
end;
$$;

revoke all on function public.trg_office_activity_applicant_documents() from public, anon, authenticated, service_role;

create trigger office_activity_applicant_documents
after insert or update of status on public.applicant_documents
for each row execute function public.trg_office_activity_applicant_documents();

create function public.trg_office_activity_lohn_checks()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op = 'UPDATE' and new.decision is not distinct from old.decision then
    return null;
  end if;
  perform public.internal_record_office_activity(
    new.applicant_id,
    case when new.decision = 'rejected' then 'lohn_document_rejected' else 'lohn_document_approved' end,
    new.checked_by, 'lohn_document_checks', new.applicant_document_id);
  return null;
end;
$$;

revoke all on function public.trg_office_activity_lohn_checks() from public, anon, authenticated, service_role;

create trigger office_activity_lohn_checks
after insert or update of decision on public.lohn_document_checks
for each row execute function public.trg_office_activity_lohn_checks();

-- Office / Lohn document requests. Automatic reminders are system noise and
-- are NOT activity; only the manual request type is.
create function public.trg_office_activity_document_requests()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.reminder_type = 'office_missing_documents_request' then
    perform public.internal_record_office_activity(new.applicant_id, 'office_document_requested', new.sent_by, 'applicant_document_reminders', new.id);
  end if;
  return null;
end;
$$;

revoke all on function public.trg_office_activity_document_requests() from public, anon, authenticated, service_role;

create trigger office_activity_document_requests
after insert on public.applicant_document_reminders
for each row execute function public.trg_office_activity_document_requests();

-- The applicant answered an Office information request (data correction).
create function public.trg_office_activity_information_requests()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.answered_at is not null and old.answered_at is null then
    perform public.internal_record_office_activity(new.applicant_id, 'applicant_data_correction', null, 'applicant_information_requests', new.id);
  end if;
  return null;
end;
$$;

revoke all on function public.trg_office_activity_information_requests() from public, anon, authenticated, service_role;

create trigger office_activity_information_requests
after update of answered_at on public.applicant_information_requests
for each row execute function public.trg_office_activity_information_requests();

-- Office staff corrections (Staff Bearbeiten). Lohn corrections are not Office
-- activity.
create function public.trg_office_activity_staff_corrections()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.actor_role = 'office' then
    perform public.internal_record_office_activity(new.applicant_id, 'office_data_correction', new.actor_user_id, 'applicant_change_events', new.id);
  end if;
  return null;
end;
$$;

revoke all on function public.trg_office_activity_staff_corrections() from public, anon, authenticated, service_role;

create trigger office_activity_staff_corrections
after insert on public.applicant_change_events
for each row execute function public.trg_office_activity_staff_corrections();

-- =======================================================================
-- 5) Effective last Office activity
-- =======================================================================
-- greatest(ledger, history derived from the source tables). The ledger is the
-- auditable forward record; the derived part covers everything that happened
-- before this migration. Neither contains Belehrungen, views, polling or
-- generic updated_at.
create function public.internal_office_last_activity(p_applicant_id uuid)
returns timestamptz
language sql
stable
security definer
set search_path = ''
as $$
  select greatest(
    (select max(e.occurred_at) from public.applicant_office_activity_events e where e.applicant_id = p_applicant_id),
    (select max(greatest(d.uploaded_at, d.verified_at, d.rejected_at))
       from public.applicant_documents d where d.applicant_id = p_applicant_id),
    (select max(ck.checked_at) from public.lohn_document_checks ck where ck.applicant_id = p_applicant_id),
    (select max(r.created_at) from public.applicant_document_reminders r
       where r.applicant_id = p_applicant_id and r.reminder_type = 'office_missing_documents_request'),
    (select max(ir.answered_at) from public.applicant_information_requests ir where ir.applicant_id = p_applicant_id),
    (select max(c.created_at) from public.applicant_change_events c
       where c.applicant_id = p_applicant_id and c.actor_role = 'office'),
    (select max(ev.created_at) from public.applicant_archive_events ev
       where ev.applicant_id = p_applicant_id and ev.event_type in ('restored', 'reactivated')),
    -- Office manually reconciled a document export: the resolution of an earlier
    -- unresolved export is Office work and restarts the clock, so an old success
    -- can never make the applicant immediately due once it is resolved.
    (select max(de.reconciliation_resolved_at)
       from public.applicant_zvoove_document_exports de
       join public.applicant_zvoove_export_attempts t on t.id = de.export_attempt_id
       where t.applicant_id = p_applicant_id)
  );
$$;

revoke all on function public.internal_office_last_activity(uuid) from public, anon, authenticated, service_role;

-- Ambiguous history: no ledger event exists for the applicant and a document
-- row lacks the timestamp that would date its review. Such an applicant is not
-- treated as provably inactive.
create function public.internal_office_activity_ambiguous(p_applicant_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select not exists (select 1 from public.applicant_office_activity_events e where e.applicant_id = p_applicant_id)
    and exists (
      select 1 from public.applicant_documents d
      where d.applicant_id = p_applicant_id
        and ((d.status = 'rejected' and d.rejected_at is null) or (d.status = 'verified' and d.verified_at is null))
    );
$$;

revoke all on function public.internal_office_activity_ambiguous(uuid) from public, anon, authenticated, service_role;

-- =======================================================================
-- 6) Automatic archive: N full days of Office inactivity after a verified export
-- =======================================================================
insert into public.applicant_lifecycle_settings (key, value) values
  ('office_inactivity_archive_days', '5'),
  ('retention_handoff_enabled', 'false'),
  ('retention_handoff_days', '30'),
  ('retention_deletion_enabled', 'false')
on conflict (key) do nothing;

alter table public.applicant_lifecycle_job_runs drop constraint applicant_lifecycle_job_runs_job_check;
alter table public.applicant_lifecycle_job_runs
  add constraint applicant_lifecycle_job_runs_job_check check (job in ('auto_archive', 'retention_handoff'));
alter table public.applicant_lifecycle_job_runs drop constraint applicant_lifecycle_job_runs_mode_check;
alter table public.applicant_lifecycle_job_runs
  add constraint applicant_lifecycle_job_runs_mode_check check (mode in ('evaluate', 'archive', 'handoff', 'locked'));
alter table public.applicant_lifecycle_job_runs add column handed_off integer not null default 0;

-- Export currency: does the last covering export provably represent the
-- applicant's CURRENT data? Reuses the existing authoritative evidence, no new
-- identity mechanism:
--   * profile data version  = applicant_profiles.updated_at (the same version the
--     staff edit forms use for stale-form protection) and Office/Lohn corrections
--     (applicant_change_events);
--   * document content      = applicant_documents upload / verification /
--     rejection timestamps (what a documents_only export transfers);
--   * export coverage       = attempts that finished: success / already_current,
--     or a partial_success (only reached here when no partial is unresolved).
--     A full-scope attempt covers profile data AND documents, a documents_only
--     attempt covers documents only. Coverage starts at the attempt's created_at
--     (when it began reading), so data changed while it ran is not "covered".
-- Result: 'current' | 'stale' (data changed after the covering export, e.g. a
-- failed or never-run newer export) | 'unprovable' (no profile row, no full-scope
-- coverage, or an unresolved partial). Redundant failed retries do not matter:
-- they change neither the data nor the coverage. Anything but 'current' fails closed.
create function public.internal_applicant_export_currency(p_applicant_id uuid)
returns text
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_profile timestamptz;
  v_full timestamptz;
  v_any timestamptz;
  v_docs timestamptz;
  v_corrections timestamptz;
begin
  select p.updated_at into v_profile from public.applicant_profiles p where p.applicant_id = p_applicant_id;
  if not found or v_profile is null then
    return 'unprovable';
  end if;
  if public.internal_applicant_has_unresolved_partial_export(p_applicant_id) then
    return 'unprovable';
  end if;

  select max(t.created_at) filter (where t.scope = 'full'), max(t.created_at)
    into v_full, v_any
  from public.applicant_zvoove_export_attempts t
  where t.applicant_id = p_applicant_id
    and t.resolved_at is not null
    and t.status in ('success', 'already_current', 'partial_success');
  if v_full is null or v_any is null then
    return 'unprovable';
  end if;

  select max(greatest(d.uploaded_at, d.verified_at, d.rejected_at)) into v_docs
  from public.applicant_documents d where d.applicant_id = p_applicant_id;
  select max(c.created_at) into v_corrections
  from public.applicant_change_events c where c.applicant_id = p_applicant_id;

  if v_profile > v_full or coalesce(v_corrections > v_full, false) or coalesce(v_docs > v_any, false) then
    return 'stale';
  end if;
  return 'current';
end;
$$;

revoke all on function public.internal_applicant_export_currency(uuid) from public, anon, authenticated, service_role;

-- Due when: the latest SUCCESSFUL export (success / already_current, resolved)
-- exists, the applicant is not archived, the history is not ambiguous, and
-- p_days full days (p_days * 24h) passed since the LATER of the export and the
-- last meaningful Office activity (which includes every restore/reactivation).
-- Same signature as TASK3: p_days now counts days of inactivity, not days since export.
create or replace function public.internal_applicants_due_for_auto_archive(
  p_now timestamptz,
  p_days integer,
  p_applicant_ids uuid[] default null
)
returns table (applicant_id uuid, export_completed_at timestamptz)
language sql
stable
security definer
set search_path = ''
as $$
  select a.id, x.completed_at
  from public.applicants a
  cross join lateral (
    select max(t.resolved_at) as completed_at
    from public.applicant_zvoove_export_attempts t
    where t.applicant_id = a.id
      and t.status in ('success', 'already_current')
      and t.resolved_at is not null
  ) x
  where x.completed_at is not null
    and (p_applicant_ids is null or a.id = any(p_applicant_ids))
    and not exists (select 1 from public.applicant_archives ar where ar.applicant_id = a.id)
    and not public.internal_applicant_has_unresolved_partial_export(a.id)
    and public.internal_applicant_export_currency(a.id) = 'current'
    and not public.internal_office_activity_ambiguous(a.id)
    and greatest(x.completed_at, coalesce(public.internal_office_last_activity(a.id), x.completed_at))
          + make_interval(days => p_days) <= p_now
  order by x.completed_at, a.id;
$$;

revoke all on function public.internal_applicants_due_for_auto_archive(timestamptz, integer, uuid[]) from public, anon, authenticated, service_role;

-- The job body: same contract as TASK3 (evaluate-only while disabled, bounded,
-- advisory lock, SKIP LOCKED, re-check under the lock), now reading
-- office_inactivity_archive_days and archiving through the audited path.
create or replace function public.internal_run_applicant_auto_archive(
  p_batch_size integer default 100,
  p_now timestamptz default now(),
  p_applicant_ids uuid[] default null
)
returns table (
  run_id uuid,
  mode text,
  evaluated integer,
  archived integer,
  skipped_in_flight integer,
  skipped_other integer,
  failed integer
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_enabled boolean;
  v_days integer;
  v_mode text;
  v_run uuid;
  v_evaluated integer := 0;
  v_archived integer := 0;
  v_in_flight integer := 0;
  v_other integer := 0;
  v_failed integer := 0;
  v_row record;
  v_result text;
begin
  if p_batch_size is null or p_batch_size < 1 or p_batch_size > 500 then
    raise exception 'batch size must be between 1 and 500' using errcode = 'P0004';
  end if;

  if not pg_try_advisory_xact_lock(hashtext('applicant_auto_archive')) then
    insert into public.applicant_lifecycle_job_runs (job, mode) values ('auto_archive', 'locked') returning id into v_run;
    return query select v_run, 'locked'::text, 0, 0, 0, 0, 0;
    return;
  end if;

  select coalesce((select s.value = 'true' from public.applicant_lifecycle_settings s where s.key = 'auto_archive_enabled'), false)
    into v_enabled;
  select coalesce((select s.value::integer from public.applicant_lifecycle_settings s where s.key = 'office_inactivity_archive_days'), 5)
    into v_days;
  if v_days < 1 then
    raise exception 'office_inactivity_archive_days must be >= 1' using errcode = 'P0004';
  end if;
  v_mode := case when v_enabled then 'archive' else 'evaluate' end;

  for v_row in
    select d.applicant_id
    from public.internal_applicants_due_for_auto_archive(p_now, v_days, p_applicant_ids) d
    limit p_batch_size
  loop
    v_evaluated := v_evaluated + 1;
    if v_mode = 'archive' then
      begin
        -- Lock the applicant (skipping one a concurrent activity recorder,
        -- restore or export holds) and re-check eligibility under the lock, so
        -- Office activity that commits between selection and archiving is
        -- never undone by this job.
        perform 1 from public.applicants a where a.id = v_row.applicant_id for update skip locked;
        if not found
          or not exists (
            select 1 from public.internal_applicants_due_for_auto_archive(p_now, v_days, array[v_row.applicant_id])
          )
        then
          v_other := v_other + 1;
          continue;
        end if;
        v_result := public.internal_archive_applicant(v_row.applicant_id, 'auto_export', null, 'Automatisch archiviert: keine Office-Aktivität');
        if v_result = 'archived' then
          v_archived := v_archived + 1;
        elsif v_result = 'export_in_flight' then
          v_in_flight := v_in_flight + 1;
        else
          v_other := v_other + 1;
        end if;
      exception when others then
        v_failed := v_failed + 1;
      end;
    end if;
  end loop;

  insert into public.applicant_lifecycle_job_runs (job, mode, evaluated, archived, skipped_in_flight, skipped_other, failed)
  values ('auto_archive', v_mode, v_evaluated, v_archived, v_in_flight, v_other, v_failed)
  returning id into v_run;

  return query select v_run, v_mode, v_evaluated, v_archived, v_in_flight, v_other, v_failed;
end;
$$;

-- =======================================================================
-- 7) Retention handoff (no deletion path)
-- =======================================================================
-- Assessment of one archived applicant. Pure read.
create function public.internal_retention_assessment(p_applicant_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'active_holds', (select count(*) from public.applicant_retention_holds h where h.applicant_id = p_applicant_id and h.released_at is null),
    'export_in_flight', coalesce((select s.in_flight from public.internal_applicant_export_state(p_applicant_id) s), false),
    'has_export_history', exists (select 1 from public.applicant_zvoove_export_attempts t where t.applicant_id = p_applicant_id),
    'document_count', (select count(*) from public.applicant_documents d where d.applicant_id = p_applicant_id)
  );
$$;

revoke all on function public.internal_retention_assessment(uuid) from public, anon, authenticated, service_role;

-- Archived applicants that completed p_days uninterrupted archive days at p_now
-- (the CURRENT period only: a restored applicant has no archive row, so a
-- previous period can never be combined with a new one).
create function public.internal_applicants_due_for_retention_handoff(
  p_now timestamptz,
  p_days integer,
  p_applicant_ids uuid[] default null
)
returns table (applicant_id uuid, period_archived_at timestamptz)
language sql
stable
security definer
set search_path = ''
as $$
  select ar.applicant_id, ar.archived_at
  from public.applicant_archives ar
  where (p_applicant_ids is null or ar.applicant_id = any(p_applicant_ids))
    and ar.archived_at + make_interval(days => p_days) <= p_now
  order by ar.archived_at, ar.applicant_id;
$$;

revoke all on function public.internal_applicants_due_for_retention_handoff(timestamptz, integer, uuid[]) from public, anon, authenticated, service_role;

create function public.internal_run_applicant_retention_handoff(
  p_batch_size integer default 100,
  p_now timestamptz default now(),
  p_applicant_ids uuid[] default null
)
returns table (run_id uuid, mode text, evaluated integer, handed_off integer, skipped_other integer, failed integer)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_enabled boolean;
  v_days integer;
  v_mode text;
  v_run uuid;
  v_evaluated integer := 0;
  v_handed integer := 0;
  v_other integer := 0;
  v_failed integer := 0;
  v_row record;
  v_assessment jsonb;
  v_status text;
  v_existing text;
begin
  if p_batch_size is null or p_batch_size < 1 or p_batch_size > 500 then
    raise exception 'batch size must be between 1 and 500' using errcode = 'P0004';
  end if;

  if not pg_try_advisory_xact_lock(hashtext('applicant_retention_handoff')) then
    insert into public.applicant_lifecycle_job_runs (job, mode) values ('retention_handoff', 'locked') returning id into v_run;
    return query select v_run, 'locked'::text, 0, 0, 0, 0;
    return;
  end if;

  select coalesce((select s.value = 'true' from public.applicant_lifecycle_settings s where s.key = 'retention_handoff_enabled'), false)
    into v_enabled;
  select coalesce((select s.value::integer from public.applicant_lifecycle_settings s where s.key = 'retention_handoff_days'), 30)
    into v_days;
  if v_days < 1 then
    raise exception 'retention_handoff_days must be >= 1' using errcode = 'P0004';
  end if;
  v_mode := case when v_enabled then 'handoff' else 'evaluate' end;

  for v_row in
    select d.applicant_id, d.period_archived_at
    from public.internal_applicants_due_for_retention_handoff(p_now, v_days, p_applicant_ids) d
    limit p_batch_size
  loop
    v_evaluated := v_evaluated + 1;
    if v_mode = 'handoff' then
      begin
        perform 1 from public.applicants a where a.id = v_row.applicant_id for update skip locked;
        -- re-check under the lock: still the same archive period
        if not found or not exists (
          select 1 from public.applicant_archives ar
          where ar.applicant_id = v_row.applicant_id and ar.archived_at = v_row.period_archived_at
        ) then
          v_other := v_other + 1;
          continue;
        end if;

        v_assessment := public.internal_retention_assessment(v_row.applicant_id);
        v_status := case
          when (v_assessment ->> 'active_holds')::integer > 0 then 'blocked_hold'
          when (v_assessment ->> 'export_in_flight')::boolean then 'blocked_export'
          else 'ready_for_review'
        end;

        select h.status into v_existing
        from public.applicant_retention_handoffs h
        where h.applicant_id = v_row.applicant_id and h.period_archived_at = v_row.period_archived_at;

        if v_existing is null then
          insert into public.applicant_retention_handoffs (applicant_id, period_archived_at, status, assessment)
          values (v_row.applicant_id, v_row.period_archived_at, v_status, v_assessment)
          on conflict (applicant_id, period_archived_at) do nothing;
          v_handed := v_handed + 1;
        elsif v_existing like 'blocked%' and v_existing <> v_status then
          -- a blocker cleared (or appeared): re-assess the same handoff, never duplicate it
          update public.applicant_retention_handoffs h
          set status = v_status, assessment = v_assessment, assessed_at = now()
          where h.applicant_id = v_row.applicant_id and h.period_archived_at = v_row.period_archived_at;
        else
          v_other := v_other + 1;
        end if;
      exception when others then
        v_failed := v_failed + 1;
      end;
    end if;
  end loop;

  insert into public.applicant_lifecycle_job_runs (job, mode, evaluated, handed_off, skipped_other, failed)
  values ('retention_handoff', v_mode, v_evaluated, v_handed, v_other, v_failed)
  returning id into v_run;

  return query select v_run, v_mode, v_evaluated, v_handed, v_other, v_failed;
end;
$$;

revoke all on function public.internal_run_applicant_retention_handoff(integer, timestamptz, uuid[]) from public, anon, authenticated;
grant execute on function public.internal_run_applicant_retention_handoff(integer, timestamptz, uuid[]) to service_role;

-- The only gate any future deletion step may consult. There is intentionally
-- NO deletion function: this returns permitted = false unless every
-- safeguard holds, and `retention_deletion_enabled` is 'false' by default.
create function public.internal_retention_deletion_gate(p_applicant_id uuid)
returns table (permitted boolean, reason text)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_handoff text;
begin
  if not exists (select 1 from public.applicant_archives ar where ar.applicant_id = p_applicant_id) then
    return query select false, 'not_archived'::text;
    return;
  end if;

  select h.status into v_handoff
  from public.applicant_retention_handoffs h
  join public.applicant_archives ar on ar.applicant_id = h.applicant_id and ar.archived_at = h.period_archived_at
  where h.applicant_id = p_applicant_id and h.period_closed_at is null;

  if v_handoff is null then
    return query select false, 'no_handoff'::text;
  elsif exists (select 1 from public.applicant_retention_holds h where h.applicant_id = p_applicant_id and h.released_at is null) then
    return query select false, 'legal_hold'::text;
  elsif public.internal_retention_assessment(p_applicant_id) ->> 'export_in_flight' = 'true' then
    return query select false, 'export_in_flight'::text;
  elsif not coalesce((select s.value = 'true' from public.applicant_lifecycle_settings s where s.key = 'retention_deletion_enabled'), false) then
    return query select false, 'deletion_not_authorized'::text;
  else
    return query select true, 'permitted'::text;
  end if;
end;
$$;

revoke all on function public.internal_retention_deletion_gate(uuid) from public, anon, authenticated;
grant execute on function public.internal_retention_deletion_gate(uuid) to service_role;

-- =======================================================================
-- 8) Read-only historical preview (counts only, no applicant data)
-- =======================================================================
create function public.internal_office_lifecycle_preview(
  p_now timestamptz default now(),
  p_applicant_ids uuid[] default null
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_days integer;
  v_ret_days integer;
  v_result jsonb;
begin
  select coalesce((select s.value::integer from public.applicant_lifecycle_settings s where s.key = 'office_inactivity_archive_days'), 5) into v_days;
  select coalesce((select s.value::integer from public.applicant_lifecycle_settings s where s.key = 'retention_handoff_days'), 30) into v_ret_days;

  with exported as (
    select a.id as applicant_id,
           (select max(t.resolved_at) from public.applicant_zvoove_export_attempts t
             where t.applicant_id = a.id and t.status in ('success', 'already_current') and t.resolved_at is not null) as completed_at
    from public.applicants a
    where p_applicant_ids is null or a.id = any(p_applicant_ids)
  ),
  ex as (
    select e.applicant_id, e.completed_at,
           exists (select 1 from public.applicant_archives ar where ar.applicant_id = e.applicant_id) as archived,
           public.internal_office_activity_ambiguous(e.applicant_id) as ambiguous,
           public.internal_office_last_activity(e.applicant_id) as last_activity,
           coalesce((select s.in_flight from public.internal_applicant_export_state(e.applicant_id) s), false) as in_flight,
           public.internal_applicant_export_currency(e.applicant_id) as currency
    from exported e
    where e.completed_at is not null
  ),
  classified as (
    select ex.*,
      case
        when ex.archived then 'already_archived'
        when ex.ambiguous then 'ambiguous_activity'
        when ex.in_flight then 'export_in_flight'
        when ex.currency <> 'current' then 'export_not_current'
        when greatest(ex.completed_at, coalesce(ex.last_activity, ex.completed_at)) + make_interval(days => v_days) <= p_now then 'eligible'
        else 'recent_activity'
      end as bucket
    from ex
  ),
  issues as (
    select distinct i.applicant_id
    from (select b from unnest(enum_range(null::public.branch_enum)) b) br
    cross join lateral public.internal_office_document_issue_rows(br.b, p_applicant_ids, true) i
  )
  select jsonb_build_object(
    'inactivity_days', v_days,
    'exported', (select count(*) from classified),
    'eligible', (select count(*) from classified where bucket = 'eligible'),
    'already_archived', (select count(*) from classified where bucket = 'already_archived'),
    'excluded_recent_activity', (select count(*) from classified where bucket = 'recent_activity'),
    'excluded_export_in_flight', (select count(*) from classified where bucket = 'export_in_flight'),
    'excluded_export_not_current', (select count(*) from classified where bucket = 'export_not_current'),
    'ambiguous_activity', (select count(*) from classified where bucket = 'ambiguous_activity'),
    'with_unresolved_document_issues', (select count(*) from classified c where c.applicant_id in (select applicant_id from issues)),
    'eligible_with_unresolved_document_issues',
      (select count(*) from classified c where c.bucket = 'eligible' and c.applicant_id in (select applicant_id from issues)),
    'retention_days', v_ret_days,
    'would_enter_retention_handoff', (
      select count(*) from public.applicant_archives ar
      where (p_applicant_ids is null or ar.applicant_id = any(p_applicant_ids))
        and ar.archived_at + make_interval(days => v_ret_days) <= p_now),
    'archived_total', (
      select count(*) from public.applicant_archives ar where p_applicant_ids is null or ar.applicant_id = any(p_applicant_ids))
  ) into v_result;

  return v_result;
end;
$$;

revoke all on function public.internal_office_lifecycle_preview(timestamptz, uuid[]) from public, anon, authenticated;
grant execute on function public.internal_office_lifecycle_preview(timestamptz, uuid[]) to service_role;

-- =======================================================================
-- 9) Aktualisierung queue
-- =======================================================================
-- A manual close ("Nachreichung fertig") only counts when it is newer than
-- EVERY later issue, including a Lohn rejection (lohn_document_checks.checked_at)
-- and an Office rejection whose rejected_at is populated. Previously a Lohn
-- rejection without a reminder row (e.g. no applicant e-mail) could stay
-- suppressed by an older completion.
create or replace function public.internal_requirement_manually_closed(p_requirement_id uuid)
returns boolean
language sql
security definer
set search_path = ''
stable
as $$
  select coalesce(
    (select max(c.completed_at) from public.applicant_document_requirement_completions c
      where c.requirement_id = p_requirement_id)
    >= coalesce(
      greatest(
        (select max(case when r.reminder_type = 'automatic_reminder' then r.sent_at else r.created_at end)
           from public.applicant_document_requirements req
           join public.applicant_document_reminders r on r.applicant_id = req.applicant_id
          where req.id = p_requirement_id
            and req.document_type = any(r.missing_document_types)
            and (r.reminder_type = 'office_missing_documents_request'
                 or (r.reminder_type = 'automatic_reminder' and r.status = 'sent'))),
        (select max(d.rejected_at) from public.applicant_documents d where d.requirement_id = p_requirement_id),
        (select max(ck.checked_at)
           from public.lohn_document_checks ck
           join public.applicant_documents d on d.id = ck.applicant_document_id
          where d.requirement_id = p_requirement_id and ck.decision = 'rejected')
      ),
      '-infinity'::timestamptz
    ),
    false
  );
$$;

-- One row per actionable document issue. The single definition behind the
-- queue, the preview and the retention assessment.
--   state  'missing'   applicable, nothing uploaded, nothing requested
--          'waiting'   rejected (Office or Lohn) or requested, replacement not received
--          'submitted' uploaded after submission / after a request or rejection, awaiting review
--   reason missing | requested | rejected_by_office | rejected_by_lohn | review
-- Waived ("Nicht erforderlich") requirements never appear; accepted documents
-- never appear; a manual close only silences issues older than the close.
create function public.internal_office_document_issue_rows(
  p_office_branch public.branch_enum,
  p_applicant_ids uuid[] default null,
  p_include_archived boolean default false
)
returns table (
  applicant_id uuid,
  first_name text,
  last_name text,
  requirement_id uuid,
  document_type text,
  state text,
  reason text,
  notification_failed boolean,
  since timestamptz
)
language sql
stable
security definer
set search_path = ''
as $$
  with items as (
    select
      a.id as applicant_id,
      p.first_name,
      p.last_name,
      a.submitted_at,
      req.id as requirement_id,
      req.document_type,
      req.created_at as requirement_at,
      cur.status as cur_status,
      cur.uploaded_at as cur_uploaded_at,
      cur.rejected_at as cur_rejected_at,
      cur.lohn_rejected,
      rq.created_at as request_at,
      rq.status as request_status,
      rq.last_attempt_at as request_attempt_at,
      pred.rejected_at as pred_rejected_at,
      public.internal_requirement_manually_closed(req.id) as manually_closed,
      public.internal_document_applies(req.document_type, p.current_status, p.is_eu_citizen) as applies
    from public.applicants a
    join public.applicant_profiles p on p.applicant_id = a.id
    join public.applicant_document_requirements req on req.applicant_id = a.id
    left join lateral (
      select
        case when d.status = 'verified' and ck.decision = 'rejected' then 'rejected'::public.document_status_enum
             else d.status end as status,
        d.uploaded_at,
        case when d.status = 'verified' and ck.decision = 'rejected' then ck.checked_at
             else d.rejected_at end as rejected_at,
        (d.status = 'verified' and ck.decision = 'rejected') as lohn_rejected
      from public.applicant_documents d
      left join public.lohn_document_checks ck on ck.applicant_document_id = d.id
      where d.requirement_id = req.id
        and d.status in ('uploaded', 'rejected', 'verified')
      order by d.uploaded_at desc, d.created_at desc
      limit 1
    ) cur on true
    left join lateral (
      select r.created_at, r.status, r.last_attempt_at
      from public.applicant_document_reminders r
      where r.applicant_id = a.id
        and r.reminder_type = 'office_missing_documents_request'
        and req.document_type = any(r.missing_document_types)
      order by r.created_at desc
      limit 1
    ) rq on true
    left join lateral (
      select max(coalesce(d.rejected_at, ck2.checked_at)) as rejected_at
      from public.applicant_documents d
      left join public.lohn_document_checks ck2 on ck2.applicant_document_id = d.id and ck2.decision = 'rejected'
      where d.requirement_id = req.id
        and d.status = 'superseded'
        and coalesce(d.rejected_at, ck2.checked_at) is not null
    ) pred on true
    where a.status = 'submitted'
      and (p_applicant_ids is null or a.id = any(p_applicant_ids))
      and not exists (select 1 from public.applicant_operational_outcomes oo where oo.applicant_id = a.id)
      and (p_include_archived or not exists (select 1 from public.applicant_archives ar where ar.applicant_id = a.id))
      and p.branch = p_office_branch
      and not public.is_retired_document_type(req.document_type)
      and not exists (select 1 from public.applicant_document_requirement_waivers w where w.requirement_id = req.id)
      and cur.status is distinct from 'verified'
  ),
  classified as (
    select
      i.*,
      case
        when i.cur_status = 'rejected' then 'waiting'
        when i.cur_status is null and i.request_at is not null then 'waiting'
        when i.cur_status = 'uploaded'
             and (i.request_at < i.cur_uploaded_at
                  or i.pred_rejected_at is not null
                  or i.cur_uploaded_at > i.submitted_at)
          then 'submitted'
        when i.cur_status is null and i.applies then 'missing'
        else null
      end as state
    from items i
  )
  select
    c.applicant_id,
    c.first_name,
    c.last_name,
    c.requirement_id,
    c.document_type,
    c.state,
    case
      when c.state = 'missing' then 'missing'
      when c.state = 'submitted' then 'review'
      when c.cur_status = 'rejected' and c.lohn_rejected then 'rejected_by_lohn'
      when c.cur_status = 'rejected' then 'rejected_by_office'
      else 'requested'
    end as reason,
    (c.state = 'waiting'
      and (c.request_status = 'failed'
           or (c.request_status = 'claimed'
               and c.request_attempt_at < now() - interval '30 minutes'))) as notification_failed,
    case
      when c.state = 'submitted' then c.cur_uploaded_at
      when c.state = 'missing' then coalesce(c.submitted_at, c.requirement_at)
      else greatest(c.cur_rejected_at, c.request_at)
    end as since
  from classified c
  where c.state is not null
    and not (c.state in ('waiting', 'missing') and c.manually_closed);
$$;

revoke all on function public.internal_office_document_issue_rows(public.branch_enum, uuid[], boolean) from public, anon, authenticated, service_role;

drop function public.office_get_document_update_queue(public.branch_enum);
create function public.office_get_document_update_queue(
  p_office_branch public.branch_enum default null
)
returns table (
  applicant_id uuid,
  first_name text,
  last_name text,
  needs_review boolean,
  notification_failed boolean,
  last_activity_at timestamptz,
  documents jsonb,
  workflow_status text,
  information_responses jsonb,
  exported boolean
)
language plpgsql
security definer
set search_path = ''
stable
as $$
#variable_conflict use_column
begin
  if p_office_branch is null then
    raise exception 'office branch is required' using errcode = 'P0004';
  end if;

  return query
  with listed as (
    select * from public.internal_office_document_issue_rows(p_office_branch, null, false)
  ),
  agg as (
    select
      l.applicant_id,
      l.first_name,
      l.last_name,
      bool_or(l.state = 'submitted') as needs_review,
      bool_or(l.notification_failed) as notification_failed,
      max(l.since) as last_activity_at,
      jsonb_agg(
        jsonb_build_object(
          'requirement_id', l.requirement_id,
          'document_type', l.document_type,
          'state', l.state,
          'reason', l.reason,
          'notification_failed', l.notification_failed,
          'since', l.since
        )
        order by (l.state = 'submitted') desc, l.since desc nulls last, l.document_type
      ) as documents
    from listed l
    group by l.applicant_id, l.first_name, l.last_name
  ),
  manual as (
    select a.id as applicant_id, p.first_name, p.last_name,
           w.status::text as status, w.updated_at
    from public.applicants a
    join public.applicant_profiles p on p.applicant_id = a.id
    join public.applicant_office_workflow w on w.applicant_id = a.id
    where a.status = 'submitted'
      and not exists (select 1 from public.applicant_operational_outcomes oo where oo.applicant_id = a.id)
      and not exists (select 1 from public.applicant_archives ar where ar.applicant_id = a.id)
      and p.branch = p_office_branch
      and w.status in ('missing_info_requested', 'supplied')
  ),
  base as (
    select
      coalesce(g.applicant_id, m.applicant_id) as applicant_id,
      coalesce(g.first_name, m.first_name) as first_name,
      coalesce(g.last_name, m.last_name) as last_name,
      coalesce(g.needs_review, false) or coalesce(m.status = 'supplied', false) as needs_review,
      coalesce(g.notification_failed, false) as notification_failed,
      greatest(g.last_activity_at, m.updated_at) as last_activity_at,
      coalesce(g.documents, '[]'::jsonb) as documents,
      m.status as workflow_status
    from agg g
    full join manual m on m.applicant_id = g.applicant_id
  ),
  responses as (
    select
      a.id as applicant_id,
      p.first_name,
      p.last_name,
      max(r.answered_at) as last_answered_at,
      jsonb_agg(
        jsonb_build_object('request_id', r.id, 'answered_at', r.answered_at)
        order by r.answered_at desc, r.id
      ) as items
    from public.applicant_information_requests r
    join public.applicants a on a.id = r.applicant_id
    join public.applicant_profiles p on p.applicant_id = a.id
    where a.status = 'submitted'
      and not exists (select 1 from public.applicant_operational_outcomes oo where oo.applicant_id = a.id)
      and not exists (select 1 from public.applicant_archives ar where ar.applicant_id = a.id)
      and p.branch = p_office_branch
      and r.answered_at is not null
      and r.resolved_at is null
    group by a.id, p.first_name, p.last_name
  )
  select q.*
  from (
    select
      coalesce(b.applicant_id, s.applicant_id) as applicant_id,
      coalesce(b.first_name, s.first_name) as first_name,
      coalesce(b.last_name, s.last_name) as last_name,
      coalesce(b.needs_review, false) or s.applicant_id is not null as needs_review,
      coalesce(b.notification_failed, false) as notification_failed,
      greatest(b.last_activity_at, s.last_answered_at) as last_activity_at,
      coalesce(b.documents, '[]'::jsonb) as documents,
      b.workflow_status,
      coalesce(s.items, '[]'::jsonb) as information_responses,
      exists (
        select 1 from public.applicant_zvoove_export_attempts t
        where t.applicant_id = coalesce(b.applicant_id, s.applicant_id)
          and t.status in ('success', 'already_current', 'partial_success')
          and t.resolved_at is not null
      ) as exported
    from base b
    full join responses s on s.applicant_id = b.applicant_id
  ) q
  order by q.needs_review desc,
           q.notification_failed desc,
           q.last_activity_at desc nulls last,
           q.applicant_id;
end;
$$;

revoke all on function public.office_get_document_update_queue(public.branch_enum) from public;
revoke all on function public.office_get_document_update_queue(public.branch_enum) from anon;
revoke all on function public.office_get_document_update_queue(public.branch_enum) from authenticated;
grant execute on function public.office_get_document_update_queue(public.branch_enum) to service_role;

-- =======================================================================
-- 10) Lohn list search
-- =======================================================================
-- Search is applied inside the branch-scoped state set (internal_lohn_review_states
-- already filters the Lohn user's branch), so total_count and pagination
-- describe the filtered result and nothing outside the branch can match.
-- LIKE metacharacters in the term are escaped. Personalnummer is already
-- visible to Lohn on the applicant page (lohn_get_applicant_review).
create function public.internal_lohn_search_match(
  p_applicant_id uuid,
  p_first_name text,
  p_last_name text,
  p_search text
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select p_search is null
    or (coalesce(p_first_name, '') || ' ' || coalesce(p_last_name, '')) ilike '%' || p_search || '%' escape '\'
    or (coalesce(p_last_name, '') || ' ' || coalesce(p_first_name, '')) ilike '%' || p_search || '%' escape '\'
    or (coalesce(p_last_name, '') || ', ' || coalesce(p_first_name, '')) ilike '%' || p_search || '%' escape '\'
    or exists (
      select 1 from public.zvoove_links l
      where l.applicant_id = p_applicant_id and l.personalnummer ilike '%' || p_search || '%' escape '\'
    );
$$;

revoke all on function public.internal_lohn_search_match(uuid, text, text, text) from public, anon, authenticated, service_role;

drop function public.lohn_list_reviews(uuid, text, integer, integer);
create function public.lohn_list_reviews(
  p_lohn_user_id uuid,
  p_state text,
  p_page integer default 1,
  p_page_size integer default 25,
  p_search text default null
)
returns table (
  items jsonb,
  total_count bigint
)
language plpgsql
security definer
set search_path = ''
stable
as $$
declare
  v_branch public.branch_enum;
  v_offset integer;
  v_search text := nullif(btrim(p_search), '');
begin
  v_branch := public.internal_lohn_user_branch(p_lohn_user_id);

  if p_state is null or p_state not in ('exported', 'recent', 'completed') then
    raise exception 'unsupported state value' using errcode = 'P0004';
  end if;
  if p_page is null or p_page < 1 then
    raise exception 'page must be >= 1' using errcode = 'P0004';
  end if;
  if p_page_size is null or p_page_size < 1 or p_page_size > 100 then
    raise exception 'page_size must be between 1 and 100' using errcode = 'P0004';
  end if;
  if v_search is not null and length(v_search) > 100 then
    raise exception 'search too long' using errcode = 'P0004';
  end if;
  if v_search is not null then
    v_search := replace(replace(replace(v_search, '\', '\\'), '%', '\%'), '_', '\_');
  end if;

  v_offset := (p_page - 1) * p_page_size;

  return query
  with filtered as (
    select s.*,
      (select l.personalnummer from public.zvoove_links l where l.applicant_id = s.applicant_id order by l.created_at desc limit 1) as personalnummer
    from public.internal_lohn_review_states(v_branch) s
    where s.state = p_state
      and public.internal_lohn_search_match(s.applicant_id, s.first_name, s.last_name, v_search)
  ),
  paged as (
    select
      f.applicant_id,
      f.first_name,
      f.last_name,
      f.personalnummer,
      f.state,
      f.exported_at,
      f.last_completed_at,
      f.last_document_export_at,
      f.new_document_count,
      f.activity_at
    from filtered f
    order by f.activity_at desc nulls last, f.applicant_id
    limit p_page_size
    offset v_offset
  )
  select
    coalesce((select jsonb_agg(row_to_json(paged)) from paged), '[]'::jsonb),
    (select count(*) from filtered);
end;
$$;

revoke all on function public.lohn_list_reviews(uuid, text, integer, integer, text) from public;
revoke all on function public.lohn_list_reviews(uuid, text, integer, integer, text) from anon;
revoke all on function public.lohn_list_reviews(uuid, text, integer, integer, text) from authenticated;
grant execute on function public.lohn_list_reviews(uuid, text, integer, integer, text) to service_role;

-- =======================================================================
-- 11) Archive list / detail state: reason, current period, retention status
-- =======================================================================
create or replace function public.office_list_archived_applicants(
  p_search text default null,
  p_operational_outcome text default null,
  p_page integer default 1,
  p_page_size integer default 25,
  p_office_branch public.branch_enum default null
)
returns table (items jsonb, total_count bigint)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_search text := nullif(btrim(p_search), '');
begin
  if p_office_branch is null then
    raise exception 'office branch is required' using errcode = 'P0004';
  end if;
  if p_page is null or p_page < 1 then
    raise exception 'page must be >= 1' using errcode = 'P0004';
  end if;
  if p_page_size is null or p_page_size < 1 or p_page_size > 100 then
    raise exception 'page_size must be between 1 and 100' using errcode = 'P0004';
  end if;
  if p_operational_outcome is not null and p_operational_outcome not in ('active', 'nicht_angetreten', 'manuell_erledigt') then
    raise exception 'unsupported operational_outcome value' using errcode = 'P0004';
  end if;

  return query
  with filtered as (
    select
      a.id as applicant_id,
      p.first_name,
      p.last_name,
      a.email,
      p.branch,
      (select l.personalnummer from public.zvoove_links l where l.applicant_id = a.id order by l.created_at desc limit 1) as personalnummer,
      coalesce(o.outcome, 'active') as operational_outcome,
      ex.exported_at,
      (ex.exported_at is not null) as exported,
      ar.archived_at,
      ar.source as archive_source,
      ar.reason as archive_reason,
      -- Retention: 30 uninterrupted days in THIS archive period, then the
      -- handoff job records an assessment; deletion itself stays disabled.
      (ar.archived_at + interval '30 days') as retention_review_due_at,
      case
        when h.status = 'ready_for_review' then 'handed_off'
        when h.status is not null then h.status
        when ar.archived_at + interval '30 days' <= now() then 'due'
        else 'archived_waiting'
      end as retention_status,
      h.handed_off_at as retention_handed_off_at,
      (select count(*) from public.applicant_archive_events ev
         where ev.applicant_id = a.id and ev.event_type in ('restored', 'reactivated'))::integer as reactivation_count,
      (select ev.event_type from public.applicant_archive_events ev
         where ev.applicant_id = a.id and ev.event_type in ('restored', 'reactivated')
         order by ev.created_at desc, ev.id desc limit 1) as last_reactivation_type
    from public.applicant_archives ar
    join public.applicants a on a.id = ar.applicant_id
    join public.applicant_profiles p on p.applicant_id = a.id
    left join public.applicant_operational_outcomes o on o.applicant_id = a.id
    left join public.applicant_retention_handoffs h
      on h.applicant_id = ar.applicant_id and h.period_archived_at = ar.archived_at
    left join lateral (
      select max(t.resolved_at) as exported_at
      from public.applicant_zvoove_export_attempts t
      where t.applicant_id = a.id and t.status in ('success', 'already_current') and t.resolved_at is not null
    ) ex on true
    where p.branch = p_office_branch
      and (p_operational_outcome is null or coalesce(o.outcome, 'active') = p_operational_outcome)
      and (
        v_search is null
        or p.first_name ilike '%' || v_search || '%'
        or p.last_name ilike '%' || v_search || '%'
        or a.email ilike '%' || v_search || '%'
        or (coalesce(p.first_name, '') || ' ' || coalesce(p.last_name, '')) ilike '%' || v_search || '%'
        or (coalesce(p.last_name, '') || ' ' || coalesce(p.first_name, '')) ilike '%' || v_search || '%'
        or a.id::text ilike '%' || v_search || '%'
        or exists (
          select 1 from public.zvoove_links l
          where l.applicant_id = a.id and l.personalnummer ilike '%' || v_search || '%'
        )
      )
  ),
  paged as (
    select * from filtered
    order by archived_at desc, applicant_id
    limit p_page_size offset (p_page - 1) * p_page_size
  )
  select
    coalesce((select jsonb_agg(row_to_json(paged) order by paged.archived_at desc, paged.applicant_id) from paged), '[]'::jsonb),
    (select count(*) from filtered);
end;
$$;

revoke all on function public.office_list_archived_applicants(text, text, integer, integer, public.branch_enum) from public, anon, authenticated;
grant execute on function public.office_list_archived_applicants(text, text, integer, integer, public.branch_enum) to service_role;

drop function public.office_get_archive_states(uuid[], public.branch_enum);
create function public.office_get_archive_states(
  p_applicant_ids uuid[],
  p_office_branch public.branch_enum
)
returns table (applicant_id uuid, archived_at timestamptz, archive_source text, archive_reason text, retention_status text)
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
  select ar.applicant_id, ar.archived_at, ar.source, ar.reason,
    case
      when h.status = 'ready_for_review' then 'handed_off'
      when h.status is not null then h.status
      when ar.archived_at + interval '30 days' <= now() then 'due'
      else 'archived_waiting'
    end
  from public.applicant_archives ar
  join public.applicant_profiles p on p.applicant_id = ar.applicant_id
  left join public.applicant_retention_handoffs h
    on h.applicant_id = ar.applicant_id and h.period_archived_at = ar.archived_at
  where ar.applicant_id = any(p_applicant_ids) and p.branch = p_office_branch;
end;
$$;

revoke all on function public.office_get_archive_states(uuid[], public.branch_enum) from public, anon, authenticated;
grant execute on function public.office_get_archive_states(uuid[], public.branch_enum) to service_role;
