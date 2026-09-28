-- Retires identity_document (Ausweis/Pass) from the active onboarding and
-- export flow (Ticket P1). PowerPeople no longer requests, requires, or
-- exports identity documents.
--
-- "Retire" follows the Ticket 5.11.8 obsolete-document precedent
-- (20260805140000_remove_obsolete_document_requirements.sql): stop future
-- seeding, stop counting toward completion/verification, never
-- hard-delete. Every existing applicant_document_requirements row,
-- applicant_documents row, Storage object, office request, and Zvoove
-- export/audit row for identity_document is left untouched. No DELETE,
-- no UPDATE, and no Storage call appears anywhere below. Historical rows
-- keep their original is_required value; they are excluded explicitly by
-- type instead of being rewritten.
--
-- 1) is_retired_document_type (new) — the single SQL definition of the
--    retired set: the five Ticket 5.11.8 types plus identity_document.
--    Mirrored by OBSOLETE_DOCUMENT_TYPES in
--    lib/onboarding/document-requirements.ts.
-- 2) seed_applicant_document_requirements — identity_document removed
--    from the catalog, so it is never inserted or upserted again and is
--    never returned as currently applicable.
-- 3) get_document_completion — the explicit obsolete-type list is
--    replaced by is_retired_document_type; the identity_document CASE
--    branch (the last conditional one) is removed, and with it the now
--    unused profile lookup. A historical identity_document row is
--    is_required = true, so without the explicit exclusion it would
--    otherwise keep counting.
-- 4) applicant_required_documents_verified — retired types excluded. This
--    one predicate is the P0006 gate of both
--    office_transition_applicant_workflow (-> export_ready) and
--    zvoove_export_acquire_claim, so neither needs redefining.
-- 5) submit_applicant_onboarding — retired types no longer count toward
--    the document-authenticity declaration requirement.
-- 6) prepare_document_upload — rejects any upload to a retired type
--    (P0003), whatever stale requirement row or historical office
--    request still references it.
-- 7/8) office_verify_applicant_document / office_reject_applicant_document
--    — a retired type's historical document can still be opened by Office
--    but is never verified or rejected again (same P0003 as any other
--    non-reviewable state).
-- 9-11) confirm_document_upload / confirm_document_replacement /
--    supersede_document — a retired type's document can never be
--    confirmed, replaced, or withdrawn again, so neither a stale signed
--    upload URL issued before this migration nor a historical office
--    request can make it actionable.
--
-- Functions 2-11 are create-or-replace with unchanged signatures (grants
-- preserved; restated below per this project's convention). Their bodies
-- are otherwise byte-for-byte the currently deployed definitions
-- (seed/completion: 20260818090000_permit_document_redesign.sql;
-- verification: 20260927090000_zvoove_document_export.sql; submission:
-- 20260908090000_branch_standort_schema.sql; upload:
-- 20260826090000_document_reminder_workflow.sql, likewise
-- confirm/replacement/supersede; Office review:
-- 20260908091500_branch_standort_rpc_enforcement.sql).

-- ---------------------------------------------------------------------
-- 1) is_retired_document_type
-- ---------------------------------------------------------------------
create function public.is_retired_document_type(p_document_type text)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select p_document_type in (
    'apprenticeship_document', 'curriculum_vitae', 'driver_license', 'certificates', 'other_document',
    'identity_document'
  );
$$;

revoke all on function public.is_retired_document_type(text) from public;
revoke all on function public.is_retired_document_type(text) from anon;
revoke all on function public.is_retired_document_type(text) from authenticated;
grant execute on function public.is_retired_document_type(text) to service_role;

