-- Zvoove integration — outbound structured-data export database
-- foundation (Ticket T9.1).
--
-- Scope is deliberately narrow, matching every prior Zvoove ticket's own
-- discipline: durable export-concurrency fencing plus a purpose-built
-- audit table. No HTTP client, no Zvoove PUT/GET call, no mapping logic,
-- no Office UI — those are later tickets (T9.2+). Applying this
-- migration must not itself export anything; every new function here is
-- inert until a future, explicit Office-triggered service calls it.
--
-- Identity reconciliation and export success are kept as separate facts
-- (architecture decision, T9 review round 4): zvoove_export_acquire_claim
-- establishes exclusivity and eligibility only; a later, still-inert
-- zvoove_export_reconcile_link_resource lets a future resolver correct
-- durable resource identity under an active claim, independently of
-- whatever the export attempt itself goes on to do; and
-- zvoove_export_finalize_attempt always releases the claim and records
-- the export outcome together, in the same statement, using the same
-- token — regardless of whether reconciliation happened or what its
-- outcome was.
--
-- zvoove_update_link_resource (20260917090000) is left completely
-- unmodified. Inspection confirmed it performs an unconditional
-- `update ... where applicant_id = p_applicant_id`, with no fencing of
-- any kind — safe for its own existing (currently untriggered) callers,
-- but not safe to reuse under an active export claim, since it could
-- mutate resource identity without proving the caller still holds the
-- export lock for that applicant. Rather than add fencing to a function
-- with existing tests/callers, this migration adds a new, additive,
-- claim-fenced companion (zvoove_export_reconcile_link_resource) for the
-- export flow specifically to use instead.

-- ---------------------------------------------------------------------
-- zvoove_links: add export-claim fencing columns.
-- Nullable, no default — mirrors zvoove_inbound_checkpoint's
-- ingestion_claim_token/ingestion_claimed_at pair exactly. A null token
-- means "no export currently in flight for this link," the same
-- resting state every other claim/lease pair in this codebase starts
-- from.
-- ---------------------------------------------------------------------
alter table public.zvoove_links
  add column export_claim_token uuid,
  add column export_claimed_at timestamptz;

grant select (export_claim_token, export_claimed_at) on public.zvoove_links to service_role;

-- ---------------------------------------------------------------------
-- Staleness threshold — plain constant SQL function, exactly mirroring
-- zvoove_inbound_candidate_claim_staleness_threshold()'s own shape.
-- 5 minutes: worst-case live work per export attempt is a small,
-- bounded number of Zvoove HTTP calls (one identity-resolution GET,
-- optionally a second on candidate->employee fallback, one PUT, one
-- post-write verification GET), each bounded by the existing 10-second
-- Zvoove request timeout — comfortably under 5 minutes even in the
-- worst case, while still short enough that a genuinely abandoned claim
-- (a crashed process) doesn't block a legitimate retry for long.
-- ---------------------------------------------------------------------
create function public.zvoove_export_claim_staleness_threshold()
returns interval
language sql
immutable
as $$
  select interval '5 minutes';
$$;

revoke all on function public.zvoove_export_claim_staleness_threshold() from public;
revoke all on function public.zvoove_export_claim_staleness_threshold() from anon;
revoke all on function public.zvoove_export_claim_staleness_threshold() from authenticated;
grant execute on function public.zvoove_export_claim_staleness_threshold() to service_role;

