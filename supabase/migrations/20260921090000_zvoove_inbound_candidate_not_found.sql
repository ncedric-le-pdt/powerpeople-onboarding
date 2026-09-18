-- Zvoove integration — bounded candidate-detail 404 handling (Ticket T8B
-- Part 1).
--
-- Confirmed live evidence: a candidate referenced by the changelog can
-- later return HTTP 404 from GET /temp-staffing-de/v3/candidates/{id}
-- (candidate 300006127: Updated in the changelog, subsequently 404).
-- Today every candidate-GET failure — a 404 exactly like a timeout, a
-- 5xx, or a rate limit — finalizes to 'processing_failed', which is
-- unconditionally auto-claimable again on every future pass
-- (zvoove_inbound_claim_candidate's own claimable-status list). A
-- candidate whose Zvoove resource is genuinely, permanently gone would
-- therefore be retried forever, indistinguishable from a transient
-- blip. This migration adds a bounded, evidence-based escalation path
-- for that one specific case, without touching how any other failure
-- mode is handled.
--
-- Explicit, deliberate semantics (approved architecture, corrected
-- before implementation):
--   - HTTP 404 on the candidate-detail GET: increments a per-candidate
--     streak (count + first-seen timestamp) and escalates to a new
--     blocked status, 'candidate_not_found', only once BOTH a minimum
--     consecutive-404 count AND a minimum elapsed time since the first
--     404 in the current streak are satisfied. Neither condition alone
--     is sufficient — see the threshold functions' own comments for why
--     both are needed against a 5-minute polling cadence that is not
--     guaranteed to be exact.
--   - A SUCCESSFUL candidate-detail GET resets the streak to
--     (NULL, 0) — regardless of what happens afterward
--     (office_unmapped, candidate_data_incomplete,
--     personalnummer_unresolved, identity_conflict, import_failed, or a
--     genuine successful import). All of these outcomes are only
--     reachable after a successful GET, so all of them are equally
--     valid proof the candidate's resource currently exists.
--   - Any OTHER (non-404) candidate-GET failure — timeout, network
--     error, 429, 5xx, 400, 401/403, a malformed/invalid response —
--     PRESERVES the streak completely unchanged. None of these proves
--     the candidate exists or does not exist, so none of them should
--     move the streak in either direction. This is why
--     zvoove_inbound_finalize_candidate (the existing, generic,
--     already-heavily-used finalize RPC) is NOT modified at all in
--     this migration: it remains the exact path for every non-404
--     failure, untouched, and never touches the new streak columns.
--     The reset for a successful GET is instead a separate, dedicated
--     RPC (zvoove_inbound_reset_candidate_not_found_streak), called
--     exactly once by the TypeScript orchestration immediately after a
--     candidate-detail GET succeeds — before any of the several
--     downstream branches that generic finalize RPC is still used for
--     — so every one of those downstream outcomes is covered by a
--     single call site rather than duplicated at each branch.
--
-- Sections:
--   1) zvoove_inbound_candidates: add first_not_found_at (nullable) and
--      consecutive_not_found_count (not null default 0). Both default
--      to "no streak recorded" for every existing row — this migration
--      never retroactively interprets a pre-existing processing_failed/
--      not_found row as already being mid-streak; any such row's
--      streak begins fresh, from zero, only once this migration is
--      active and a new 404 is observed for it going forward. No
--      last_not_found_at column: last_attempted_at (already existing)
--      already is that value whenever last_error_code='not_found', so
--      a dedicated column would be pure duplication.
--   2) Status vocabulary extended with 'candidate_not_found' — a new
--      blocked status, deliberately excluded from
--      zvoove_inbound_claim_candidate's claimable set (unchanged by
--      this migration — it already only lists
--      discovered/processing_failed/import_failed by name, so a status
--      value it never names is automatically never claimable).
--   3) zvoove_inbound_candidate_not_found_count_threshold /
--      zvoove_inbound_candidate_not_found_elapsed_threshold — named
--      constant functions, mirroring
--      zvoove_inbound_candidate_claim_staleness_threshold's own shape,
--      so the two numbers are independently tunable without touching
--      any RPC body.
--   4) zvoove_inbound_finalize_candidate_not_found — the sole,
--      dedicated, atomically-fenced RPC for a 404 outcome: increments
--      the streak and decides processing_failed vs candidate_not_found
--      in one UPDATE statement, using the row's own pre-image values
--      for both the increment and the threshold check, so two
--      concurrent/overlapping workers can never double-count or race
--      past the threshold.
--   5) zvoove_inbound_reset_candidate_not_found_streak — the sole,
--      dedicated, atomically-fenced RPC for the successful-GET reset,
--      called once per successful GET regardless of downstream outcome.
--   6) zvoove_inbound_requeue_candidate_not_found — targeted,
--      single-candidate requeue (never bulk-by-status): a 404 is
--      inherently a per-candidate condition (unlike office_unmapped/
--      personalnummer_unresolved, which are genuinely systemic and
--      correctly served by the existing bulk
--      zvoove_inbound_requeue_blocked) — bulk-requeuing every
--      candidate_not_found row because one candidate reappeared would
--      needlessly re-claim every other still-genuinely-gone candidate.

