-- Office Export v1 (Ticket 5.13.6) — export history table + recording RPC.
--
-- This migration adds only the persistence side of the export feature:
-- an append-only history table and the one RPC that atomically validates
-- eligibility and records an export. PDF/ZIP generation itself happens
-- entirely in the application layer (lib/office/applicant-export-service.ts)
-- — nothing about file generation belongs in the database.
--
-- Design mirrors applicant_workflow_events (20260814090000): a small,
-- purpose-built append-only log, not a general audit_logs table. Unlike
-- the workflow table, there is no "current state" table here — export
-- history has no current state to track, only a growing log, so
-- applicant_export_history is the only table this migration creates.
--
-- export_version is computed inside the RPC (max(existing)+1, starting
-- at 1) rather than a database SEQUENCE or IDENTITY column, because it
-- must be scoped per-applicant, not global — see office_record_applicant_export
-- below for the row-locking that keeps this race-free under concurrent
-- calls for the same applicant.

create table public.applicant_export_history (
  id uuid primary key default gen_random_uuid(),
  applicant_id uuid not null
    references public.applicants (id) on delete cascade,
  generated_by uuid
    references auth.users (id) on delete set null,
  generated_at timestamptz not null default now(),
  generated_filename text not null,
  export_version integer not null check (export_version >= 1),
  constraint applicant_export_history_unique_version
    unique (applicant_id, export_version)
);

create index idx_applicant_export_history_applicant_id_generated_at
  on public.applicant_export_history (applicant_id, generated_at);

alter table public.applicant_export_history enable row level security;

-- No UPDATE/DELETE grant anywhere in this migration — append-only is
-- enforced by never granting write access to anything but this RPC (via
-- SECURITY DEFINER, running as postgres, the table owner). This SELECT
-- grant exists solely so service_role's own direct reads (integration
-- tests, any future diagnostic read) can query it — matching every
-- other current-state/history table's grant in this project. No audit
-- UI reads this table in this ticket (explicitly out of scope).
grant select (id, applicant_id, generated_by, generated_at, generated_filename, export_version)
  on public.applicant_export_history to service_role;

-- ---------------------------------------------------------------------
-- office_record_applicant_export
-- ---------------------------------------------------------------------
-- Called by lib/office/applicant-export-service.ts only *after* the PDF
-- and ZIP have already been successfully built in memory — this RPC
-- never generates or touches file content, it only records that a given
-- filename was produced and hands back the version number to embed in
-- it. This ordering means a failed PDF/ZIP build never creates a history
-- row, and a successful build always does (the service treats a failed
-- RPC call as a failed export overall, matching every other Office
-- mutation's atomicity expectation in this project).
--
-- Eligibility: only an applicant whose current Office workflow status is
-- 'export_ready' may be exported — the same terminal state
-- WorkflowActions already gates the "Exportieren" button on client-side;
-- this is the authoritative server-side re-check (Ticket 5.13.3 §16's
-- "every mutation independently re-verifies" convention). Re-exporting
-- an already-exported applicant is allowed and expected (the ticket's
-- own "if exported multiple times, version numbers increment
-- naturally") — 'export_ready' is a terminal state that nothing in this
-- codebase transitions out of, so this is the only reachable state for
-- every export, first or repeat.
--
-- The workflow row is locked with `for update` before export_version is
-- computed from applicant_export_history — without it, two concurrent
-- export calls for the same applicant could both compute the same next
-- version and violate applicant_export_history_unique_version, or worse,
-- silently race on which filename "won". Locking the *workflow* row
-- (not applicant_export_history directly) is sufficient: every export
-- call for one applicant serializes through this single row exactly like
-- office_transition_applicant_workflow's own locking already does for
-- transitions.
create function public.office_record_applicant_export(
  p_applicant_id uuid,
  p_office_user_id uuid,
  p_generated_filename text
)
returns table (
  export_version integer,
  generated_at timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_status public.office_workflow_status_enum;
  v_trimmed_filename text;
  v_next_version integer;
  v_generated_at timestamptz;
begin
  v_trimmed_filename := btrim(p_generated_filename);
  if v_trimmed_filename is null or v_trimmed_filename = '' then
    raise exception 'generated filename is required' using errcode = 'P0004';
  end if;
  if char_length(v_trimmed_filename) > 255 then
    raise exception 'generated filename is too long' using errcode = 'P0004';
  end if;

  select status into v_status
  from public.applicant_office_workflow
  where applicant_id = p_applicant_id
  for update;

  if not found then
    raise exception 'workflow not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  if v_status <> 'export_ready' then
    raise exception 'applicant is not export-ready'
      using errcode = 'P0003';
  end if;

  select coalesce(max(h.export_version), 0) + 1 into v_next_version
  from public.applicant_export_history h
  where h.applicant_id = p_applicant_id;

  insert into public.applicant_export_history
    (applicant_id, generated_by, generated_filename, export_version)
  values
    (p_applicant_id, p_office_user_id, v_trimmed_filename, v_next_version)
  returning applicant_export_history.generated_at into v_generated_at;

  return query select v_next_version, v_generated_at;
end;
$$;

revoke all on function public.office_record_applicant_export(uuid, uuid, text) from public;
revoke all on function public.office_record_applicant_export(uuid, uuid, text) from anon;
revoke all on function public.office_record_applicant_export(uuid, uuid, text) from authenticated;
grant execute on function public.office_record_applicant_export(uuid, uuid, text) to service_role;