-- ---------------------------------------------------------------------
-- applicant_zvoove_export_attempts
-- Purpose-built, append-only-in-spirit audit table (rows are updated
-- exactly once, from 'pending' to a terminal status, never deleted or
-- further mutated) — matching applicant_invitation_attempts' and
-- belehrung_send_attempts' own established shape for "an outbound send
-- attempt with a result," not a general audit_logs table.
--
-- claim_token is this row's own copy of the export_claim_token that was
-- active on zvoove_links at the moment this attempt was created — kept
-- independently of zvoove_links.export_claim_token (which
-- zvoove_export_finalize_attempt clears as part of releasing the claim)
-- so the matching pending attempt can still be found and finalized in
-- the same statement that clears it.
--
-- resolved_resource_type/resolved_zvoove_resource_id are seeded from
-- the link's currently-stored values at claim time (a reasonable,
-- honest starting point even if the attempt never reaches finalize —
-- e.g. a crashed process) and may be overwritten at finalize time with
-- whatever a future live resolution actually determined — see
-- zvoove_export_finalize_attempt below.
--
-- Never stores: ZVOOVE_API_KEY, Authorization headers, raw Zvoove
-- request/response bodies, full IBAN, or unnecessary applicant PII.
-- attempted_fields holds logical field NAMES only (e.g. 'birthDate',
-- 'iban'), never values.
-- ---------------------------------------------------------------------
create table public.applicant_zvoove_export_attempts (
  id uuid primary key default gen_random_uuid(),
  applicant_id uuid not null
    references public.applicants (id) on delete cascade,
  personalnummer text not null
    check (length(btrim(personalnummer)) > 0),
  resolved_resource_type text
    check (resolved_resource_type is null or resolved_resource_type in ('candidate', 'employee')),
  resolved_zvoove_resource_id text,
  initiated_by uuid
    references auth.users (id) on delete set null,
  claim_token uuid,
  status text not null default 'pending'
    check (status in ('pending', 'success', 'already_current', 'verification_failed', 'failed')),
  attempted_fields text[] not null default '{}',
  error_code text,
  created_at timestamptz not null default now(),
  resolved_at timestamptz
);

create index idx_applicant_zvoove_export_attempts_applicant_id_created_at
  on public.applicant_zvoove_export_attempts (applicant_id, created_at);

alter table public.applicant_zvoove_export_attempts enable row level security;

-- No applicant-facing or Office-facing policy, and no INSERT/UPDATE/
-- DELETE grant to anything — every write happens exclusively through
-- the SECURITY DEFINER RPCs below (running as postgres, the table
-- owner, regardless of the caller's own grants). This SELECT grant
-- exists solely so service_role's own direct reads (this project's
-- integration tests, any future diagnostic read) can query it, matching
-- every other history table's grant in this project.
grant select (
  id, applicant_id, personalnummer, resolved_resource_type, resolved_zvoove_resource_id,
  initiated_by, claim_token, status, attempted_fields, error_code, created_at, resolved_at
) on public.applicant_zvoove_export_attempts to service_role;