-- ---------------------------------------------------------------------
-- 1) zvoove_inbound_candidates: schema extension
-- ---------------------------------------------------------------------
alter table public.zvoove_inbound_candidates
  add column first_not_found_at timestamptz;

alter table public.zvoove_inbound_candidates
  add column consecutive_not_found_count integer not null default 0;

grant select (first_not_found_at, consecutive_not_found_count)
on public.zvoove_inbound_candidates
to service_role;

-- ---------------------------------------------------------------------
-- 2) status vocabulary extension
-- ---------------------------------------------------------------------
alter table public.zvoove_inbound_candidates
  drop constraint zvoove_inbound_candidates_status_check;

alter table public.zvoove_inbound_candidates
  add constraint zvoove_inbound_candidates_status_check
  check (status in (
    'discovered', 'processing_failed', 'office_unmapped', 'personalnummer_unresolved',
    'candidate_data_incomplete', 'identity_conflict', 'import_failed', 'imported',
    'candidate_not_found'
  ));

-- ---------------------------------------------------------------------
-- 3) threshold constants
-- ---------------------------------------------------------------------
-- Both conditions are required together (see the dedicated finalize RPC
-- below) against a 5-minute polling cadence that systemd's own
-- OnUnitActiveSec does not guarantee to be exact (see the T8A
-- architecture report) — the count alone would let a burst of rapid
-- reclaim/retry cycles reach 6 in minutes; the elapsed time alone would
-- let a single candidate stuck retrying every 5 minutes for half an
-- hour on a genuinely transient issue (were it somehow miscounted as
-- 404s) escalate on count 1. Six confirmed 404 observations spread
-- across at least 30 real minutes is deliberately conservative in the
-- direction of "keep retrying," not "escalate eagerly" — a false
-- negative here just means a few more harmless retries; a false
-- positive means a candidate that does exist gets wrongly blocked.
create function public.zvoove_inbound_candidate_not_found_count_threshold()
returns integer
language sql
immutable
as $$
  select 6;
$$;

revoke all on function public.zvoove_inbound_candidate_not_found_count_threshold() from public;
revoke all on function public.zvoove_inbound_candidate_not_found_count_threshold() from anon;
revoke all on function public.zvoove_inbound_candidate_not_found_count_threshold() from authenticated;
grant execute on function public.zvoove_inbound_candidate_not_found_count_threshold() to service_role;

create function public.zvoove_inbound_candidate_not_found_elapsed_threshold()
returns interval
language sql
immutable
as $$
  select interval '30 minutes';
$$;

revoke all on function public.zvoove_inbound_candidate_not_found_elapsed_threshold() from public;
revoke all on function public.zvoove_inbound_candidate_not_found_elapsed_threshold() from anon;
revoke all on function public.zvoove_inbound_candidate_not_found_elapsed_threshold() from authenticated;
grant execute on function public.zvoove_inbound_candidate_not_found_elapsed_threshold() to service_role;

