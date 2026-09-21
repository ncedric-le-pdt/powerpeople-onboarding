-- Zvoove integration — targeted candidate_data_incomplete requeue
-- (Ticket T10.1).
--
-- Problem: the existing zvoove_inbound_requeue_blocked(p_from_status)
-- operates on EVERY row currently in the supplied status — safe when a
-- blocked status happens to have exactly one row, but production has
-- already been observed with more than one zvoove_inbound_candidates
-- row simultaneously in candidate_data_incomplete. Retrying one
-- corrected candidate must never silently also requeue an unrelated
-- candidate still genuinely missing data. This migration adds a
-- narrowly-targeted, single-row sibling — exactly the same shape as
-- the existing zvoove_inbound_requeue_candidate_not_found(uuid)
-- (20260921090000_zvoove_inbound_candidate_not_found.sql) — scoped to
-- this one status instead.

-- ---------------------------------------------------------------------
-- last_error_code / attempt_count / last_attempted_at decision
-- ---------------------------------------------------------------------
-- Neither existing requeue function clears these: zvoove_inbound_
-- requeue_blocked touches only status/claim_token/claimed_at, and
-- zvoove_inbound_requeue_candidate_not_found additionally clears only
-- its OWN failure-mode-specific streak fields (first_not_found_at,
-- consecutive_not_found_count) — never last_error_code, never
-- attempt_count, never last_attempted_at. This function follows that
-- same established convention exactly: last_error_code/attempt_count/
-- last_attempted_at are historical record of the PREVIOUS failed
-- attempt and are deliberately left untouched by a requeue — only the
-- next real processing attempt (via zvoove_inbound_finalize_candidate,
-- unmodified) ever advances them again.

-- ---------------------------------------------------------------------
-- Concurrency reasoning
-- ---------------------------------------------------------------------
-- A zvoove_inbound_candidates row can only ever REACH
-- candidate_data_incomplete through zvoove_inbound_finalize_candidate
-- (20260919090000_zvoove_inbound_import.sql), whose single UPDATE
-- statement sets claim_token = null, claimed_at = null in the SAME
-- atomic statement that sets status = 'candidate_data_incomplete'.
-- There is therefore no code path by which a row can be in
-- candidate_data_incomplete status while simultaneously holding a live
-- claim — reaching this status and having its claim cleared are the
-- same event. This function's own claim_token = null, claimed_at = null
-- is consequently always a safe no-op reassignment of already-null
-- values, never a theft of an active worker's in-progress claim. No
-- additional claim-token fencing is needed here for the same reason
-- zvoove_inbound_requeue_blocked and zvoove_inbound_requeue_
-- candidate_not_found need none: all three only ever touch rows in an
-- already-blocked (necessarily claim-free) status.
create function public.zvoove_inbound_requeue_candidate_data_incomplete(
  p_id uuid
)
returns table (id uuid)
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_id is null then
    raise exception 'p_id is required' using errcode = 'P0004';
  end if;

  update public.zvoove_inbound_candidates c
  set
    status = 'discovered',
    claim_token = null,
    claimed_at = null
  where c.id = p_id
    and c.status = 'candidate_data_incomplete'
  returning c.id into id;

  if not found then
    raise exception 'candidate not found or not currently candidate_data_incomplete' using errcode = 'P0002';
  end if;

  return next;
end;
$$;

revoke all on function public.zvoove_inbound_requeue_candidate_data_incomplete(uuid) from public;
revoke all on function public.zvoove_inbound_requeue_candidate_data_incomplete(uuid) from anon;
revoke all on function public.zvoove_inbound_requeue_candidate_data_incomplete(uuid) from authenticated;
grant execute on function public.zvoove_inbound_requeue_candidate_data_incomplete(uuid) to service_role;
