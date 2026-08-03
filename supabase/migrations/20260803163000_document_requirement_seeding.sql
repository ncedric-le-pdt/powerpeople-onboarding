-- Document requirement catalog and seeding (Ticket 5.8.3).
--
-- Source-of-truth strategy: SQL and TypeScript definitions are
-- deliberately kept as two parallel, hand-synchronized copies of the
-- same small, currently-fixed 11-document catalog — see
-- lib/onboarding/document-requirements.ts for the full rationale. A
-- global office-editable catalog table was considered and rejected for
-- this ticket: the catalog is small, currently fixed, and office staff
-- are not expected to change document requirements without a code
-- deployment. This RPC is the sole place the catalog is expressed in
-- SQL; the TypeScript file is the sole place it is expressed for
-- display/testing. A PL/pgSQL function cannot import a TypeScript
-- module, so there is no shared runtime source — keep both in sync by
-- hand whenever the catalog changes.
--
-- Applicability rules (must match deriveApplicableDocumentRequirements
-- in lib/onboarding/document-requirements.ts exactly):
--   always: identity_document, infection_protection_instruction,
--     curriculum_vitae, driver_license, certificates, other_document
--   current_status = 'school_student': school_certificate
--   current_status = 'university_student': university_enrollment_certificate
--   current_status = 'apprentice': apprenticeship_document
--   is_eu_citizen = false and has_residence_permit = true: residence_permit
--   is_eu_citizen = false and has_work_permit = true: work_permit
-- Null/unanswered profile values never satisfy a conditional rule.
--
-- Idempotency and non-destructive behavior:
--   - (applicant_id, document_type) is the existing unique constraint
--     from the original schema migration; ON CONFLICT DO UPDATE relies
--     on it as the final duplicate-prevention mechanism.
--   - Only is_required, reason, and max_files are ever updated on
--     conflict — id, created_at, due_at, and satisfied_at are always
--     preserved.
--   - A requirement row is never deleted by this function, even when
--     the applicant's profile changes so that requirement is no longer
--     currently applicable. The row (and any documents already linked
--     to it) survives for audit/history; it is simply excluded from
--     this call's returned "currently applicable" result set. A future
--     service layer can report it as no longer currently applicable if
--     needed, but must not delete it or the documents attached to it.
--   - current_step and applicant status are never touched here.
--
-- infection_protection_instruction is seeded with is_required = true
-- like every other required document. Ticket 5.8.2's non-blocking
-- correction to complete_documents_step already ensures a missing
-- infection_protection_instruction (or any other missing required
-- document) never prevents Documents-step completion or navigation to
-- Review — get_document_completion still reports it as missing for
-- future reminder eligibility.

create function public.seed_applicant_document_requirements(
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

  if v_applicant_status <> 'in_progress' then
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

  -- Explicit, readable rows for the fixed catalog rather than a rules
  -- engine — each row is (document_type, is_required, max_files, reason,
  -- applies). "applies" is evaluated once per row using only the profile
  -- values loaded above; the catalog literal appears exactly once, and
  -- its result feeds both the upsert and the returned "currently
  -- applicable" set, so the applicability logic is never duplicated
  -- within this function.
  --
  -- This statement runs via EXECUTE (dynamic SQL) rather than as a
  -- plain embedded query: this function's RETURNS TABLE columns
  -- (document_type, is_required, max_files) are implicitly in scope as
  -- PL/pgSQL variables for the whole function body, and PostgreSQL's
  -- ON CONFLICT target column list must be a bare, unqualified column
  -- name — it cannot be schema/alias-qualified to disambiguate it from
  -- those variables. Dynamic SQL text is parsed independently of the
  -- enclosing function's variable namespace, so "document_type" inside
  -- it unambiguously refers to the table column. Profile values are
  -- passed in via USING (bound as $1..$5), never string-concatenated,
  -- so this remains fully parameterized.
  execute $seed$
    with catalog (document_type, is_required, max_files, reason, applies) as (
      values
        ('identity_document', true, 2::smallint, 'Personalausweis oder Reisepass.', true),
        ('residence_permit', true, 2::smallint, 'Vorder- und Rückseite des gültigen Aufenthaltstitels.',
          $2 = false and $3 = true),
        ('work_permit', true, 2::smallint, 'Nachweis der gültigen Arbeitserlaubnis.',
          $2 = false and $4 = true),
        ('school_certificate', true, 1::smallint, 'Aktuelle Schulbescheinigung.',
          $5 = 'school_student'),
        ('university_enrollment_certificate', true, 1::smallint, 'Aktuelle Immatrikulationsbescheinigung.',
          $5 = 'university_student'),
        ('apprenticeship_document', true, 1::smallint, 'Nachweis über die aktuelle Ausbildung.',
          $5 = 'apprentice'),
        ('infection_protection_instruction', true, 1::smallint, 'Nachweis über die Belehrung nach dem Infektionsschutzgesetz.', true),
        ('curriculum_vitae', false, 1::smallint, 'Aktueller Lebenslauf.', true),
        ('driver_license', false, 2::smallint, 'Vorder- und Rückseite des Führerscheins.', true),
        ('certificates', false, 10::smallint, 'Arbeits-, Schul-, Ausbildungs- oder sonstige relevante Zeugnisse.', true),
        ('other_document', false, 10::smallint, 'Weitere freiwillige Unterlagen.', true)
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
