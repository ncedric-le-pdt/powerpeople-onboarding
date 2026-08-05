-- Removes five obsolete document types from the active onboarding flow
-- (Ticket 5.11.8): apprenticeship_document, curriculum_vitae,
-- driver_license, certificates, other_document.
--
-- "Remove" means: stop future seeding, stop active display, exclude
-- from completion calculations. It never means hard-delete — every
-- existing applicant_document_requirements row, applicant_documents
-- row, and Storage object for these five types is left completely
-- untouched by this migration. No DELETE, no UPDATE, and no Storage
-- call appears anywhere below.
--
-- Retained types (school_certificate, university_enrollment_certificate,
-- identity_document, residence_permit, work_permit,
-- infection_protection_instruction) and their applicability rules are
-- copied byte-for-byte from the live functions
-- (20260805120000_nationality_eu_derivation.sql for seeding,
-- 20260805130000_fix_document_completion_applicability.sql for
-- completion) with only the changes described below.
--
-- ---------------------------------------------------------------------
-- 1) seed_applicant_document_requirements (create or replace — external
--    signature unchanged). The five obsolete rows are removed entirely
--    from the catalog VALUES list — not merely set to `applies = false`
--    — so future calls never insert or upsert them again. Because the
--    upsert's `applicable` CTE is still built by selecting `from catalog
--    where applies`, and the obsolete rows are no longer present in
--    `catalog` at all, an existing applicant who already has one of
--    these five requirement rows keeps that row completely as-is (same
--    id, is_required, reason, max_files, due_at, satisfied_at,
--    created_at) — the upsert simply never touches it again, exactly
--    the same "stops being touched once it's no longer in the catalog"
--    behavior every other conditional type in this catalog already
--    relies on (e.g. residence_permit for an applicant who becomes EU).
--    The final `return query ... where r.document_type = any(
--    v_applicable_types)` then naturally never returns these five types
--    either, since they can never appear in v_applicable_types again —
--    so loadApplicantDocumentsDraft's "currently applicable" set
--    (consumed by both the Documents page and Review) automatically
--    stops including them with no application-code change required.
--
-- ---------------------------------------------------------------------
-- 2) get_document_completion (create or replace — external signature
--    unchanged). Two changes, both required together:
--      a) The `apprenticeship_document` CASE branch is removed — it's
--         obsolete, so its applicability rule no longer needs
--         evaluating.
--      b) An explicit `and r.document_type not in (...)` exclusion is
--         added for all five obsolete types. This is NOT redundant with
--         (a): simply deleting the apprenticeship_document branch would
--         let any historical apprenticeship_document row with
--         is_required = true (every one seeded before this ticket has
--         exactly that) fall through to the CASE's `else true` branch
--         and incorrectly resume counting toward required_count —
--         silently re-introducing the exact overcounting defect Ticket
--         5.11.7 just fixed, this time permanently (since these rows
--         can never be re-seeded to correct their is_required value).
--         The four other obsolete types are already is_required = false
--         in every existing row, so they were never counted by the
--         pre-existing `r.is_required = true` filter regardless — the
--         explicit exclusion covers them too anyway, both as defense in
--         depth against any row whose prior metadata might not match
--         that assumption, and to make the exclusion self-documenting
--         rather than relying on an implicit invariant.
--    completed_required_count/is_complete derivation, the "uploaded"/
--    "verified" completed-status rule, the applicant-not-found P0002
--    check (and the absence of a profile-not-found check, matching this
--    function's existing behavior), SECURITY DEFINER, search_path
--    pinned to '', full schema qualification, and service_role-only
--    EXECUTE are all preserved byte-for-byte.
--
-- Both functions' signatures are unchanged (still `uuid` only), so both
-- use create-or-replace directly, matching the precedent already
-- established for this exact kind of body-only correction.

-- ---------------------------------------------------------------------
-- 1) seed_applicant_document_requirements
-- ---------------------------------------------------------------------
create or replace function public.seed_applicant_document_requirements(
  p_applicant_id uuid
)
returns table (
  requirement_id uuid,
  document_type text,
  is_required boolean,
  max_files smallint
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_applicant_status public.applicant_status_enum;
  v_current_status public.current_status_enum;
  v_is_eu_citizen boolean;
  v_has_residence_permit boolean;
  v_has_work_permit boolean;
  v_applicable_types text[];
begin
  select status into v_applicant_status
  from public.applicants
  where id = p_applicant_id;

  if not found then
    raise exception 'applicant not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  if v_applicant_status not in ('in_progress', 'submitted', 'completed', 'archived') then
    raise exception 'applicant is not in progress'
      using errcode = 'P0003';
  end if;

  select current_status, is_eu_citizen, has_residence_permit, has_work_permit
  into v_current_status, v_is_eu_citizen, v_has_residence_permit, v_has_work_permit
  from public.applicant_profiles
  where applicant_id = p_applicant_id;

  if not found then
    raise exception 'applicant profile not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  execute $seed$
    with catalog (document_type, is_required, max_files, reason, applies) as (
      values
        ('identity_document', true, 2::smallint, 'Personalausweis oder Reisepass.', $2 = true),
        ('residence_permit', true, 2::smallint, 'Vorder- und Rückseite des gültigen Aufenthaltstitels.',
          $2 = false and $3 = true),
        ('work_permit', true, 2::smallint, 'Nachweis der gültigen Arbeitserlaubnis.',
          $2 = false and $4 = true),
        ('school_certificate', false, 1::smallint,
          'Sie können Ihre Schulbescheinigung direkt hier hochladen. Der Upload ist optional und kann auch später erfolgen.',
          $5 = 'school_student'),
        ('university_enrollment_certificate', false, 1::smallint,
          'Sie können Ihre Immatrikulationsbescheinigung direkt hier hochladen. Der Upload ist optional und kann auch später erfolgen.',
          $5 = 'university_student'),
        ('infection_protection_instruction', true, 1::smallint, 'Nachweis über die Belehrung nach dem Infektionsschutzgesetz.', true)
    ),
    applicable as (
      select document_type, is_required, max_files, reason
      from catalog
      where applies
    ),
    ins as (
      insert into public.applicant_document_requirements (
        applicant_id, document_type, is_required, max_files, reason
      )
      select $1, document_type, is_required, max_files, reason
      from applicable
      on conflict (applicant_id, document_type) do update
      set
        is_required = excluded.is_required,
        reason = excluded.reason,
        max_files = excluded.max_files
      returning document_type
    )
    select array_agg(document_type) from ins
  $seed$
  into v_applicable_types
  using p_applicant_id, v_is_eu_citizen, v_has_residence_permit, v_has_work_permit, v_current_status;

  return query
  select
    r.id as requirement_id,
    r.document_type,
    r.is_required,
    r.max_files
  from public.applicant_document_requirements r
  where r.applicant_id = p_applicant_id
    and r.document_type = any(v_applicable_types);
end;
$$;

revoke all on function public.seed_applicant_document_requirements(uuid) from public;
revoke all on function public.seed_applicant_document_requirements(uuid) from anon;
revoke all on function public.seed_applicant_document_requirements(uuid) from authenticated;
grant execute on function public.seed_applicant_document_requirements(uuid) to service_role;

-- ---------------------------------------------------------------------
-- 2) get_document_completion
-- ---------------------------------------------------------------------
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
  -- comparisons correctly resolve to "not applicable" for the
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
    -- Obsolete types (Ticket 5.11.8) are explicitly excluded here,
    -- not merely relied upon to be is_required = false — a historical
    -- apprenticeship_document row is is_required = true and would
    -- otherwise incorrectly resume counting once its dedicated CASE
    -- branch is removed below. See this migration's header comment.
    and r.document_type not in (
      'apprenticeship_document', 'curriculum_vitae', 'driver_license', 'certificates', 'other_document'
    )
    and (
      case r.document_type
        when 'identity_document' then v_is_eu_citizen = true
        when 'residence_permit' then v_is_eu_citizen = false and v_has_residence_permit = true
        when 'work_permit' then v_is_eu_citizen = false and v_has_work_permit = true
        else true
      end
    );
end;
$$;

revoke all on function public.get_document_completion(uuid) from public;
revoke all on function public.get_document_completion(uuid) from anon;
revoke all on function public.get_document_completion(uuid) from authenticated;
grant execute on function public.get_document_completion(uuid) to service_role;