-- ---------------------------------------------------------------------
-- 2) seed_applicant_document_requirements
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

  select current_status, is_eu_citizen
  into v_current_status, v_is_eu_citizen
  from public.applicant_profiles
  where applicant_id = p_applicant_id;

  if not found then
    raise exception 'applicant profile not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  execute $seed$
    with catalog (document_type, is_required, max_files, reason, applies) as (
      values
        ('residence_permit', false, 2::smallint,
          'Sie können Ihren Aufenthaltstitel direkt hier hochladen. Sie kann auch später nachgereicht werden.',
          $2 = false),
        ('work_permit', false, 2::smallint,
          'Sie können Ihre Arbeitserlaubnis direkt hier hochladen. Sie kann auch später nachgereicht werden.',
          $2 = false),
        ('school_certificate', false, 1::smallint,
          'Sie können Ihre Schulbescheinigung direkt hier hochladen. Sie kann auch später nachgereicht werden.',
          $3 = 'school_student'),
        ('university_enrollment_certificate', false, 1::smallint,
          'Sie können Ihre Immatrikulationsbescheinigung direkt hier hochladen. Sie kann auch später nachgereicht werden.',
          $3 = 'university_student'),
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
  using p_applicant_id, v_is_eu_citizen, v_current_status;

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
-- 3) get_document_completion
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
begin
  if not exists (select 1 from public.applicants where id = p_applicant_id) then
    raise exception 'applicant not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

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
    -- Retired types are excluded explicitly, not merely relied upon to be
    -- is_required = false — historical apprenticeship_document and
    -- identity_document rows are is_required = true and are never
    -- re-seeded. See this migration's header comment.
    and not public.is_retired_document_type(r.document_type);
end;
$$;

revoke all on function public.get_document_completion(uuid) from public;
revoke all on function public.get_document_completion(uuid) from anon;
revoke all on function public.get_document_completion(uuid) from authenticated;
grant execute on function public.get_document_completion(uuid) to service_role;