-- ---------------------------------------------------------------------
-- zvoove_export_acquire_claim
-- The single entry point for starting a structured-data export attempt.
-- Performs, in order, every precondition this ticket's architecture
-- requires before any external Zvoove call may ever be made:
--   1. branch authorization — the exact office_get_applicant_detail
--      convention (join applicants+applicant_profiles, P0002 on a
--      wrong-branch or nonexistent applicant, never distinguishing the
--      two — an existence oracle for a branch Office cannot access
--      would itself be a leak);
--   2. export eligibility — the exact office_record_applicant_export
--      convention (workflow status must be 'export_ready', P0003
--      otherwise, message text matches that RPC's own verbatim);
--   3. linkage existence — a zvoove_links row must already exist for
--      this applicant (P0002, reusing zvoove_update_link_resource's own
--      "zvoove link not found for applicant %" message convention);
--   4. exclusivity — the atomic claim itself, identical in shape to
--      every other claim RPC in this codebase (zvoove_inbound_claim_candidate,
--      claim_zvoove_invitation): a single UPDATE whose WHERE clause
--      folds the "no active lease, or a stale one" condition directly
--      into the fencing check, never a separate SELECT-then-decide step.
--
-- A currently-held, non-stale claim is not an error — exactly like
-- zvoove_inbound_acquire_ingestion_lease, this returns zero rows (not
-- an exception) in that case, which the caller reports as a
-- "concurrent export" outcome. No applicant_zvoove_export_attempts row
-- is created for a contended claim attempt — only a real, successful
-- claim creates one, atomically, in the same statement.
--
-- Stale-reclaim abandonment (review round 2 fix): when this function
-- succeeds by RECLAIMING a stale claim (as opposed to claiming a
-- link that had no active claim at all), the pending export attempt
-- belonging to the exact old, superseded token is finalized as
-- status='failed', error_code='claim_abandoned' in the same
-- transaction, before the new pending attempt is created — otherwise
-- that old attempt would sit at 'pending' forever, since the only RPC
-- that could ever finalize it (zvoove_export_finalize_attempt) fences
-- on zvoove_links.export_claim_token, which this same reclaim already
-- overwrites. This is scoped to the EXACT old token, never a broad
-- "every pending attempt for this applicant" update — see below for
-- why one applicant can only ever have at most one genuinely live
-- claim, making this a non-issue in practice, but the WHERE clause
-- still names the exact token defensively.
--
-- Concurrency safety for capturing "the exact old token superseded by
-- THIS successful claim": this function reads the current row via
-- `select ... for update` and holds that row lock for the remainder of
-- the (short, single-statement-sequence, no external I/O) function
-- body — no concurrent caller can also be reading or mutating this
-- exact row until this transaction commits or rolls back. This is the
-- same "select ... for update, decide, then mutate" shape
-- office_transition_applicant_workflow already uses for an equivalent
-- single-row, single-writer-at-a-time decision — chosen here over
-- T4/T5/T6's atomic-WHERE-clause CAS shape specifically because that
-- shape has no way to also capture the exact pre-image value of the
-- column it overwrites. Under the lock, two concurrent callers can
-- never both observe the row as "stale and claimable" and both proceed
-- to reclaim it: the second caller's own `for update` blocks until the
-- first commits, then re-reads the now-fresh (just-claimed) row and
-- correctly finds it no longer stale, taking the routine "already
-- held" empty-result path instead.
--
-- Fail-closed invariant on the old attempt: a stale claim's token is
-- created only alongside a pending attempt row, in this same function,
-- in the same transaction — so under normal operation a stale token
-- always has a matching pending attempt to abandon. If that invariant
-- is ever found violated (the finalize-old-attempt update matches zero
-- rows), this function raises P0005 and lets the exception roll back
-- the whole transaction, including the claim-acquisition update that
-- already ran — never silently proceeding with inconsistent audit
-- state, and never leaving zvoove_links partially mutated.
--
-- p_office_user_id is trusted from the caller exactly like every other
-- Office-facing RPC in this project (lib/office/session.ts's
-- verifyOfficeSession() is what authoritatively establishes it before
-- this function is ever called) — recorded as initiated_by on the new
-- attempt row.
-- ---------------------------------------------------------------------
create function public.zvoove_export_acquire_claim(
  p_applicant_id uuid,
  p_office_branch public.branch_enum,
  p_office_user_id uuid
)
returns table (
  export_claim_token uuid,
  export_attempt_id uuid,
  applicant_id uuid,
  personalnummer text,
  resource_type text,
  zvoove_resource_id text,
  zvoove_office_id integer,
  branch public.branch_enum
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_workflow_status public.office_workflow_status_enum;
  v_current public.zvoove_links;
  v_link public.zvoove_links;
  v_had_previous_claim boolean;
  v_previous_claim_token uuid;
  v_attempt_id uuid;
  v_abandoned_attempt_id uuid;
begin
  if p_applicant_id is null or p_office_branch is null then
    raise exception 'p_applicant_id and p_office_branch are required' using errcode = 'P0004';
  end if;

  if not exists (
    select 1
    from public.applicants a
    join public.applicant_profiles p on p.applicant_id = a.id
    where a.id = p_applicant_id
      and p.branch = p_office_branch
  ) then
    raise exception 'applicant not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  select w.status into v_workflow_status
  from public.applicant_office_workflow w
  where w.applicant_id = p_applicant_id;

  if not found or v_workflow_status <> 'export_ready' then
    raise exception 'applicant is not export-ready'
      using errcode = 'P0003';
  end if;

  select l.* into v_current
  from public.zvoove_links l
  where l.applicant_id = p_applicant_id
  for update;

  if not found then
    raise exception 'zvoove link not found for applicant %', p_applicant_id
      using errcode = 'P0002';
  end if;

  if not (
    v_current.export_claim_token is null
    or v_current.export_claimed_at < now() - public.zvoove_export_claim_staleness_threshold()
  ) then
    -- A live, non-stale claim is already held by someone else — a
    -- routine, expected concurrency outcome, not a failure. Zero rows
    -- returned, no exception, no attempt row created, nothing finalized.
    return;
  end if;

  v_had_previous_claim := v_current.export_claim_token is not null;
  v_previous_claim_token := v_current.export_claim_token;

  update public.zvoove_links l
  set export_claim_token = gen_random_uuid(), export_claimed_at = now()
  where l.applicant_id = p_applicant_id
  returning l.* into v_link;

  if v_had_previous_claim then
    update public.applicant_zvoove_export_attempts att
    set status = 'failed', error_code = 'claim_abandoned', resolved_at = now()
    where att.applicant_id = p_applicant_id
      and att.claim_token = v_previous_claim_token
      and att.status = 'pending'
    returning att.id into v_abandoned_attempt_id;

    if not found then
      raise exception 'stale export claim % for applicant % had no matching pending export attempt to abandon',
        v_previous_claim_token, p_applicant_id
        using errcode = 'P0005';
    end if;
  end if;

  insert into public.applicant_zvoove_export_attempts (
    applicant_id, personalnummer, resolved_resource_type, resolved_zvoove_resource_id,
    initiated_by, claim_token, status
  ) values (
    v_link.applicant_id, v_link.personalnummer, v_link.resource_type, v_link.zvoove_resource_id,
    p_office_user_id, v_link.export_claim_token, 'pending'
  )
  returning id into v_attempt_id;

  return query
  select v_link.export_claim_token, v_attempt_id, v_link.applicant_id, v_link.personalnummer,
    v_link.resource_type, v_link.zvoove_resource_id, v_link.zvoove_office_id, v_link.branch;
end;
$$;

revoke all on function public.zvoove_export_acquire_claim(uuid, public.branch_enum, uuid) from public;
revoke all on function public.zvoove_export_acquire_claim(uuid, public.branch_enum, uuid) from anon;
revoke all on function public.zvoove_export_acquire_claim(uuid, public.branch_enum, uuid) from authenticated;
grant execute on function public.zvoove_export_acquire_claim(uuid, public.branch_enum, uuid) to service_role;

-- ---------------------------------------------------------------------
-- zvoove_export_reconcile_link_resource
-- Additive, claim-fenced companion to zvoove_update_link_resource — see
-- this migration's own header for why the existing function is left
-- unmodified rather than retrofitted with fencing. Identical mutation
-- (resource_type/zvoove_resource_id only; applicant_id, personalnummer,
-- zvoove_office_id, and branch are never touched), but the WHERE clause
-- additionally requires the caller to supply the exact export_claim_token
-- currently held on this link — a stale, superseded, or fabricated
-- token matches zero rows and is rejected with P0002, exactly mirroring
-- zvoove_inbound_finalize_candidate's own claim/finalize fencing
-- convention. Deliberately does not itself touch
-- applicant_zvoove_export_attempts or the claim's lifecycle — a future
-- caller may invoke this zero or one times between acquiring and
-- finalizing the same claim, and finalization always happens
-- separately, regardless of whether reconciliation happened.
-- ---------------------------------------------------------------------
create function public.zvoove_export_reconcile_link_resource(
  p_applicant_id uuid,
  p_claim_token uuid,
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
  if p_claim_token is null then
    raise exception 'p_claim_token is required' using errcode = 'P0004';
  end if;

  if p_resource_type not in ('candidate', 'employee') then
    raise exception 'resource_type must be candidate or employee'
      using errcode = 'P0004';
  end if;

  update public.zvoove_links l
  set
    resource_type = p_resource_type,
    zvoove_resource_id = p_zvoove_resource_id
  where l.applicant_id = p_applicant_id
    and l.export_claim_token = p_claim_token;

  if not found then
    raise exception 'zvoove link not found for applicant, or the supplied export claim is not currently held'
      using errcode = 'P0002';
  end if;

  return query
  select l.id, l.applicant_id, l.personalnummer, l.resource_type, l.zvoove_resource_id,
    l.zvoove_office_id, l.branch, l.created_at, l.updated_at
  from public.zvoove_links l
  where l.applicant_id = p_applicant_id;
end;
$$;

revoke all on function public.zvoove_export_reconcile_link_resource(uuid, uuid, text, text) from public;
revoke all on function public.zvoove_export_reconcile_link_resource(uuid, uuid, text, text) from anon;
revoke all on function public.zvoove_export_reconcile_link_resource(uuid, uuid, text, text) from authenticated;
grant execute on function public.zvoove_export_reconcile_link_resource(uuid, uuid, text, text) to service_role;

-- ---------------------------------------------------------------------
-- zvoove_export_finalize_attempt
-- Releases the export claim and records the attempt's final outcome
-- together, in the same statement, fenced by the same claim token —
-- matching this ticket's own atomicity requirement ("finalize audit +
-- release claim using the same claim token"). A stale/superseded/
-- fabricated token matches no row on zvoove_links and is rejected with
-- P0002 before anything is written, exactly like every other
-- claim-fenced finalize in this codebase; PL/pgSQL's own transactional
-- semantics mean that if the second update (finalizing the attempt row)
-- somehow finds nothing either, the exception it raises rolls back the
-- first update too — the claim is never released without also
-- recording a result, and no result is ever recorded without releasing
-- the claim.
--
-- p_resolved_resource_type/p_resolved_resource_id are optional
-- (default null): when supplied, they overwrite the attempt row's
-- claim-time-seeded values with whatever a live resolution actually
-- determined (see this migration's header); when omitted, the
-- claim-time values are left as they were.
-- ---------------------------------------------------------------------
create function public.zvoove_export_finalize_attempt(
  p_claim_token uuid,
  p_status text,
  p_error_code text default null,
  p_attempted_fields text[] default '{}',
  p_resolved_resource_type text default null,
  p_resolved_resource_id text default null
)
returns table (
  id uuid,
  applicant_id uuid,
  status text,
  resolved_at timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_link public.zvoove_links;
  v_attempt_id uuid;
  v_resolved_at timestamptz;
begin
  if p_claim_token is null then
    raise exception 'p_claim_token is required' using errcode = 'P0004';
  end if;

  if p_status not in ('success', 'already_current', 'verification_failed', 'failed') then
    raise exception 'invalid finalize status: %', p_status using errcode = 'P0004';
  end if;

  if p_resolved_resource_type is not null and p_resolved_resource_type not in ('candidate', 'employee') then
    raise exception 'resolved_resource_type must be candidate or employee' using errcode = 'P0004';
  end if;

  update public.zvoove_links l
  set export_claim_token = null, export_claimed_at = null
  where l.export_claim_token = p_claim_token
  returning l.* into v_link;

  if not found then
    raise exception 'export claim not found or already finalized' using errcode = 'P0002';
  end if;

  update public.applicant_zvoove_export_attempts att
  set
    status = p_status,
    error_code = p_error_code,
    attempted_fields = p_attempted_fields,
    resolved_resource_type = coalesce(p_resolved_resource_type, att.resolved_resource_type),
    resolved_zvoove_resource_id = coalesce(p_resolved_resource_id, att.resolved_zvoove_resource_id),
    resolved_at = now()
  where att.applicant_id = v_link.applicant_id
    and att.claim_token = p_claim_token
    and att.status = 'pending'
  returning att.id, att.resolved_at into v_attempt_id, v_resolved_at;

  if not found then
    raise exception 'pending export attempt not found for this claim' using errcode = 'P0002';
  end if;

  return query select v_attempt_id, v_link.applicant_id, p_status, v_resolved_at;
end;
$$;

revoke all on function public.zvoove_export_finalize_attempt(uuid, text, text, text[], text, text) from public;
revoke all on function public.zvoove_export_finalize_attempt(uuid, text, text, text[], text, text) from anon;
revoke all on function public.zvoove_export_finalize_attempt(uuid, text, text, text[], text, text) from authenticated;
grant execute on function public.zvoove_export_finalize_attempt(uuid, text, text, text[], text, text) to service_role;
