-- Zvoove integration — inbound polling checkpoint & durable candidate
-- work-item foundation (Ticket T4).
--
-- Scope is deliberately narrow: durable changelog-ingestion checkpoint
-- state (a fencing-leased singleton) and durable per-candidate
-- discovery/classification work items, stopping honestly at
-- "personalnummer_unresolved" or "office_unmapped". No applicant,
-- applicant_profiles, or zvoove_links row is ever created by anything
-- in this migration — that is explicitly T5's job, once a legitimate
-- Personalnummer-resolution mechanism is authorized. No assumption is
-- made anywhere here that personalnummer equals the Zvoove API
-- resource id.
--
-- Two independent concerns, kept separate per the approved
-- architecture:
--   A. zvoove_inbound_checkpoint — "did we finish reading every page of
--      this changelog window." A single row, mutated only through a
--      fencing-token lease so a stalled/crashed ingestion run can never
--      corrupt or race a newer run's progress.
--   B. zvoove_inbound_candidates — "what do we durably know about this
--      one Zvoove candidate resource id." One row per resource id,
--      forever (a full, non-partial unique constraint — a repeatedly
--      failing candidate is retried in place, never re-inserted as a
--      new logical work item).
--
-- No zvoove_inbound_events table: every T4 requirement (retry
-- observability, blocked-state visibility, history-for-decisions) is
-- already served by zvoove_inbound_candidates' own status/
-- attempt_count/last_attempted_at/last_error_code columns. Adding a
-- second, append-only table with no concrete consumer in this ticket
-- would be complexity for its own sake — see the implementation
-- report for the explicit reasoning.

-- ---------------------------------------------------------------------
-- zvoove_inbound_checkpoint
-- Singleton (id is a checked constant, not a natural key) — there is
-- exactly one candidate-changelog ingestion stream today. Deliberately
-- created with NO seed row: applying this migration must not itself
-- activate production polling. activated_at/last_confirmed_to only
-- come into existence via zvoove_inbound_activate_polling, a one-time,
-- irreversible action a later ticket/operator triggers deliberately.
-- ---------------------------------------------------------------------
create table public.zvoove_inbound_checkpoint (
  id integer primary key,
  activated_at timestamptz not null,
  last_confirmed_to timestamptz not null,
  ingestion_claim_token uuid,
  ingestion_claimed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint zvoove_inbound_checkpoint_singleton check (id = 1)
);

create trigger set_zvoove_inbound_checkpoint_updated_at
  before update on public.zvoove_inbound_checkpoint
  for each row
  execute function set_updated_at();

alter table public.zvoove_inbound_checkpoint enable row level security;

grant select (
  id, activated_at, last_confirmed_to, ingestion_claim_token, ingestion_claimed_at,
  created_at, updated_at
) on public.zvoove_inbound_checkpoint to service_role;

