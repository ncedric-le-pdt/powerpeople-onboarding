-- Zvoove integration — invitation lifecycle eligibility guard.
--
-- Closes a confirmed production gap (found during the September 2026
-- applicant-cleanup investigation): T6's invitation pipeline derives
-- eligibility exclusively from zvoove_inbound_candidates.status =
-- 'imported' AND applicant_id IS NOT NULL — it never considers
-- applicants.status. An applicant who has already submitted onboarding
-- (or, in principle, reached 'completed'/'archived') therefore remains
-- reconciliation- and claim-eligible for a *new-applicant* onboarding
-- invitation indefinitely. Confirmed harmless in production today only
-- because RESEND_API_KEY/RECOVERY_EMAIL_FROM are still unset — not
-- because the code itself prevents it.
--
-- Business invariant this migration enforces: an initial Zvoove
-- onboarding invitation may only progress toward sending while
-- applicants.status = 'in_progress'. applicant_office_workflow.status is
-- deliberately NOT part of this decision — that table already answers a
-- different question ("how far has HR gotten reviewing a submission?"),
-- explicitly documented as independent of applicants.status since
-- 20260814090000_office_applicant_review_workflow.sql, and the existing
-- reminder-eligibility RPC (internal_list_automatic_reminder_candidates)
-- already sets the precedent of gating on applicants.status alone.
--
-- Architecture investigation (see the ticket's own architecture report)
-- found the gap needs closing at three points, not one:
--   1. zvoove_invitation_reconcile() — stop creating new invitation rows
--      for a non-in_progress applicant.
--   2. claim_zvoove_invitation() — stop claiming/reclaiming a pending,
--      failed, or stale-claimed invitation whose applicant is no longer
--      in_progress. Without this, an invitation row created while the
--      applicant was still in_progress (or left 'failed' from a prior
--      send error) could still be claimed and sent after the applicant
--      later submits — reconciliation alone does not prevent that.
--   3. verify_zvoove_invitation_attempt_ownership() — the final pre-send
--      check, immediately before the external Resend call. Closes the
--      one remaining, already-acknowledged residual channel: a stale
--      worker reclaiming an invitation whose earlier attempt may have
--      already been delivered (see this file's own header comment,
--      point 2) while the applicant, now holding a genuinely working
--      link, completes onboarding concurrently with the reclaim.
--
-- (1) and (2) preserve their existing signatures — CREATE OR REPLACE is
-- sufficient. (3) requires DROP + CREATE: distinguishing "ownership
-- lost" from "ownership valid but applicant no longer eligible" cannot
-- be expressed by the existing single `owned boolean` output column, and
-- the architecture review explicitly preferred returning the extra
-- column over adding a second network round trip. No other function,
-- view, or table in this schema references
-- verify_zvoove_invitation_attempt_ownership (verified by inspection —
-- it is a leaf RPC called only by processing-service.ts), so the DROP
-- carries no CASCADE risk.
--
-- Token behavior is unchanged: create_zvoove_invitation_attempt (T6,
-- untouched by this migration) still mints and commits a recovery token
-- before this final check runs. If the check now blocks the send, that
-- token simply expires normally (3 days) — it was never included in any
-- email, so nothing can be leaked from it. No revocation/cleanup logic
-- is introduced here; see the architecture report for why none is
-- needed.

-- ---------------------------------------------------------------------
-- 1) zvoove_invitation_reconcile — add applicant lifecycle eligibility
--    to the existing T5-handoff predicate. All existing idempotency
--    (ON CONFLICT DO NOTHING) and inbound-state predicates
--    (status='imported', applicant_id is not null) are unchanged.
-- ---------------------------------------------------------------------
create or replace function public.zvoove_invitation_reconcile()
returns table (id uuid)
language plpgsql
security definer
set search_path = ''
as $$
begin
  return query
  insert into public.applicant_invitations (zvoove_inbound_candidate_id, applicant_id, status)
  select zic.id, zic.applicant_id, 'pending'
  from public.zvoove_inbound_candidates zic
  join public.applicants a on a.id = zic.applicant_id
  where zic.status = 'imported'
    and zic.applicant_id is not null
    and a.status = 'in_progress'
  on conflict (zvoove_inbound_candidate_id) do nothing
  returning applicant_invitations.id;
end;
$$;

