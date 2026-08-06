-- Correct student-certificate classification (Ticket 5.13.1).
--
-- Section 1 of the ticket requires the Schulbescheinigung/
-- Immatrikulationsbescheinigung upload card to appear immediately after
-- Aktueller Status is set to school_student/university_student, without
-- waiting for the applicant to click "Speichern und weiter". The
-- upload card can only be functional once a real
-- applicant_document_requirements row exists, and
-- seed_applicant_document_requirements only ever derives that row from
-- applicant_profiles.current_status as already *persisted* in the
-- database — there is no client-only way to make the upload work
-- before that.
--
-- This migration adds one new, narrow RPC,
-- update_employment_current_status, whose only job is to persist
-- current_status alone, immediately, the moment the Select changes
-- client-side — deliberately separate from update_employment, which
-- validates and saves the *entire* employment profile at once and
-- would reject an early call with P0004 (has_secondary_employment is
-- still unanswered at that point). No other column, and neither
-- applicants.current_step nor last_activity_at, is touched here: this
-- is a background pre-save purely to unlock the certificate-requirement
-- seed, not a partial "step complete" signal, and it must not affect
-- furthestReachedStepNumber, employment step completeness, or
-- submit_applicant_onboarding's own independent completeness checks
-- (which already require desired_start_date, left untouched by this
-- RPC, so a submission still cannot succeed on an early-persisted
-- current_status alone).
--
-- Nothing about is_required, seed_applicant_document_requirements'
-- applicability rules, or get_document_completion's counting changes
-- here — the certificate stays functionally optional/non-blocking.
--
-- Separately, this migration also updates the `reason` text for both
-- certificate catalog rows in seed_applicant_document_requirements, to
-- stop contradicting the badge this ticket also changes to
-- "Erforderlich" in the application layer: the wording no longer claims
-- the upload is "optional", while still telling the applicant it can be
-- supplied later. The on-conflict upsert already refreshes `reason` on
-- every call, so every existing seeded row picks up the new text on its
-- next reseed (next page load) with no backfill needed.

-- ---------------------------------------------------------------------
-- 1) update_employment_current_status (new function)
-- ---------------------------------------------------------------------
create function public.update_employment_current_status(
  p_applicant_id uuid,
  p_current_status text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform public.assert_applicant_in_progress(p_applicant_id);

  update public.applicant_profiles
  set current_status = p_current_status::public.current_status_enum
  where public.applicant_profiles.applicant_id = p_applicant_id;

  if not found then
    raise exception 'applicant profile not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;
end;
$$;

revoke all on function public.update_employment_current_status(uuid, text) from public;
revoke all on function public.update_employment_current_status(uuid, text) from anon;
revoke all on function public.update_employment_current_status(uuid, text) from authenticated;
grant execute on function public.update_employment_current_status(uuid, text) to service_role;

-- ---------------------------------------------------------------------
-- 2) seed_applicant_document_requirements — reason text only
--    (create or replace — signature unchanged, copied byte-for-byte
--    from 20260805140000_remove_obsolete_document_requirements.sql
--    otherwise).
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
          'Sie können Ihre Schulbescheinigung direkt hier hochladen. Sie kann auch später nachgereicht werden.',
          $5 = 'school_student'),
        ('university_enrollment_certificate', false, 1::smallint,
          'Sie können Ihre Immatrikulationsbescheinigung direkt hier hochladen. Sie kann auch später nachgereicht werden.',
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
