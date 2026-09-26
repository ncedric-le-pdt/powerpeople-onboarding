-- Zvoove integration — backoff before a failed invitation is reclaimable.
--
-- Confirmed gap: claim_zvoove_invitation()'s WHERE clause has always
-- reclaimed any 'failed' row immediately — no attempt-count check, no
-- delay — identically to how it treats a fresh 'pending' row. This was
-- harmless at the ~5-minute cadence of the now-disabled
-- powerpeople-zvoove-onboarding.timer (OnCalendar=*:0/5): a permanently
-- failing invitation (bad RESEND_API_KEY, a permanently-rejected
-- recipient domain, a Resend outage) was retried roughly every 5
-- minutes. The Tickets 2-5 fast-discovery cutover moved invitation
-- processing onto powerpeople-zvoove-discovery.timer's own 10-second
-- cadence (OnCalendar=*-*-* *:*:0/10, see lib/zvoove/discovery-cycle.ts)
-- without ever revisiting claim_zvoove_invitation's reclaim predicate —
-- the same permanently-failing row is now reclaimed, and generates a
-- brand-new outbound Resend API call with a brand-new idempotency key
-- (processing-service.ts always mints `zvoove-invitation:${attempt.
-- attemptId}` fresh per attempt, so Resend's own idempotency protection
-- never collapses these), roughly every 10 seconds — about a 30x
-- increase in request volume for a failure that will never succeed by
-- retrying faster.
--
-- Note this gap is specific to 'failed'. A bad email format is already
-- caught by a pre-send zod check in processing-service.ts and finalizes
-- to 'blocked_data', which claim_zvoove_invitation has never included in
-- its claimable statuses — that path was never affected.
--
-- Fix: gate the 'failed' branch behind a backoff delay, exactly
-- mirroring how the 'claimed' branch is already gated behind
-- zvoove_invitation_claim_staleness_threshold() for the stale-claim
-- reclaim case. last_attempted_at is always set (to now()) by
-- finalize_zvoove_invitation_attempt whenever it transitions a row to
-- 'failed' — the only code path that ever produces a 'failed' row — so
-- the column is never null on a 'failed' row in practice.
--
-- Threshold value: 5 minutes, matching the prior onboarding timer's own
-- cadence — this restores exactly the retry behavior a permanently
-- failing invitation already had before the fast-discovery cutover,
-- rather than picking a new number.
--
-- Deliberately NOT an attempt-count cap. Every other retryable resource
-- in this schema (zvoove_inbound_candidates, applicant_invitations
-- itself, document reminders, Zvoove export) already tracks
-- attempt_count purely for telemetry/logging and gates reclaim
-- eligibility exclusively via a claim/backoff staleness-threshold
-- function like this one — grep confirms no WHERE clause anywhere in
-- this schema compares attempt_count. A backoff alone fully closes the
-- request-volume regression this migration exists to fix; introducing a
-- novel terminal-on-attempt-count state here would be a larger,
-- unprecedented departure from that convention for no additional safety
-- this launch needs. Nothing about applicant eligibility fencing
-- (applicants.status = 'in_progress', enforced by
-- 20260929090000_zvoove_invitation_lifecycle_eligibility.sql) or
-- ownership/claim-token fencing changes here — this is additive to the
-- 'failed' branch of the claimability predicate only.
--
-- claim_zvoove_invitation keeps its existing signature/return type —
-- CREATE OR REPLACE is sufficient, identical to how the
-- invitation-lifecycle-eligibility migration itself extended this same
-- function's body in place.

-- ---------------------------------------------------------------------
-- 1) zvoove_invitation_failed_backoff_threshold
-- ---------------------------------------------------------------------
create function public.zvoove_invitation_failed_backoff_threshold()
returns interval
language sql
immutable
as $$
  select interval '5 minutes';
$$;

revoke all on function public.zvoove_invitation_failed_backoff_threshold() from public;
revoke all on function public.zvoove_invitation_failed_backoff_threshold() from anon;
revoke all on function public.zvoove_invitation_failed_backoff_threshold() from authenticated;
grant execute on function public.zvoove_invitation_failed_backoff_threshold() to service_role;

-- ---------------------------------------------------------------------
-- 2) claim_zvoove_invitation — split the 'pending'/'failed' branch so
--    'failed' additionally requires last_attempted_at to be older than
--    the backoff threshold above. 'pending' (never yet attempted) and
--    the existing stale-'claimed' reclaim branch are byte-identical to
--    before. The applicant-lifecycle-eligibility EXISTS check is
--    unchanged and continues to apply uniformly to all three branches.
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
      ai.status = 'pending'
      or (ai.status = 'failed' and ai.last_attempted_at < now() - public.zvoove_invitation_failed_backoff_threshold())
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
