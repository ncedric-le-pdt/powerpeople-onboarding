-- Zvoove integration — safe activation/T0 boundary for automatic
-- onboarding polling (Ticket T8B Part 2, minimal design).
--
-- Problem: runZvooveInboundIngestion() unconditionally subtracts a
-- 5-minute overlap from last_confirmed_to before computing its
-- changelog window (see lib/zvoove/inbound/ingestion-service.ts).
-- Applied to the very first poll after activation, this means the
-- first request could ask Zvoove for events starting up to 5 minutes
-- before T0 — exactly the historical-candidate risk this ticket exists
-- to close. The 5-minute overlap itself remains correct and necessary
-- for ordinary steady-state polling reliability and is NOT removed
-- here; only the very first successful polling epoch after activation
-- must skip it.
--
-- Approved architecture (T8B Part 2 investigation report, minimal
-- design): add one durable, explicit fact — initial_window_completed_at
-- — rather than inferring "has the first window completed yet" from
-- last_confirmed_to == activated_at. That equality is not a sound
-- invariant: JS Date has millisecond resolution and
-- zvoove_inbound_advance_checkpoint's own monotonicity guard is
-- p_new_to >= last_confirmed_to (not strictly greater), so a genuine
-- first success whose windowTo happens to land in the same millisecond
-- as activated_at would leave the two values equal — indistinguishable
-- from "never advanced" under an equality check. A dedicated nullable
-- column removes that ambiguity by asking a direct question (IS NULL)
-- instead of inferring state from a coincidence-prone comparison.
--
-- Explicitly OUT OF SCOPE for this migration (see the approved
-- report): no historical-candidate baseline table, no change to T5
-- candidate eligibility, no change to T6 invitation eligibility/
-- reconciliation, no change to the existing candidate-404 mechanism, no
-- fix to the pre-existing advance_checkpoint-failure lease-hold
-- behavior (tracked as a separate follow-up). This migration does not
-- resolve whether a historical candidate can receive a genuinely new
-- Inserted event at/after T0 — that remains an open, externally-facing
-- semantic question this migration cannot and does not claim to answer.

-- ---------------------------------------------------------------------
-- 1) initial_window_completed_at
-- NULL from activation until the first successful checkpoint
-- advancement, then set exactly once and never touched again. Not
-- inferred from any other column — see the header comment above.
-- ---------------------------------------------------------------------
alter table public.zvoove_inbound_checkpoint
  add column initial_window_completed_at timestamptz;

grant select (initial_window_completed_at)
  on public.zvoove_inbound_checkpoint to service_role;

-- ---------------------------------------------------------------------
-- 2) zvoove_inbound_acquire_ingestion_lease
-- Now also returns initial_window_completed_at alongside the existing
-- last_confirmed_to, so the ingestion service can decide its window
-- without a second round trip. The RETURNS TABLE shape changes, so
-- this must be dropped and recreated (CREATE OR REPLACE cannot change
-- a function's return type) — grants do not survive a DROP, so they
-- are re-issued below, unchanged from before.
-- ---------------------------------------------------------------------
drop function public.zvoove_inbound_acquire_ingestion_lease();

create function public.zvoove_inbound_acquire_ingestion_lease()
returns table (
  ingestion_claim_token uuid,
  last_confirmed_to timestamptz,
  initial_window_completed_at timestamptz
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
  returning c.ingestion_claim_token, c.last_confirmed_to, c.initial_window_completed_at;
end;
$$;

revoke all on function public.zvoove_inbound_acquire_ingestion_lease() from public;
revoke all on function public.zvoove_inbound_acquire_ingestion_lease() from anon;
revoke all on function public.zvoove_inbound_acquire_ingestion_lease() from authenticated;
grant execute on function public.zvoove_inbound_acquire_ingestion_lease() to service_role;

-- ---------------------------------------------------------------------
-- 3) zvoove_inbound_advance_checkpoint
-- Unchanged return shape (still just last_confirmed_to) and unchanged
-- fencing/monotonicity behavior — CREATE OR REPLACE is sufficient, and
-- existing grants on this exact signature survive it untouched. The
-- only addition: the same atomic UPDATE that advances last_confirmed_to
-- also sets initial_window_completed_at via COALESCE, so it is written
-- exactly once (the first successful advancement) and never touched by
-- any later one. Uses p_new_to — the SAME value last_confirmed_to
-- itself receives — never a separately computed now(), so the two
-- columns can never disagree about "when did the first success happen."
-- ---------------------------------------------------------------------
create or replace function public.zvoove_inbound_advance_checkpoint(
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
  set last_confirmed_to = p_new_to,
      initial_window_completed_at = coalesce(c.initial_window_completed_at, p_new_to),
      ingestion_claim_token = null,
      ingestion_claimed_at = null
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