-- ---------------------------------------------------------------------
-- 4) applicant_required_documents_verified
-- ---------------------------------------------------------------------
create or replace function public.applicant_required_documents_verified(p_applicant_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select not exists (
    select 1
    from public.applicant_document_requirements r
    left join public.applicant_documents d
      on d.requirement_id = r.id
      and d.status <> 'superseded'
    where r.applicant_id = p_applicant_id
      and r.is_required = true
      and not public.is_retired_document_type(r.document_type)
      and (d.id is null or d.status <> 'verified')
  );
$$;

revoke all on function public.applicant_required_documents_verified(uuid) from public;
revoke all on function public.applicant_required_documents_verified(uuid) from anon;
revoke all on function public.applicant_required_documents_verified(uuid) from authenticated;
grant execute on function public.applicant_required_documents_verified(uuid) to service_role;

-- ---------------------------------------------------------------------
-- 5) submit_applicant_onboarding
-- ---------------------------------------------------------------------
create or replace function public.submit_applicant_onboarding(
  p_applicant_id uuid,
  p_information_correct boolean,
  p_privacy_notice_acknowledged boolean,
  p_document_authenticity_confirmed boolean,
  p_privacy_notice_version text
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_status public.applicant_status_enum;
  v_first_name text;
  v_last_name text;
  v_date_of_birth date;
  v_place_of_birth text;
  v_country_of_birth text;
  v_street text;
  v_house_number text;
  v_postal_code text;
  v_city text;
  v_country text;
  v_contact_phone text;
  v_nationality text;
  v_gender text;
  v_marital_status text;
  v_branch public.branch_enum;
  v_current_status public.current_status_enum;
  v_other_current_status text;
  v_preferred_employment_type public.employment_type_enum;
  v_desired_start_date date;
  v_weekly_hours numeric;
  v_employment_priority public.employment_priority_enum;
  v_account_holder text;
  v_iban text;
  v_tax_id text;
  v_insurance_type public.insurance_type_enum;
  v_insurance_status public.insurance_status_enum;
  v_provider_name text;
  v_is_eu_citizen boolean;
  v_has_active_document boolean;
  v_trimmed_privacy_notice_version text;
begin
  -- A. Applicant existence/status. Idempotent on 'submitted': return
  -- immediately, before any further check or write. 'completed'/
  -- 'archived' are rejected — only 'in_progress' may perform a first
  -- submission.
  select status into v_status
  from public.applicants
  where id = p_applicant_id;

  if not found then
    raise exception 'applicant not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  if v_status = 'submitted' then
    return p_applicant_id;
  end if;

  if v_status <> 'in_progress' then
    raise exception 'applicant is not in progress'
      using errcode = 'P0003';
  end if;

  -- B. Applicant-profile existence, loading exactly the stored values
  -- needed for the completeness checks below. Nothing here trusts
  -- client input for what's "complete" — only the database row.
  select
    first_name, last_name, date_of_birth, place_of_birth, country_of_birth,
    street, house_number, postal_code, city, country, contact_phone,
    nationality, gender, marital_status, branch,
    current_status, other_current_status, preferred_employment_type,
    desired_start_date, weekly_hours, employment_priority,
    account_holder, iban, tax_id,
    insurance_type, insurance_status, provider_name,
    is_eu_citizen
  into
    v_first_name, v_last_name, v_date_of_birth, v_place_of_birth, v_country_of_birth,
    v_street, v_house_number, v_postal_code, v_city, v_country, v_contact_phone,
    v_nationality, v_gender, v_marital_status, v_branch,
    v_current_status, v_other_current_status, v_preferred_employment_type,
    v_desired_start_date, v_weekly_hours, v_employment_priority,
    v_account_holder, v_iban, v_tax_id,
    v_insurance_type, v_insurance_status, v_provider_name,
    v_is_eu_citizen
  from public.applicant_profiles
  where applicant_id = p_applicant_id;

  if not found then
    raise exception 'applicant profile not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  -- C. Required profile completeness. Generic P0004 for every
  -- incompleteness reason; never reveals which column.
  -- preferred_employment_type/weekly_hours/employment_priority/
  -- desired_start_date are deliberately not checked here — see this
  -- function's own prior migrations for why. place_of_birth,
  -- country_of_birth, gender, and marital_status were made required by
  -- an earlier migration (the Personal Data step's own remaining
  -- optional fields, made mandatory for the Mannheim pilot); branch is
  -- newly required here (this migration) — the branch/Standort ticket's
  -- own requirement that every applicant choose one of the 5 branches
  -- before completing onboarding.
  if v_first_name is null or v_last_name is null or v_date_of_birth is null
    or v_place_of_birth is null or v_country_of_birth is null
    or v_street is null or v_house_number is null or v_postal_code is null
    or v_city is null or v_country is null or v_contact_phone is null
    or v_nationality is null or v_gender is null or v_marital_status is null
    or v_branch is null
    or v_current_status is null
    or v_account_holder is null or v_iban is null
    or v_insurance_type is null or v_insurance_status is null or v_provider_name is null
    or v_is_eu_citizen is null
  then
    raise exception 'applicant profile is incomplete'
      using errcode = 'P0004';
  end if;

  -- Conditional: the stored is_eu_citizen must match what nationality
  -- currently derives to. A single IS DISTINCT FROM comparison catches
  -- both an unrecognized nationality (the helper returns null here,
  -- distinct from the already-confirmed non-null v_is_eu_citizen above)
  -- and any other drift between the two columns.
  if public.derive_is_eu_citizen_from_nationality(v_nationality) is distinct from v_is_eu_citizen
  then
    raise exception 'applicant profile is incomplete'
      using errcode = 'P0004';
  end if;

  -- Conditional: other_current_status only required when
  -- current_status = 'other' (mirrors employment-schema.ts's
  -- superRefine exactly).
  if v_current_status = 'other'
    and (v_other_current_status is null or btrim(v_other_current_status) = '')
  then
    raise exception 'applicant profile is incomplete'
      using errcode = 'P0004';
  end if;

  -- The former non-EU "both permit booleans required" check is gone —
  -- residence/work permit uploads (and their expiry dates) are now
  -- entirely optional, regardless of EU status.

  -- D. Declaration validation. information_correct and
  -- privacy_notice_acknowledged are always required.
  -- document_authenticity_confirmed is required only when at least one
  -- non-superseded uploaded document exists (uploaded, verified, or
  -- rejected — pending_upload and superseded never count) for an ACTIVE
  -- document type. Retired document types (public.is_retired_document_
  -- type) never count: the applicant's Review page no longer lists them,
  -- so it never asks for this confirmation because of one, and counting
  -- one here would reject that submission.
  if p_information_correct is distinct from true
    or p_privacy_notice_acknowledged is distinct from true
  then
    raise exception 'required declarations are not confirmed'
      using errcode = 'P0004';
  end if;

  select exists (
    select 1
    from public.applicant_documents
    where applicant_id = p_applicant_id
      and status in ('uploaded', 'verified', 'rejected')
      and not public.is_retired_document_type(document_type)
  ) into v_has_active_document;

  if v_has_active_document and p_document_authenticity_confirmed is distinct from true then
    raise exception 'document authenticity must be confirmed'
      using errcode = 'P0004';
  end if;

  -- E. Privacy version: caller-supplied, never hardcoded here.
  v_trimmed_privacy_notice_version := btrim(p_privacy_notice_version);
  if v_trimmed_privacy_notice_version = '' then
    raise exception 'privacy notice version is required'
      using errcode = 'P0004';
  end if;

  -- F. Atomic submission.
  update public.applicant_profiles
  set
    information_correct = true,
    privacy_notice_acknowledged = true,
    document_authenticity_confirmed = v_has_active_document,
    privacy_notice_version = v_trimmed_privacy_notice_version,
    declarations_confirmed_at = now()
  where applicant_id = p_applicant_id;

  update public.applicants
  set
    status = 'submitted',
    submitted_at = now(),
    last_activity_at = now(),
    current_step = greatest(current_step, 8)
  where id = p_applicant_id;

  -- G. Start the Office review workflow at exactly this write boundary.
  -- Ticket UX refinement, Change 5: the initial workflow state is now
  -- 'new' ("Neu"), not 'submitted'.
  insert into public.applicant_office_workflow (applicant_id, status)
  values (p_applicant_id, 'new')
  on conflict (applicant_id) do nothing;

  insert into public.applicant_workflow_events (applicant_id, from_status, to_status, changed_by, reason)
  values (p_applicant_id, null, 'new', null, null);

  return p_applicant_id;
end;
$$;

revoke all on function public.submit_applicant_onboarding(uuid, boolean, boolean, boolean, text) from public;
revoke all on function public.submit_applicant_onboarding(uuid, boolean, boolean, boolean, text) from anon;
revoke all on function public.submit_applicant_onboarding(uuid, boolean, boolean, boolean, text) from authenticated;
grant execute on function public.submit_applicant_onboarding(uuid, boolean, boolean, boolean, text) to service_role;

-- ---------------------------------------------------------------------
-- 6) prepare_document_upload
-- ---------------------------------------------------------------------
create or replace function public.prepare_document_upload(
  p_applicant_id uuid,
  p_requirement_id uuid,
  p_original_filename text,
  p_mime_type text,
  p_file_size bigint,
  p_replaced_document_id uuid default null
)
returns table (
  document_id uuid,
  storage_path text
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_applicant_status public.applicant_status_enum;
  v_document_type text;
  v_max_files smallint;
  v_active_count bigint;
  v_replaced_status public.document_status_enum;
  v_document_id uuid;
  v_extension text;
  v_storage_path text;
  v_trimmed_filename text;
begin
  select status into v_applicant_status
  from public.applicants
  where id = p_applicant_id;

  if not found then
    raise exception 'applicant not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  -- Requirement ownership is now checked here, before the status guard
  -- (moved up from its prior position immediately after it) — the
  -- guard below needs a requirement_id already confirmed to belong to
  -- this applicant before it can be trusted in
  -- applicant_has_open_document_request. Existence/ownership semantics
  -- (P0002 when not found) are otherwise unchanged.
  select document_type, max_files into v_document_type, v_max_files
  from public.applicant_document_requirements
  where id = p_requirement_id
    and applicant_id = p_applicant_id;

  if not found then
    raise exception 'requirement not found for applicant'
      using errcode = 'P0002';
  end if;

  -- A retired document type never receives a new upload, whatever
  -- requirement row, applicant status, or historical office request
  -- (applicant_has_open_document_request) still references it.
  if public.is_retired_document_type(v_document_type) then
    raise exception 'document type is retired'
      using errcode = 'P0003';
  end if;

  if v_applicant_status <> 'in_progress'
     and not (
       v_applicant_status = 'submitted'
       and public.applicant_has_open_document_request(p_applicant_id, p_requirement_id)
     )
  then
    raise exception 'applicant is not in progress'
      using errcode = 'P0003';
  end if;

  v_trimmed_filename := btrim(p_original_filename);
  if v_trimmed_filename = '' or length(v_trimmed_filename) > 255 then
    raise exception 'invalid original filename'
      using errcode = 'P0004';
  end if;

  if p_file_size <= 0 or p_file_size > 10485760 then
    raise exception 'invalid file size'
      using errcode = 'P0004';
  end if;

  if p_mime_type not in ('application/pdf', 'image/jpeg', 'image/png') then
    raise exception 'unsupported mime type'
      using errcode = 'P0004';
  end if;

  if p_replaced_document_id is not null then
    select status into v_replaced_status
    from public.applicant_documents
    where id = p_replaced_document_id
      and applicant_id = p_applicant_id
      and requirement_id = p_requirement_id;

    if not found then
      raise exception 'replacement target not found for applicant and requirement'
        using errcode = 'P0002';
    end if;

    if v_replaced_status not in ('uploaded', 'rejected') then
      raise exception 'replacement target cannot be replaced from its current status'
        using errcode = 'P0003';
    end if;
  end if;

  select count(*) into v_active_count
  from public.applicant_documents
  where requirement_id = p_requirement_id
    and status in ('pending_upload', 'uploaded', 'verified')
    and (p_replaced_document_id is null or id <> p_replaced_document_id);

  if v_active_count >= v_max_files then
    raise exception 'maximum files reached for requirement'
      using errcode = 'P0003';
  end if;

  v_document_id := gen_random_uuid();

  v_extension := case p_mime_type
    when 'application/pdf' then 'pdf'
    when 'image/jpeg' then 'jpg'
    when 'image/png' then 'png'
  end;

  v_storage_path := 'applicants/' || p_applicant_id::text || '/'
    || p_requirement_id::text || '/' || v_document_id::text || '.' || v_extension;

  insert into public.applicant_documents (
    id,
    applicant_id,
    requirement_id,
    document_type,
    storage_path,
    original_filename,
    mime_type,
    file_size,
    status
  )
  values (
    v_document_id,
    p_applicant_id,
    p_requirement_id,
    v_document_type,
    v_storage_path,
    v_trimmed_filename,
    p_mime_type,
    p_file_size,
    'pending_upload'
  );

  return query select v_document_id, v_storage_path;
end;
$$;

revoke all on function public.prepare_document_upload(uuid, uuid, text, text, bigint, uuid) from public;
revoke all on function public.prepare_document_upload(uuid, uuid, text, text, bigint, uuid) from anon;
revoke all on function public.prepare_document_upload(uuid, uuid, text, text, bigint, uuid) from authenticated;
grant execute on function public.prepare_document_upload(uuid, uuid, text, text, bigint, uuid) to service_role;

-- ---------------------------------------------------------------------
-- 7) office_verify_applicant_document
-- ---------------------------------------------------------------------
create or replace function public.office_verify_applicant_document(
  p_applicant_id uuid,
  p_document_id uuid,
  p_office_user_id uuid,
  p_office_branch public.branch_enum default null
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_status public.document_status_enum;
  v_document_type text;
begin
  if p_office_branch is null then
    raise exception 'office branch is required' using errcode = 'P0004';
  end if;

  -- Filtering by id, applicant_id, and branch in the same query means a
  -- document that exists but belongs to another applicant (or another
  -- branch) is indistinguishable from one that doesn't exist at all —
  -- same ownership-oracle avoidance already used throughout this
  -- project (see lib/applicants/document-service.ts's
  -- loadOwnedDocumentRow).
  select d.status, d.document_type into v_status, v_document_type
  from public.applicant_documents d
  join public.applicant_profiles p on p.applicant_id = d.applicant_id
  where d.id = p_document_id
    and d.applicant_id = p_applicant_id
    and p.branch = p_office_branch;

  if not found then
    raise exception 'document not found for %', p_document_id
      using errcode = 'P0002';
  end if;

  -- A retired document type (Ticket P1) is historical only: it can
  -- still be opened, but never verified or rejected again.
  if v_status <> 'uploaded' or public.is_retired_document_type(v_document_type) then
    raise exception 'document is not in a reviewable state'
      using errcode = 'P0003';
  end if;

  update public.applicant_documents
  set
    status = 'verified',
    verified_at = now(),
    reviewed_by = p_office_user_id
  where id = p_document_id;

  return p_document_id;
end;
$$;

revoke all on function public.office_verify_applicant_document(uuid, uuid, uuid, public.branch_enum) from public;
revoke all on function public.office_verify_applicant_document(uuid, uuid, uuid, public.branch_enum) from anon;
revoke all on function public.office_verify_applicant_document(uuid, uuid, uuid, public.branch_enum) from authenticated;
grant execute on function public.office_verify_applicant_document(uuid, uuid, uuid, public.branch_enum) to service_role;

-- ---------------------------------------------------------------------
-- 8) office_reject_applicant_document
-- ---------------------------------------------------------------------
create or replace function public.office_reject_applicant_document(
  p_applicant_id uuid,
  p_document_id uuid,
  p_office_user_id uuid,
  p_rejection_reason text,
  p_office_branch public.branch_enum default null
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_status public.document_status_enum;
  v_document_type text;
  v_trimmed_reason text;
begin
  if p_office_branch is null then
    raise exception 'office branch is required' using errcode = 'P0004';
  end if;

  select d.status, d.document_type into v_status, v_document_type
  from public.applicant_documents d
  join public.applicant_profiles p on p.applicant_id = d.applicant_id
  where d.id = p_document_id
    and d.applicant_id = p_applicant_id
    and p.branch = p_office_branch;

  if not found then
    raise exception 'document not found for %', p_document_id
      using errcode = 'P0002';
  end if;

  -- A retired document type (Ticket P1) is historical only: it can
  -- still be opened, but never verified or rejected again.
  if v_status <> 'uploaded' or public.is_retired_document_type(v_document_type) then
    raise exception 'document is not in a reviewable state'
      using errcode = 'P0003';
  end if;

  v_trimmed_reason := btrim(p_rejection_reason);
  if v_trimmed_reason is null or v_trimmed_reason = '' then
    raise exception 'rejection reason is required'
      using errcode = 'P0004';
  end if;

  if char_length(v_trimmed_reason) > 1000 then
    raise exception 'rejection reason is too long'
      using errcode = 'P0004';
  end if;

  update public.applicant_documents
  set
    status = 'rejected',
    rejected_at = now(),
    rejection_reason = v_trimmed_reason,
    rejected_by = p_office_user_id
  where id = p_document_id;

  return p_document_id;
end;
$$;

revoke all on function public.office_reject_applicant_document(uuid, uuid, uuid, text, public.branch_enum) from public;
revoke all on function public.office_reject_applicant_document(uuid, uuid, uuid, text, public.branch_enum) from anon;
revoke all on function public.office_reject_applicant_document(uuid, uuid, uuid, text, public.branch_enum) from authenticated;
grant execute on function public.office_reject_applicant_document(uuid, uuid, uuid, text, public.branch_enum) to service_role;

-- ---------------------------------------------------------------------
-- 9) confirm_document_upload
-- ---------------------------------------------------------------------
create or replace function public.confirm_document_upload(
  p_applicant_id uuid,
  p_document_id uuid
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_applicant_status public.applicant_status_enum;
  v_requirement_id uuid;
  v_document_type text;
begin
  select status into v_applicant_status
  from public.applicants
  where id = p_applicant_id;

  if not found then
    raise exception 'applicant not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  -- Looked up here (new) purely to feed the guard below — if this
  -- document doesn't belong to this applicant, v_requirement_id stays
  -- null, applicant_has_open_document_request trivially returns false,
  -- and the existing UPDATE ... WHERE below still correctly reports
  -- "document not found or not pending upload" exactly as before.
  select requirement_id, document_type into v_requirement_id, v_document_type
  from public.applicant_documents
  where id = p_document_id
    and applicant_id = p_applicant_id;

  -- A retired document type (Ticket P1) is never uploaded, replaced, or
  -- withdrawn again, whatever stale upload authorization, open office
  -- request, or applicant status would otherwise allow it.
  if public.is_retired_document_type(v_document_type) then
    raise exception 'document type is retired'
      using errcode = 'P0003';
  end if;

  if v_applicant_status <> 'in_progress'
     and not (
       v_applicant_status = 'submitted'
       and public.applicant_has_open_document_request(p_applicant_id, v_requirement_id)
     )
  then
    raise exception 'applicant is not in progress'
      using errcode = 'P0003';
  end if;

  update public.applicant_documents
  set
    status = 'uploaded',
    uploaded_at = now()
  where id = p_document_id
    and applicant_id = p_applicant_id
    and status = 'pending_upload';

  if not found then
    raise exception 'document not found or not pending upload'
      using errcode = 'P0002';
  end if;

  return p_document_id;
end;
$$;

revoke all on function public.confirm_document_upload(uuid, uuid) from public;
revoke all on function public.confirm_document_upload(uuid, uuid) from anon;
revoke all on function public.confirm_document_upload(uuid, uuid) from authenticated;
grant execute on function public.confirm_document_upload(uuid, uuid) to service_role;

-- ---------------------------------------------------------------------
-- 10) confirm_document_replacement
-- ---------------------------------------------------------------------
create or replace function public.confirm_document_replacement(
  p_applicant_id uuid,
  p_new_document_id uuid,
  p_replaced_document_id uuid
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_applicant_status public.applicant_status_enum;
  v_new_status public.document_status_enum;
  v_new_requirement_id uuid;
  v_document_type text;
  v_replaced_status public.document_status_enum;
  v_replaced_requirement_id uuid;
begin
  select status into v_applicant_status
  from public.applicants
  where id = p_applicant_id;

  if not found then
    raise exception 'applicant not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  -- Moved up from immediately after the status guard (unchanged
  -- otherwise) so requirement_id is available to the guard below. The
  -- replaced document's own requirement is still looked up and
  -- cross-checked afterward, unchanged.
  select status, requirement_id, document_type into v_new_status, v_new_requirement_id, v_document_type
  from public.applicant_documents
  where id = p_new_document_id
    and applicant_id = p_applicant_id;

  if not found then
    raise exception 'new document not found for applicant'
      using errcode = 'P0002';
  end if;

  -- A retired document type (Ticket P1) is never uploaded, replaced, or
  -- withdrawn again, whatever stale upload authorization, open office
  -- request, or applicant status would otherwise allow it.
  if public.is_retired_document_type(v_document_type) then
    raise exception 'document type is retired'
      using errcode = 'P0003';
  end if;

  if v_applicant_status <> 'in_progress'
     and not (
       v_applicant_status = 'submitted'
       and public.applicant_has_open_document_request(p_applicant_id, v_new_requirement_id)
     )
  then
    raise exception 'applicant is not in progress'
      using errcode = 'P0003';
  end if;

  select status, requirement_id into v_replaced_status, v_replaced_requirement_id
  from public.applicant_documents
  where id = p_replaced_document_id
    and applicant_id = p_applicant_id;

  if not found then
    raise exception 'replaced document not found for applicant'
      using errcode = 'P0002';
  end if;

  if v_new_requirement_id is distinct from v_replaced_requirement_id then
    raise exception 'documents belong to different requirements'
      using errcode = 'P0003';
  end if;

  if v_new_status <> 'pending_upload' then
    raise exception 'new document is not pending upload'
      using errcode = 'P0003';
  end if;

  if v_replaced_status not in ('uploaded', 'rejected') then
    raise exception 'replaced document cannot be replaced from its current status'
      using errcode = 'P0003';
  end if;

  update public.applicant_documents
  set status = 'uploaded', uploaded_at = now()
  where id = p_new_document_id
    and applicant_id = p_applicant_id;

  update public.applicant_documents
  set status = 'superseded'
  where id = p_replaced_document_id
    and applicant_id = p_applicant_id;

  return p_new_document_id;
