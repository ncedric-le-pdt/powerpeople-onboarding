-- Moves the school/university certificate uploads from required
-- Documents-page items to optional Employment-page items (Ticket
-- 5.11.4).
--
-- Scope is deliberately narrow: only the canonical metadata for
-- school_certificate and university_enrollment_certificate changes —
-- is_required true → false. max_files stays 1 (already was). Every
-- other catalog row (identity_document, residence_permit, work_permit,
-- apprenticeship_document, infection_protection_instruction,
-- curriculum_vitae, driver_license, certificates, other_document) is
-- copied byte-for-byte from the live function
-- (20260804110000_allow_document_reseed_for_all_readable_statuses.sql)
-- with no change whatsoever — same applicability conditions, same
-- max_files, same reason text.
--
-- reason is updated for these two rows to match the new optional
-- wording shown on the Employment page (see
-- lib/onboarding/document-requirements.ts's updated `description` for
-- the same two entries) — this column exists in the row but nothing in
-- the UI currently renders it (DocumentUploadRow's supporting text
-- comes from the TypeScript catalog's `description`, not this SQL
-- `reason` value), so this is a consistency update, not a behavioral
-- one.
--
-- No signature change (still `seed_applicant_document_requirements(uuid)`),
-- so this uses `create or replace function` directly, matching the
-- precedent already established by the two most recent migrations that
-- touched this same function's body without changing its parameter
-- list. No revoke/drop/grant is needed for that reason, but the
-- existing grant is re-stated at the end anyway, matching that same
-- precedent, so the privilege set is never left implicit.
--
-- Idempotency, non-destructive behavior, applicant existence/status
-- checks, current applicability rules for every unrelated document
-- type, submitted/completed/archived read compatibility, SECURITY
-- DEFINER, search_path pinned to '', and service_role-only EXECUTE are
-- all preserved unchanged from the live function. Existing requirement
-- row ids, created_at, due_at, and satisfied_at are untouched by this
-- change for the same reason they always have been: the upsert's
-- `on conflict ... do update` only ever writes is_required, reason, and
-- max_files (see the ON CONFLICT clause below, unchanged from the live
-- function) — id, created_at, due_at, and satisfied_at are never in
-- that SET list, so re-seeding an existing row changes only those three
-- canonical fields and nothing else. No requirement or document row is
-- ever deleted by this function, before or after this change.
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
        ('identity_document', true, 2::smallint, 'Personalausweis oder Reisepass.', true),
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
