-- Fixes the document-completion aggregate count so it only counts
-- currently-applicable required document requirements (Ticket 5.11.7).
--
-- Root cause (confirmed live before writing this migration): the live
-- get_document_completion counts every applicant_document_requirements
-- row where is_required = true, with no applicability filter at all —
-- it doesn't even read applicant_profiles. seed_applicant_document_
-- requirements's upsert only ever writes rows that are in its own
-- "applicable" CTE (`where applies`); a row that stops being applicable
-- (e.g. residence_permit after an applicant becomes EU) is simply never
-- touched again, so its is_required value stays stuck at whatever it
-- was the last time it *was* applicable. The visible requirement list
-- (loadApplicantDocumentsDraft, via seed_applicant_document_
-- requirements's returned "currently applicable" set) was never
-- affected by this — only this aggregate count was.
--
-- Fix scope: get_document_completion only. Nothing else changes —
-- seed_applicant_document_requirements, applicant_document_requirements,
-- applicant_documents, Storage, upload RPCs, and every application file
-- (document-service.ts, documents-form.tsx, documents/page.tsx,
-- review-service.ts, review-form.tsx) already consume this function's
-- three result columns generically and need no change once the RPC
-- itself returns the correct numbers.
--
-- Architecture (see the ticket's own section 6 for the option
-- analysis): the smallest safe fix is to read the applicant's current
-- profile fields (current_status, is_eu_citizen, has_residence_permit,
-- has_work_permit — the exact same four fields
-- seed_applicant_document_requirements already reads) and add a CASE
-- filter covering only the document types whose applicability is
-- conditional AND whose catalog entry is_required = true:
--   identity_document        -> is_eu_citizen = true
--   residence_permit         -> is_eu_citizen = false and has_residence_permit = true
--   work_permit              -> is_eu_citizen = false and has_work_permit = true
--   apprenticeship_document  -> current_status = 'apprentice'
-- Every other document_type falls through to `else true` — this is
-- correct today because the only other is_required = true catalog
-- entry (infection_protection_instruction) is unconditionally
-- applicable ('always' in both the SQL catalog and its TypeScript
-- mirror), and every conditional catalog entry other than the four
-- above (school_certificate, university_enrollment_certificate) is
-- is_required = false and therefore already excluded by the existing
-- `r.is_required = true` filter regardless of this CASE. This
-- necessarily duplicates a small slice of seed_applicant_document_
-- requirements's catalog by hand — the same "kept in sync by hand"
-- tradeoff already accepted and documented for
-- lib/onboarding/document-requirements.ts's relationship to that same
-- catalog. If the catalog's applicability rules for these four types
-- (or which types are required) ever change, this CASE must be updated
-- to match.
--
-- Completion semantics are otherwise byte-for-byte unchanged: the same
-- three result columns in the same order (required_count,
-- completed_required_count, is_complete), the same "uploaded" or
-- "verified" status definition of "completed" (pending_upload,
-- rejected, and superseded still never count as completed — untouched),
-- and the same is_complete derivation (count(*) = count(*) filter
-- (...)), which is still vacuously true when required_count = 0,
-- exactly as before. No row is inserted, updated, or deleted — this
-- function performs only SELECTs. SECURITY DEFINER, search_path pinned
-- to '', full schema qualification, the existing applicant-existence
-- check and its exact P0002 error, and service_role-only EXECUTE are
-- all preserved. Signature is unchanged (still `uuid`), so this uses
-- create-or-replace directly, matching the precedent already
-- established for this exact kind of body-only correction.
create or replace function public.get_document_completion(p_applicant_id uuid)
returns table (
  required_count bigint,
  completed_required_count bigint,
  is_complete boolean
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_current_status public.current_status_enum;
  v_is_eu_citizen boolean;
  v_has_residence_permit boolean;
  v_has_work_permit boolean;
begin
  if not exists (select 1 from public.applicants where id = p_applicant_id) then
    raise exception 'applicant not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  -- No "profile not found" check here, matching this function's
  -- existing behavior (it never had one) — if no profile row exists,
  -- every variable below stays null, and the CASE below's null
  -- comparisons correctly resolve to "not applicable" for all four
  -- conditional types rather than raising, so this function degrades
  -- gracefully to counting only unconditionally-applicable required
  -- types instead of erroring.
  select current_status, is_eu_citizen, has_residence_permit, has_work_permit
  into v_current_status, v_is_eu_citizen, v_has_residence_permit, v_has_work_permit
  from public.applicant_profiles
  where applicant_id = p_applicant_id;

  return query
  select
    count(*) as required_count,
    count(*) filter (
      where exists (
        select 1
        from public.applicant_documents ad
        where ad.requirement_id = r.id
          and ad.status in ('uploaded', 'verified')
      )
    ) as completed_required_count,
    count(*) = count(*) filter (
      where exists (
        select 1
        from public.applicant_documents ad
        where ad.requirement_id = r.id
          and ad.status in ('uploaded', 'verified')
      )
    ) as is_complete
  from public.applicant_document_requirements r
  where r.applicant_id = p_applicant_id
    and r.is_required = true
    and (
      case r.document_type
        when 'identity_document' then v_is_eu_citizen = true
        when 'residence_permit' then v_is_eu_citizen = false and v_has_residence_permit = true
        when 'work_permit' then v_is_eu_citizen = false and v_has_work_permit = true
        when 'apprenticeship_document' then v_current_status = 'apprentice'
        else true
      end
    );
end;
$$;

revoke all on function public.get_document_completion(uuid) from public;
revoke all on function public.get_document_completion(uuid) from anon;
revoke all on function public.get_document_completion(uuid) from authenticated;
grant execute on function public.get_document_completion(uuid) to service_role;