end;
$$;

revoke all on function public.confirm_document_replacement(uuid, uuid, uuid) from public;
revoke all on function public.confirm_document_replacement(uuid, uuid, uuid) from anon;
revoke all on function public.confirm_document_replacement(uuid, uuid, uuid) from authenticated;
grant execute on function public.confirm_document_replacement(uuid, uuid, uuid) to service_role;

-- ---------------------------------------------------------------------
-- 11) supersede_document
-- ---------------------------------------------------------------------
create or replace function public.supersede_document(
  p_applicant_id uuid,
  p_document_id uuid
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_applicant_status public.applicant_status_enum;
  v_current_status public.document_status_enum;
  v_requirement_id uuid;
  v_document_type text;
begin
  select status into v_applicant_status
  from public.applicants
  where id = p_applicant_id;

  if not found then
    raise exception 'applicant not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  -- Moved up from immediately after the status guard (unchanged
  -- otherwise) so requirement_id is available to the guard below.
  select status, requirement_id, document_type into v_current_status, v_requirement_id, v_document_type
  from public.applicant_documents
  where id = p_document_id
    and applicant_id = p_applicant_id;

  if not found then
    raise exception 'document not found for applicant'
      using errcode = 'P0002';
  end if;

  -- A retired document type (Ticket P1) is never uploaded, replaced, or
  -- withdrawn again, whatever stale upload authorization, open office
  -- request, or applicant status would otherwise allow it.
  if public.is_retired_document_type(v_document_type) then
    raise exception 'document type is retired'
      using errcode = 'P0003';
  end if;

  if v_applicant_status <> 'in_progress'
     and not (
       v_applicant_status = 'submitted'
       and public.applicant_has_open_document_request(p_applicant_id, v_requirement_id)
     )
  then
    raise exception 'applicant is not in progress'
      using errcode = 'P0003';
  end if;

  if v_current_status not in ('pending_upload', 'uploaded', 'rejected') then
    raise exception 'document cannot be superseded from its current status'
      using errcode = 'P0003';
  end if;

  update public.applicant_documents
  set status = 'superseded'
  where id = p_document_id
    and applicant_id = p_applicant_id;

  return p_document_id;
end;
$$;

revoke all on function public.supersede_document(uuid, uuid) from public;
revoke all on function public.supersede_document(uuid, uuid) from anon;
revoke all on function public.supersede_document(uuid, uuid) from authenticated;
grant execute on function public.supersede_document(uuid, uuid) to service_role;
