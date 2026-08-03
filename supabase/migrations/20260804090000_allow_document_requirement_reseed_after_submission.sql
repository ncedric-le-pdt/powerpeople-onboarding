-- Fixes a verified incompatibility discovered while building the Review
-- page (Ticket 5.9.4): loadReviewDraft (lib/applicants/review-service.ts)
-- calls loadApplicantDocumentsDraft (lib/applicants/document-service.ts),
-- which always calls seed_applicant_document_requirements on every read
-- — including every Review page load. That function (Ticket 5.8.3)
-- rejects any applicant whose status isn't 'in_progress' with P0003.
-- Once submit_applicant_onboarding (20260803173000) moves an applicant
-- to 'submitted', every subsequent Review page load (including the
-- very refresh right after a successful submission) fails outright,
-- making it impossible to ever show the confirmation state this
-- ticket requires, or to reload Review afterward at all.
--
-- Fix: also allow 'submitted' applicants through this check. This is
-- safe because seed_applicant_document_requirements only re-derives
-- requirement rows from current_status/is_eu_citizen/
-- has_residence_permit/has_work_permit — and by the time an applicant
-- is 'submitted', those columns are permanently frozen by
-- assert_applicant_in_progress (20260803170000), which every
-- profile-mutation RPC now calls first. Re-running the same upsert
-- with the same frozen inputs is idempotent and writes back the exact
-- same values; it does not reopen editing or change any applicant-
-- facing data. 'completed' and 'archived' remain rejected — neither is
-- reachable yet (no RPC sets them), and there's no verified need to
-- widen the check further than what this ticket actually requires.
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

  if v_applicant_status not in ('in_progress', 'submitted') then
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
