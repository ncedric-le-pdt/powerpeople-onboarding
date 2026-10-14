-- EIN-01C / M4: the strict submit refuses to record bank information that changed after the
-- applicant's Review page was rendered.
--
-- The problem. The Review page shows the account holder, the masked IBAN and the bank facts
-- (name, BIC). Between rendering that page and "Absenden" any of it can change: the applicant
-- corrects the IBAN in a second tab, or - for a draft saved before BANK-02 - the bank shown was
-- derived from an older directory edition than the one the submission derives. The submission
-- snapshot always records the CURRENT, consistent database state, so without a guard the new
-- information would silently stand next to a confirmation the applicant gave for different
-- information.
--
-- The guard. submit_applicant_onboarding_v2 gains two OPTIONAL parameters: SHA-256 fingerprints
-- of what the Review page showed (computed by the server when it rendered the page):
--   p_reviewed_account_sha256   holder + IBAN as stored
--   p_reviewed_bank_sha256      bank lookup status + bank name + BIC as shown
-- Inside the submit transaction, BEFORE the snapshot is built, the function takes the profile row
-- lock (the lock every writer and the submit core take first; held until commit, so nothing can
-- change in between), recomputes both fingerprints from the stored row and refuses
-- (P0003, hint review_outdated) when they differ. Nothing is written in that case.
--
--   * Only an applicant who is still in progress is checked: a replay for an already submitted
--     applicant returns idempotently, exactly as before.
--   * The bank fingerprint is compared only when an identification is STORED. If none is stored
--     (it could not be derived) the snapshot records "not recorded", claims nothing about the
--     bank, and the submission is not refused: an unavailable bank identification never blocks a
--     valid submission.
--   * Equality is exact, on the stored text (no normalisation), so there is no locale-dependent
--     false refusal. The fingerprint input is "<octet length>:<value>" per value, '~' for NULL,
--     joined by '|' (internal_review_fingerprint); the application computes the same string.
--   * Nothing is added to the snapshot: the fingerprints are a guard against stale pages, not
--     evidence, and they are not stored.
--   * Both parameters default to NULL (no guard): direct callers and tests keep working. The
--     application always passes them. The browser only echoes them; a forged or missing value can
--     at most make the submission fail or skip a guard that protects the applicant, never grant
--     anything.
--
-- Forward-only. submit_applicant_onboarding_v2 (EIN-01B, 20261026100000) has no caller other than
-- the EIN-01C application, so its 8-argument signature is replaced by the 10-argument one. The core
-- (internal_submit_applicant_onboarding) and the five-argument entry point are untouched.

set local lock_timeout = '5s';

-- ---------------------------------------------------------------------
-- 1) Fingerprint helper (internal)
-- ---------------------------------------------------------------------
create function public.internal_review_fingerprint(p_values text[])
returns text
language sql
immutable
set search_path = ''
as $$
  select encode(
    sha256(convert_to(
      coalesce(string_agg(coalesce(octet_length(t.v)::text || ':' || t.v, '~'), '|' order by t.ord), ''),
      'UTF8')),
    'hex')
  from unnest(p_values) with ordinality as t(v, ord)
$$;

revoke all on function public.internal_review_fingerprint(text[]) from public, anon, authenticated, service_role;

-- ---------------------------------------------------------------------
-- 2) submit_applicant_onboarding_v2 - + reviewed-bank guard
-- ---------------------------------------------------------------------
drop function public.submit_applicant_onboarding_v2(
  uuid, boolean, boolean, boolean, text, text, text, uuid);

create function public.submit_applicant_onboarding_v2(
  p_applicant_id uuid,
  p_information_correct boolean,
  p_privacy_notice_acknowledged boolean,
  p_document_authenticity_confirmed boolean,
  p_privacy_notice_version text,
  p_form_version text,
  p_catalog_sha256 text,
  p_session_resume_token_id uuid,
  p_reviewed_account_sha256 text default null,
  p_reviewed_bank_sha256 text default null
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_holder text;
  v_iban text;
  v_bank_status text;
  v_bank_name text;
  v_bic text;
  v_applicant_status public.applicant_status_enum;
begin
  if p_form_version is null or p_catalog_sha256 is null or p_session_resume_token_id is null then
    raise exception 'evidence is required' using errcode = 'P0004', hint = 'evidence_required';
  end if;

  if (p_reviewed_account_sha256 is null) is distinct from (p_reviewed_bank_sha256 is null) then
    raise exception 'review evidence is incomplete' using errcode = 'P0004', hint = 'review_evidence_incomplete';
  end if;

  if p_reviewed_account_sha256 is not null then
    -- Same first lock as the submit core and every profile writer; held until commit, so the
    -- state compared here is exactly the state the snapshot is built from.
    select p.account_holder, p.iban, p.bank_lookup_status, p.bank_name, p.bic
      into v_holder, v_iban, v_bank_status, v_bank_name, v_bic
    from public.applicant_profiles p
    where p.applicant_id = p_applicant_id
    for update;

    if found then
      select a.status into v_applicant_status from public.applicants a where a.id = p_applicant_id;

      -- A replay for an applicant who already submitted is idempotent and checked by nobody.
      if v_applicant_status = 'in_progress' then
        if p_reviewed_account_sha256 is distinct from public.internal_review_fingerprint(array[v_holder, v_iban]) then
          raise exception 'reviewed bank details changed' using errcode = 'P0003', hint = 'review_outdated';
        end if;

        -- Only a STORED identification can be recorded; with none, the snapshot says "not recorded".
        if v_bank_status is not null
           and p_reviewed_bank_sha256 is distinct from
               public.internal_review_fingerprint(array[v_bank_status, v_bank_name, v_bic]) then
          raise exception 'reviewed bank facts changed' using errcode = 'P0003', hint = 'review_outdated';
        end if;
      end if;
    end if;
  end if;

  return public.internal_submit_applicant_onboarding(
    p_applicant_id, p_information_correct, p_privacy_notice_acknowledged,
    p_document_authenticity_confirmed, p_privacy_notice_version,
    p_form_version, p_catalog_sha256, p_session_resume_token_id, 'confirmed');
end;
$$;

revoke all on function public.submit_applicant_onboarding_v2(
  uuid, boolean, boolean, boolean, text, text, text, uuid, text, text) from public;
revoke all on function public.submit_applicant_onboarding_v2(
  uuid, boolean, boolean, boolean, text, text, text, uuid, text, text) from anon;
revoke all on function public.submit_applicant_onboarding_v2(
  uuid, boolean, boolean, boolean, text, text, text, uuid, text, text) from authenticated;
grant execute on function public.submit_applicant_onboarding_v2(
  uuid, boolean, boolean, boolean, text, text, text, uuid, text, text) to service_role;
