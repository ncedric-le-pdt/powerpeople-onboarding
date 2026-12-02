-- Defence in depth for the privileged snapshot reader (Einreichungsnachweis).
--
-- get_applicant_submission_for_receipt(uuid) is SECURITY DEFINER, owned by postgres, and returns the
-- complete snapshot (full IBAN, tax id, social-insurance number, birth data) for ANY applicant uuid
-- it is given. It performs no authorization of its own: its safety rests on every caller passing the
-- right id and on the service-role key staying secret. A wrong id from a code defect, or a leaked
-- service-role key, would expose any applicant's snapshot, finalized or not.
--
-- This migration adds a reader that can only be called with a LIVE generation claim:
--
--   get_submission_evidence_for_claim(p_receipt_id, p_claim_token)
--
-- It returns the snapshot of the submission the receipt belongs to only while that receipt is in
-- status 'generating', p_claim_token is its current claim token, and the lease has not expired. The
-- token is minted by claim_submission_receipt_generation, which already enforces rollout boundary,
-- historical authorization, attempt bound/backoff and the single-writer lease, and which never
-- issues a token for a finalized receipt. A caller therefore cannot read the snapshot of an
-- arbitrary applicant, nor of an applicant whose receipt is finalized, nor with a stale token.
--
-- ROLLOUT (migrate first, then deploy the application): the previous application build still calls
-- get_applicant_submission_for_receipt, so that function and its grant are deliberately left in
-- place here. Once the new build is deployed and verified, a separate follow-up migration revokes
-- service_role's EXECUTE on the old reader (never in the same migration as this one).
--
-- Additive; no table, row or existing function changes.

create function public.get_submission_evidence_for_claim(
  p_receipt_id uuid,
  p_claim_token uuid
)
returns table (
  submission_id uuid,
  submitted_at timestamptz,
  form_version text,
  evidence_level text,
  snapshot_canonical text,
  snapshot_sha256 text
)
language sql
stable
security definer
set search_path = ''
as $$
  select s.id, s.submitted_at, s.form_version, s.evidence_level, s.snapshot_canonical, s.snapshot_sha256
  from public.submission_receipts r
  join public.applicant_submissions s on s.id = r.submission_id
  where r.id = p_receipt_id
    and p_claim_token is not null
    and r.status = 'generating'
    and r.claim_token = p_claim_token
    and r.lease_expires_at > pg_catalog.now()
$$;

revoke all on function public.get_submission_evidence_for_claim(uuid, uuid) from public, anon, authenticated;
grant execute on function public.get_submission_evidence_for_claim(uuid, uuid) to service_role;