-- ---------------------------------------------------------------------
-- 4) zvoove_inbound_finalize_candidate_not_found
-- ---------------------------------------------------------------------
-- The sole path for a 404 outcome. Fenced identically to
-- zvoove_inbound_finalize_candidate (id + live claim_token match).
-- Every assignment in this single UPDATE reads the row's PRE-IMAGE
-- values (standard SQL UPDATE semantics: every SET expression sees the
-- row as it was before this statement, never another SET target's new
-- value) — so the status CASE expression's own count/elapsed
-- computations are guaranteed consistent with the count/timestamp
-- actually being written, atomically, in the same statement as the
-- fencing check. No separate read-then-decide round trip exists for
-- two overlapping workers to race inside.
create function public.zvoove_inbound_finalize_candidate_not_found(
  p_id uuid,
  p_claim_token uuid
)
returns table (
  id uuid,
  status text
)
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.zvoove_inbound_candidates c
  set
    first_not_found_at = coalesce(c.first_not_found_at, now()),
    consecutive_not_found_count = c.consecutive_not_found_count + 1,
    last_error_code = 'not_found',
    attempt_count = c.attempt_count + 1,
    last_attempted_at = now(),
    claim_token = null,
    claimed_at = null,
    status = case
      when c.consecutive_not_found_count + 1 >= public.zvoove_inbound_candidate_not_found_count_threshold()
       and now() - coalesce(c.first_not_found_at, now()) >= public.zvoove_inbound_candidate_not_found_elapsed_threshold()
      then 'candidate_not_found'
      else 'processing_failed'
    end
  where c.id = p_id
    and c.claim_token = p_claim_token
  returning c.id, c.status into id, status;

  if not found then
    raise exception 'claim not found or already finalized' using errcode = 'P0002';
  end if;

  return next;
end;
$$;

revoke all on function public.zvoove_inbound_finalize_candidate_not_found(uuid, uuid) from public;
revoke all on function public.zvoove_inbound_finalize_candidate_not_found(uuid, uuid) from anon;
revoke all on function public.zvoove_inbound_finalize_candidate_not_found(uuid, uuid) from authenticated;
grant execute on function public.zvoove_inbound_finalize_candidate_not_found(uuid, uuid) to service_role;

-- ---------------------------------------------------------------------
-- 5) zvoove_inbound_reset_candidate_not_found_streak
-- ---------------------------------------------------------------------
-- Called exactly once by the TypeScript orchestration immediately after
-- a candidate-detail GET succeeds — before office mapping, field
-- validation, Personalnummer resolution, or import are ever attempted
-- — so every one of those downstream outcomes (including a genuine
-- successful import) is covered by this single call site. A harmless
-- no-op UPDATE when the streak is already (NULL, 0), which is the
-- common case for a candidate that has never 404'd.
create function public.zvoove_inbound_reset_candidate_not_found_streak(
  p_id uuid,
  p_claim_token uuid
)
returns table (id uuid)
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.zvoove_inbound_candidates c
  set first_not_found_at = null, consecutive_not_found_count = 0
  where c.id = p_id
    and c.claim_token = p_claim_token
  returning c.id into id;

  if not found then
    raise exception 'claim not found or already finalized' using errcode = 'P0002';
  end if;

  return next;
end;
$$;

revoke all on function public.zvoove_inbound_reset_candidate_not_found_streak(uuid, uuid) from public;
revoke all on function public.zvoove_inbound_reset_candidate_not_found_streak(uuid, uuid) from anon;
revoke all on function public.zvoove_inbound_reset_candidate_not_found_streak(uuid, uuid) from authenticated;
grant execute on function public.zvoove_inbound_reset_candidate_not_found_streak(uuid, uuid) to service_role;

-- ---------------------------------------------------------------------
-- 6) zvoove_inbound_requeue_candidate_not_found
-- ---------------------------------------------------------------------
-- Targeted, single-candidate requeue — never bulk-by-status (see this
-- file's own header comment for why). Resets the streak to (NULL, 0)
-- on requeue: without this, a requeued candidate that immediately
-- 404s again would instantly re-satisfy both thresholds from the OLD
-- streak's already-elapsed timestamp on its very first retry,
-- defeating the entire purpose of giving it a fresh chance.
create function public.zvoove_inbound_requeue_candidate_not_found(
  p_id uuid
)
returns table (id uuid)
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.zvoove_inbound_candidates c
  set
    status = 'discovered',
    claim_token = null,
    claimed_at = null,
    first_not_found_at = null,
    consecutive_not_found_count = 0
  where c.id = p_id
    and c.status = 'candidate_not_found'
  returning c.id into id;

  if not found then
    raise exception 'candidate not found or not currently candidate_not_found' using errcode = 'P0002';
  end if;

  return next;
end;
$$;

revoke all on function public.zvoove_inbound_requeue_candidate_not_found(uuid) from public;
revoke all on function public.zvoove_inbound_requeue_candidate_not_found(uuid) from anon;
revoke all on function public.zvoove_inbound_requeue_candidate_not_found(uuid) from authenticated;
grant execute on function public.zvoove_inbound_requeue_candidate_not_found(uuid) to service_role;