-- ---------------------------------------------------------------------
-- zvoove_inbound_candidates
-- One durable logical work item per discovered Zvoove candidate
-- resource id, permanently — zvoove_resource_id's unique constraint is
-- full, never partial-by-status, so a candidate that fails repeatedly
-- is retried in place rather than accumulating duplicate rows.
--
-- No candidate PII (name/email/phone) is stored here — those are
-- re-fetched fresh, via the existing T2 read-only client, at whatever
-- future moment actually needs them (T5's import step), not stockpiled
-- while a row sits blocked in this table.
-- ---------------------------------------------------------------------
create table public.zvoove_inbound_candidates (
  id uuid primary key default gen_random_uuid(),
  zvoove_resource_id text not null
    check (length(btrim(zvoove_resource_id)) > 0),
  zvoove_office_id integer,
  -- Single-column state, matching this codebase's own convention for
  -- feature-scoped closed vocabularies (CHECK, not a native enum type
  -- — see zvoove_links.resource_type's identical reasoning in
  -- 20260917090000_zvoove_linkage_foundation.sql). Deliberately no
  -- 'imported'/success state: actual applicant/link creation is T5's
  -- responsibility, not this table's.
  status text not null default 'discovered'
    check (status in ('discovered', 'processing_failed', 'office_unmapped', 'personalnummer_unresolved')),
  claim_token uuid,
  claimed_at timestamptz,
  attempt_count integer not null default 0,
  last_attempted_at timestamptz,
  last_error_code text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint zvoove_inbound_candidates_resource_id_key unique (zvoove_resource_id)
);

create index idx_zvoove_inbound_candidates_status on public.zvoove_inbound_candidates (status);

create trigger set_zvoove_inbound_candidates_updated_at
  before update on public.zvoove_inbound_candidates
  for each row
  execute function set_updated_at();

alter table public.zvoove_inbound_candidates enable row level security;

-- No applicant-facing or Office-facing policy — same posture as every
-- other business table in this schema. This table is never joined by
-- applicant-facing code, and Office gets no access at all in T4 (a
-- later ticket may add a narrow, branch-scoped read-only office_* RPC
-- once there is something Office-relevant to show).
grant select (
  id, zvoove_resource_id, zvoove_office_id, status, claim_token, claimed_at,
  attempt_count, last_attempted_at, last_error_code, created_at, updated_at
) on public.zvoove_inbound_candidates to service_role;

-- ---------------------------------------------------------------------
-- Staleness thresholds — plain constant SQL functions, exactly
-- mirroring automatic_reminder_claim_staleness_threshold()'s own shape
-- (language sql immutable, no security definer/search_path needed
-- since a bare constant touches no tables).
--
-- The ingestion lease threshold is generous (a full multi-page poll
-- run, occasionally slow, should never be prematurely reclaimed) while
-- the candidate claim threshold is short (a single detail-GET-and-
-- classify step is fast) — two independently-tunable values for two
-- different kinds of work, per the approved architecture.
-- ---------------------------------------------------------------------
create function public.zvoove_inbound_ingestion_lease_staleness_threshold()
returns interval
language sql
immutable
as $$
  select interval '30 minutes';
$$;

revoke all on function public.zvoove_inbound_ingestion_lease_staleness_threshold() from public;
revoke all on function public.zvoove_inbound_ingestion_lease_staleness_threshold() from anon;
revoke all on function public.zvoove_inbound_ingestion_lease_staleness_threshold() from authenticated;
grant execute on function public.zvoove_inbound_ingestion_lease_staleness_threshold() to service_role;

create function public.zvoove_inbound_candidate_claim_staleness_threshold()
returns interval
language sql
immutable
as $$
  select interval '10 minutes';
$$;

revoke all on function public.zvoove_inbound_candidate_claim_staleness_threshold() from public;
revoke all on function public.zvoove_inbound_candidate_claim_staleness_threshold() from anon;
revoke all on function public.zvoove_inbound_candidate_claim_staleness_threshold() from authenticated;
grant execute on function public.zvoove_inbound_candidate_claim_staleness_threshold() to service_role;

-- ---------------------------------------------------------------------
-- zvoove_inbound_activate_polling
-- One-time, irreversible activation — inserts the singleton checkpoint
-- row with an explicit, caller-supplied activated_at (no default of
-- now(), forcing the caller to be deliberate about the exact moment).
-- Raises P0003 if already activated — activation is a single fact that
-- can happen exactly once for the lifetime of this table, never
-- silently re-applied. This RPC existing does not mean production has
-- been activated; nothing in this migration calls it.
-- ---------------------------------------------------------------------
create function public.zvoove_inbound_activate_polling(
  p_activated_at timestamptz
)
returns table (
  id integer,
  activated_at timestamptz,
  last_confirmed_to timestamptz,
  ingestion_claim_token uuid,
  ingestion_claimed_at timestamptz,
  created_at timestamptz,
  updated_at timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_activated_at is null then
    raise exception 'p_activated_at is required' using errcode = 'P0004';
  end if;

  return query
  insert into public.zvoove_inbound_checkpoint (id, activated_at, last_confirmed_to)
  values (1, p_activated_at, p_activated_at)
  -- Targeted by constraint name, not a bare column list — "on conflict
  -- (id)" would be ambiguous here between the table column and this
  -- function's own RETURNS TABLE "id" OUT parameter, which PL/pgSQL
  -- exposes as a same-named variable throughout the function body.
  on conflict on constraint zvoove_inbound_checkpoint_pkey do nothing
  returning
    zvoove_inbound_checkpoint.id, zvoove_inbound_checkpoint.activated_at,
    zvoove_inbound_checkpoint.last_confirmed_to, zvoove_inbound_checkpoint.ingestion_claim_token,
    zvoove_inbound_checkpoint.ingestion_claimed_at, zvoove_inbound_checkpoint.created_at,
    zvoove_inbound_checkpoint.updated_at;

  if not found then
    raise exception 'zvoove inbound polling has already been activated' using errcode = 'P0003';
  end if;
end;
$$;

revoke all on function public.zvoove_inbound_activate_polling(timestamptz) from public;
revoke all on function public.zvoove_inbound_activate_polling(timestamptz) from anon;
revoke all on function public.zvoove_inbound_activate_polling(timestamptz) from authenticated;
grant execute on function public.zvoove_inbound_activate_polling(timestamptz) to service_role;

-- ---------------------------------------------------------------------
-- zvoove_inbound_acquire_ingestion_lease
-- Atomic compare-and-swap lease acquisition. Raises P0002 if polling
-- has never been activated (a genuine misconfiguration, surfaced
-- loudly). Returns zero rows (not an error) when a live lease is
-- already held by someone else — routine, expected, not a failure.
-- Also returns last_confirmed_to (the value as of acquisition) so the
-- caller can compute its polling window without a second round trip.
-- ---------------------------------------------------------------------
create function public.zvoove_inbound_acquire_ingestion_lease()
returns table (
  ingestion_claim_token uuid,
  last_confirmed_to timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_exists boolean;
begin
  select exists (select 1 from public.zvoove_inbound_checkpoint c where c.id = 1) into v_exists;

  if not v_exists then
    raise exception 'zvoove inbound polling has not been activated' using errcode = 'P0002';
  end if;

  return query
  update public.zvoove_inbound_checkpoint c
  set ingestion_claim_token = gen_random_uuid(), ingestion_claimed_at = now()
  where c.id = 1
    and (
      c.ingestion_claim_token is null
      or c.ingestion_claimed_at < now() - public.zvoove_inbound_ingestion_lease_staleness_threshold()
    )
  returning c.ingestion_claim_token, c.last_confirmed_to;
end;
$$;

revoke all on function public.zvoove_inbound_acquire_ingestion_lease() from public;
revoke all on function public.zvoove_inbound_acquire_ingestion_lease() from anon;
revoke all on function public.zvoove_inbound_acquire_ingestion_lease() from authenticated;
grant execute on function public.zvoove_inbound_acquire_ingestion_lease() to service_role;

-- ---------------------------------------------------------------------
-- zvoove_inbound_release_ingestion_lease
-- Clean early release (a run finished or failed cleanly, without
-- crashing) — lets the very next tick reacquire immediately instead of
-- waiting out the full staleness window. Requires the matching token;
-- a mismatched/stale release attempt is a safe no-op (returns false),
-- never an error — releasing a lease you no longer hold is not a bug
-- worth alarming on, just a fact to report back to the caller.
-- ---------------------------------------------------------------------
create function public.zvoove_inbound_release_ingestion_lease(
  p_token uuid
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.zvoove_inbound_checkpoint
  set ingestion_claim_token = null, ingestion_claimed_at = null
  where id = 1 and ingestion_claim_token = p_token;

  return found;
end;
$$;

revoke all on function public.zvoove_inbound_release_ingestion_lease(uuid) from public;
revoke all on function public.zvoove_inbound_release_ingestion_lease(uuid) from anon;
revoke all on function public.zvoove_inbound_release_ingestion_lease(uuid) from authenticated;
grant execute on function public.zvoove_inbound_release_ingestion_lease(uuid) to service_role;

-- ---------------------------------------------------------------------
-- zvoove_inbound_advance_checkpoint
-- Fencing and mutation are ATOMIC — the token match AND the
-- monotonicity guard are both enforced directly in the single UPDATE's
-- own WHERE clause below, not in a separate SELECT-then-decide step
-- beforehand. A prior version of this function read the row, validated
-- it in PL/pgSQL, and only then issued a second, separate UPDATE with
-- no token condition of its own — leaving a real window in which a
-- worker whose lease had already been legitimately reclaimed by
-- someone else (its token check having passed against now-stale data)
-- could still unconditionally overwrite last_confirmed_to and clear
-- the new, current lease. Folding both conditions into the UPDATE's
-- WHERE clause removes that window entirely: the database decides,
-- atomically, whether this call's token and target are still valid
-- against the live row, in the same statement that would mutate it.
--
-- Required behavior, all enforced without a check-then-act gap:
--   - p_token IS NULL              -> raise P0004 immediately (never
--                                     evaluated against IS DISTINCT
--                                     FROM, whose NULL-vs-NULL semantics
--                                     would otherwise treat "no token"
--                                     as matching "no active lease")
--   - not activated                -> raise P0002
--   - no active lease / wrong      -> the atomic UPDATE matches zero
--     token / superseded token        rows; the subsequent diagnostic
--                                     read (which authorizes nothing —
--                                     the mutate-or-not decision was
--                                     already made above) finds the
--                                     token doesn't match and returns
--                                     silently (zero rows) — not an
--                                     error; a newer run already owns
--                                     the checkpoint now, or none does
--   - p_new_to < last_confirmed_to -> the atomic UPDATE matches zero
--     (with a currently-valid         rows (the monotonicity condition
--     token)                          also lives in its WHERE clause);
--                                     the diagnostic read confirms the
--                                     token IS still valid, so the only
--                                     remaining explanation is raised
--                                     as P0004 — checkpoint and the
--                                     caller's own still-held lease are
--                                     both left completely untouched
--   - p_new_to == last_confirmed_to -> allowed (>=); lease released
--   - p_new_to > last_confirmed_to  -> advances; lease released
-- ---------------------------------------------------------------------
create function public.zvoove_inbound_advance_checkpoint(
  p_token uuid,
  p_new_to timestamptz
)
returns table (
  last_confirmed_to timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_current public.zvoove_inbound_checkpoint;
begin
  if p_token is null then
    raise exception 'p_token is required' using errcode = 'P0004';
  end if;

  update public.zvoove_inbound_checkpoint c
  set last_confirmed_to = p_new_to, ingestion_claim_token = null, ingestion_claimed_at = null
  where c.id = 1
    and c.ingestion_claim_token = p_token
    and p_new_to >= c.last_confirmed_to
  returning c.last_confirmed_to into last_confirmed_to;

  if found then
    return next;
    return;
  end if;

  -- The atomic attempt above found no matching row. Everything from
  -- here on is diagnostic only, to choose a safe, informative
  -- response — it authorizes no mutation, so any staleness in this
  -- read cannot reintroduce the race the UPDATE above already closed.
  select * into v_current from public.zvoove_inbound_checkpoint c where c.id = 1;

  if not found then
    raise exception 'zvoove inbound polling has not been activated' using errcode = 'P0002';
  end if;

  if v_current.ingestion_claim_token is distinct from p_token then
    return;
  end if;

  raise exception 'checkpoint cannot move backward (new_to % precedes last_confirmed_to %)',
    p_new_to, v_current.last_confirmed_to
    using errcode = 'P0004';
end;
$$;

revoke all on function public.zvoove_inbound_advance_checkpoint(uuid, timestamptz) from public;
revoke all on function public.zvoove_inbound_advance_checkpoint(uuid, timestamptz) from anon;
revoke all on function public.zvoove_inbound_advance_checkpoint(uuid, timestamptz) from authenticated;
grant execute on function public.zvoove_inbound_advance_checkpoint(uuid, timestamptz) to service_role;

-- ---------------------------------------------------------------------
-- zvoove_inbound_discover_candidate
-- Idempotent upsert, gated by the ingestion lease token — a superseded
-- run fails fast here (P0003) on its very first write after being
-- reclaimed, rather than silently continuing to burn effort under a
-- dead lease. Always returns exactly one row (freshly inserted or
-- pre-existing) — discovering the same resource id twice is always
-- safe, whether from overlapping polling windows, duplicate changelog
-- entries, or re-reading pages after a crash.
-- ---------------------------------------------------------------------
create function public.zvoove_inbound_discover_candidate(
  p_ingestion_claim_token uuid,
  p_zvoove_resource_id text
)
returns table (
  id uuid,
  zvoove_resource_id text,
  zvoove_office_id integer,
  status text,
  claim_token uuid,
  claimed_at timestamptz,
  attempt_count integer,
  last_attempted_at timestamptz,
  last_error_code text,
  created_at timestamptz,
  updated_at timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_zvoove_resource_id is null or length(btrim(p_zvoove_resource_id)) = 0 then
    raise exception 'zvoove_resource_id must not be blank' using errcode = 'P0004';
  end if;

  if not exists (
    select 1 from public.zvoove_inbound_checkpoint c
    where c.id = 1 and c.ingestion_claim_token = p_ingestion_claim_token
  ) then
    raise exception 'ingestion lease is no longer valid' using errcode = 'P0003';
  end if;

  insert into public.zvoove_inbound_candidates (zvoove_resource_id)
  values (p_zvoove_resource_id)
  -- Targeted by constraint name, not a bare column list — same
  -- ambiguity risk as zvoove_inbound_activate_polling above, since
  -- this function's own RETURNS TABLE also has a zvoove_resource_id
  -- OUT parameter.
  on conflict on constraint zvoove_inbound_candidates_resource_id_key do nothing;

  return query
  select c.id, c.zvoove_resource_id, c.zvoove_office_id, c.status, c.claim_token, c.claimed_at,
    c.attempt_count, c.last_attempted_at, c.last_error_code, c.created_at, c.updated_at
  from public.zvoove_inbound_candidates c
  where c.zvoove_resource_id = p_zvoove_resource_id;
end;
$$;

revoke all on function public.zvoove_inbound_discover_candidate(uuid, text) from public;
revoke all on function public.zvoove_inbound_discover_candidate(uuid, text) from anon;
revoke all on function public.zvoove_inbound_discover_candidate(uuid, text) from authenticated;
grant execute on function public.zvoove_inbound_discover_candidate(uuid, text) to service_role;

-- ---------------------------------------------------------------------
-- zvoove_inbound_claim_candidate
-- Only 'discovered'/'processing_failed' rows are claimable — the two
-- blocked states (office_unmapped, personalnummer_unresolved) are
-- never selected here, by construction, satisfying "blocked states
-- must not be automatically retried every polling pass" at the
-- database layer, not by caller discipline. Returns zero rows (not an
-- error) when the row is already live-claimed by someone else, is in a
-- blocked status, or does not exist — all ordinary, expected outcomes,
-- exactly mirroring claim_automatic_document_reminder's own
-- "empty result, never an exception, for the routine case" convention.
-- ---------------------------------------------------------------------
create function public.zvoove_inbound_claim_candidate(
  p_id uuid
)
returns table (
  id uuid,
  zvoove_resource_id text,
  zvoove_office_id integer,
  status text,
  claim_token uuid,
  claimed_at timestamptz,
  attempt_count integer,
  last_attempted_at timestamptz,
  last_error_code text,
  created_at timestamptz,
  updated_at timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
begin
  return query
  update public.zvoove_inbound_candidates c
  set claim_token = gen_random_uuid(), claimed_at = now()
  where c.id = p_id
    and c.status in ('discovered', 'processing_failed')
    and (
      c.claim_token is null
      or c.claimed_at < now() - public.zvoove_inbound_candidate_claim_staleness_threshold()
    )
  returning c.id, c.zvoove_resource_id, c.zvoove_office_id, c.status, c.claim_token, c.claimed_at,
    c.attempt_count, c.last_attempted_at, c.last_error_code, c.created_at, c.updated_at;
end;
$$;

revoke all on function public.zvoove_inbound_claim_candidate(uuid) from public;
revoke all on function public.zvoove_inbound_claim_candidate(uuid) from anon;
revoke all on function public.zvoove_inbound_claim_candidate(uuid) from authenticated;
grant execute on function public.zvoove_inbound_claim_candidate(uuid) to service_role;

-- ---------------------------------------------------------------------
-- zvoove_inbound_finalize_candidate
-- Requires BOTH the work-item id and the exact current claim_token —
-- the fencing-token compare-and-swap that makes the Worker A / Worker B
-- race safe: if A's claim went stale and B reclaimed with a new token,
-- A's eventual finalize call matches zero rows (the row's claim_token
-- is now B's, or already cleared by B's own finalize) and raises P0002
-- — A's result is discarded, B remains authoritative, and the row is
-- never modified twice for the same underlying attempt. This exactly
-- mirrors finalize_automatic_document_reminder's own "not found or
-- already finalized -> P0002" convention.
--
-- p_status may only be one of the three states reachable FROM a claim
-- (processing_failed / office_unmapped / personalnummer_unresolved) —
-- never 'discovered' itself, which only zvoove_inbound_requeue_blocked
-- may set.
-- ---------------------------------------------------------------------
create function public.zvoove_inbound_finalize_candidate(
  p_id uuid,
  p_claim_token uuid,
  p_status text,
  p_zvoove_office_id integer,
  p_error_code text
)
returns table (
  id uuid,
  zvoove_resource_id text,
  zvoove_office_id integer,
  status text,
  claim_token uuid,
  claimed_at timestamptz,
  attempt_count integer,
  last_attempted_at timestamptz,
  last_error_code text,
  created_at timestamptz,
  updated_at timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_status not in ('processing_failed', 'office_unmapped', 'personalnummer_unresolved') then
    raise exception 'invalid finalize target status: %', p_status using errcode = 'P0004';
  end if;

  -- Table-aliased throughout (including the SET list's RHS and the
  -- WHERE clause) — this function's own RETURNS TABLE declares
  -- id/zvoove_office_id/attempt_count/claim_token as OUT parameters,
  -- which PL/pgSQL exposes as same-named variables; an unqualified
  -- reference to any of them here would be ambiguous, exactly like the
  -- ON CONFLICT fixes above.
  update public.zvoove_inbound_candidates c
  set
    status = p_status,
    zvoove_office_id = coalesce(p_zvoove_office_id, c.zvoove_office_id),
    last_error_code = p_error_code,
    attempt_count = c.attempt_count + 1,
    last_attempted_at = now(),
    claim_token = null,
    claimed_at = null
  where c.id = p_id and c.claim_token = p_claim_token;

  if not found then
    raise exception 'claim not found or already finalized' using errcode = 'P0002';
  end if;

  return query
  select c.id, c.zvoove_resource_id, c.zvoove_office_id, c.status, c.claim_token, c.claimed_at,
    c.attempt_count, c.last_attempted_at, c.last_error_code, c.created_at, c.updated_at
  from public.zvoove_inbound_candidates c
  where c.id = p_id;
end;
$$;

revoke all on function public.zvoove_inbound_finalize_candidate(uuid, uuid, text, integer, text) from public;
revoke all on function public.zvoove_inbound_finalize_candidate(uuid, uuid, text, integer, text) from anon;
revoke all on function public.zvoove_inbound_finalize_candidate(uuid, uuid, text, integer, text) from authenticated;
grant execute on function public.zvoove_inbound_finalize_candidate(uuid, uuid, text, integer, text) to service_role;

-- ---------------------------------------------------------------------
-- zvoove_inbound_requeue_blocked
-- The only way a blocked row (office_unmapped / personalnummer_unresolved)
-- becomes eligible for automatic processing again — deliberately
-- invoked (e.g. after a new zvoove_office_branches mapping is added, or
-- once a later ticket establishes a legitimate Personalnummer source),
-- never called automatically by the polling/processing pass itself.
-- Requeues back to 'discovered' (not directly to a later state) so the
-- normal classification path re-checks everything fresh in one pass,
-- rather than maintaining two narrower "recheck-office-only"/
-- "recheck-identity-only" code paths. attempt_count/last_attempted_at/
-- last_error_code are preserved (lifetime history), only claim_token/
-- claimed_at are cleared.
-- ---------------------------------------------------------------------
create function public.zvoove_inbound_requeue_blocked(
  p_from_status text
)
returns table (
  id uuid
)
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_from_status not in ('office_unmapped', 'personalnummer_unresolved') then
    raise exception 'requeue is only allowed from office_unmapped or personalnummer_unresolved, got %', p_from_status
      using errcode = 'P0004';
  end if;

  return query
  update public.zvoove_inbound_candidates c
  set status = 'discovered', claim_token = null, claimed_at = null
  where c.status = p_from_status
  returning c.id;
end;
$$;

revoke all on function public.zvoove_inbound_requeue_blocked(text) from public;
revoke all on function public.zvoove_inbound_requeue_blocked(text) from anon;
revoke all on function public.zvoove_inbound_requeue_blocked(text) from authenticated;
grant execute on function public.zvoove_inbound_requeue_blocked(text) to service_role;