revoke all on function public.zvoove_invitation_reconcile() from public;
revoke all on function public.zvoove_invitation_reconcile() from anon;
revoke all on function public.zvoove_invitation_reconcile() from authenticated;
grant execute on function public.zvoove_invitation_reconcile() to service_role;

-- ---------------------------------------------------------------------
-- 2) claim_zvoove_invitation — add the identical applicant-status
--    requirement to every claimable branch (pending, failed,
--    stale-claimed reclaim alike — a single WHERE-level EXISTS applies
--    uniformly to all three, not a per-branch check). Claim-token
--    minting, staleness threshold, and concurrency/fencing semantics
--    are otherwise byte-identical to the existing function.
-- ---------------------------------------------------------------------
create or replace function public.claim_zvoove_invitation(p_id uuid)
returns table (
  id uuid,
  zvoove_inbound_candidate_id uuid,
  applicant_id uuid,
  status text,
  claim_token uuid,
  claimed_at timestamptz,
  attempt_count integer,
  last_attempted_at timestamptz,
  last_error_code text,
  sent_at timestamptz,
  created_at timestamptz,
  updated_at timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
begin
  return query
  update public.applicant_invitations ai
  set status = 'claimed', claim_token = gen_random_uuid(), claimed_at = now()
  where ai.id = p_id
    and (
      ai.status in ('pending', 'failed')
      or (ai.status = 'claimed' and ai.claimed_at < now() - public.zvoove_invitation_claim_staleness_threshold())
    )
    and exists (
      select 1 from public.applicants a
      where a.id = ai.applicant_id
        and a.status = 'in_progress'
    )
  returning ai.id, ai.zvoove_inbound_candidate_id, ai.applicant_id, ai.status, ai.claim_token, ai.claimed_at,
    ai.attempt_count, ai.last_attempted_at, ai.last_error_code, ai.sent_at, ai.created_at, ai.updated_at;
end;
$$;

revoke all on function public.claim_zvoove_invitation(uuid) from public;
revoke all on function public.claim_zvoove_invitation(uuid) from anon;
revoke all on function public.claim_zvoove_invitation(uuid) from authenticated;
grant execute on function public.claim_zvoove_invitation(uuid) to service_role;

-- ---------------------------------------------------------------------
-- 3) verify_zvoove_invitation_attempt_ownership — DROP + CREATE: the
--    return shape gains a second column so the caller can distinguish
--    "ownership lost" (owned=false — unrelated to applicant lifecycle,
--    handled exactly as before: never finalized, left for whichever
--    worker actually owns it) from "ownership still valid but the
--    applicant is no longer eligible" (owned=true, eligible=false — a
--    new outcome the caller must finalize itself, since no other worker
--    will ever touch this claim). `eligible` is resolved from the
--    invitation's own stable applicant_id, independent of which
--    claim_token currently holds it — it answers "is this invitation's
--    applicant still in_progress", not "does the caller still own it";
--    those are the two orthogonal questions this function was extended
--    to answer.
-- ---------------------------------------------------------------------
drop function if exists public.verify_zvoove_invitation_attempt_ownership(uuid, uuid, uuid);

create function public.verify_zvoove_invitation_attempt_ownership(
  p_invitation_id uuid,
  p_claim_token uuid,
  p_attempt_id uuid
)
returns table (
  owned boolean,
  eligible boolean
)
language sql
security definer
set search_path = ''
stable
as $$
  select
    exists (
      select 1
      from public.applicant_invitations ai
      join public.applicant_invitation_attempts att
        on att.invitation_id = ai.id
      where ai.id = p_invitation_id
        and ai.claim_token = p_claim_token
        and ai.status = 'claimed'
        and att.id = p_attempt_id
        and att.status = 'pending'
    ) as owned,
    coalesce(
      (
        select a.status = 'in_progress'
        from public.applicant_invitations ai
        join public.applicants a on a.id = ai.applicant_id
        where ai.id = p_invitation_id
      ),
      false
    ) as eligible;
$$;

revoke all on function public.verify_zvoove_invitation_attempt_ownership(uuid, uuid, uuid) from public;
revoke all on function public.verify_zvoove_invitation_attempt_ownership(uuid, uuid, uuid) from anon;
revoke all on function public.verify_zvoove_invitation_attempt_ownership(uuid, uuid, uuid) from authenticated;
grant execute on function public.verify_zvoove_invitation_attempt_ownership(uuid, uuid, uuid) to service_role;
