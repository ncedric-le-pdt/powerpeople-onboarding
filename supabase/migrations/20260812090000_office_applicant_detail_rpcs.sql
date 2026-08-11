-- Office applicant detail — read-only RPCs (Ticket 5.13.2C).
--
-- Two RPCs, same posture as office_list_applicants (Ticket 5.13.2A):
-- SECURITY DEFINER, search_path pinned to '', schema-qualified, callable
-- only by service_role. The Office session/authorization gate
-- (lib/office/session.ts's verifyOfficeSession(), enforced in
-- app/office/(dashboard)/layout.tsx) is what decides whether a request
-- reaches either RPC at all — neither function re-checks office_users
-- membership itself, exactly mirroring office_list_applicants and every
-- applicant-facing RPC's trust boundary.
--
-- Both are pure reads: no write, no seed/reseed call, no side effect of
-- any kind. office_get_applicant_documents deliberately does NOT call
-- seed_applicant_document_requirements — it reads whatever requirement
-- rows currently exist, which may lag the applicant's latest profile
-- state if they edited something since the requirements were last
-- seeded by their own onboarding flow. That's an accepted tradeoff
-- (Ticket 5.13.2A's corrections report): Office views must stay
-- read-only with zero write side effects, even an idempotent one,
-- purely from being viewed.
--
-- Neither RPC returns iban/tax_id/resume_token_hash/resume_token_id/
-- storage_path — office_get_applicant_detail returns the raw iban/
-- tax_id values (this RPC is service_role-only, backend-to-backend;
-- masking happens in lib/office/applicant-detail-service.ts via the
-- existing lib/utils/masking.ts helper before any browser-facing DTO is
-- built, exactly mirroring how lib/applicants/review-service.ts already
-- masks the same two fields at display-construction time, not at the
-- data-loading layer). office_get_applicant_documents never selects
-- storage_path at all.

-- ---------------------------------------------------------------------
-- 1) office_get_applicant_detail
-- ---------------------------------------------------------------------
-- applicant_profiles is guaranteed to exist for every applicants row
-- (create_applicant_session INSERTs both in the same transaction — see
-- 20260728130100_create_applicant_session_function.sql) — a plain JOIN
-- is therefore correct, not a LEFT JOIN; if the join produces no row,
-- the applicant genuinely doesn't exist.
--
-- Field grouping mirrors lib/applicants/profile-service.ts's own
-- section split (Personal Data / Address / Employment / Bank details /
-- Additional Info) with one deliberate difference: email and
-- contact_phone are grouped here under Address, not Personal Data,
-- matching lib/applicants/review-service.ts's buildAddressSection
-- exactly (the applicant's own Review page already treats them as
-- Address fields) — Ticket 5.13.2C's own "expected groups" list was
-- explicitly marked as a starting point pending schema inspection, and
-- this is the schema-accurate grouping.
--
-- preferred_employment_type/weekly_hours/employment_priority are
-- included even though update_employment stopped accepting them as of
-- Ticket 5.11.3 — they're legacy-frozen, not obsolete: any previously
-- saved value survives and is still shown to the applicant on their own
-- Review page (review-service.ts's buildEmploymentSection reads all
-- three), so Office sees the same data the applicant themselves does.
create or replace function public.office_get_applicant_detail(
  p_applicant_id uuid
)
returns table (
  applicant_id uuid,
  status public.applicant_status_enum,
  current_step integer,
  progress_percentage smallint,
  last_activity_at timestamptz,
  created_at timestamptz,
  submitted_at timestamptz,
  completed_at timestamptz,

  first_name text,
  last_name text,
  date_of_birth date,
  place_of_birth text,
  country_of_birth text,
  nationality text,
  gender text,
  marital_status text,

  email text,
  contact_phone text,
  street text,
  house_number text,
  address_addition text,
  postal_code text,
  city text,
  country text,

  current_status public.current_status_enum,
  other_current_status text,
  preferred_employment_type public.employment_type_enum,
  desired_start_date date,
  weekly_hours numeric,
  employment_priority public.employment_priority_enum,
  has_secondary_employment boolean,
  secondary_employment_type public.secondary_employment_type_enum,
  secondary_employment_other text,
  apprenticeship_company_name text,

  account_holder text,
  iban text,
  tax_id text,

  insurance_type public.insurance_type_enum,
  insurance_status public.insurance_status_enum,
  provider_name text,
  is_eu_citizen boolean,
  has_residence_permit boolean,
  has_work_permit boolean,
  permit_valid_until date,

  information_correct boolean,
  privacy_notice_acknowledged boolean,
  document_authenticity_confirmed boolean,
  privacy_notice_version text,
  declarations_confirmed_at timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not exists (
    select 1
    from public.applicants a
    join public.applicant_profiles p on p.applicant_id = a.id
    where a.id = p_applicant_id
  ) then
    raise exception 'applicant not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  return query
  select
    a.id as applicant_id,
    a.status,
    a.current_step,
    a.progress_percentage,
    a.last_activity_at,
    a.created_at,
    a.submitted_at,
    a.completed_at,

    p.first_name,
    p.last_name,
    p.date_of_birth,
    p.place_of_birth,
    p.country_of_birth,
    p.nationality,
    p.gender,
    p.marital_status,

    a.email,
    p.contact_phone,
    p.street,
    p.house_number,
    p.address_addition,
    p.postal_code,
    p.city,
    p.country,

    p.current_status,
    p.other_current_status,
    p.preferred_employment_type,
    p.desired_start_date,
    p.weekly_hours,
    p.employment_priority,
    p.has_secondary_employment,
    p.secondary_employment_type,
    p.secondary_employment_other,
    p.apprenticeship_company_name,

    p.account_holder,
    p.iban,
    p.tax_id,

    p.insurance_type,
    p.insurance_status,
    p.provider_name,
    p.is_eu_citizen,
    p.has_residence_permit,
    p.has_work_permit,
    p.permit_valid_until,

    p.information_correct,
    p.privacy_notice_acknowledged,
    p.document_authenticity_confirmed,
    p.privacy_notice_version,
    p.declarations_confirmed_at
  from public.applicants a
  join public.applicant_profiles p on p.applicant_id = a.id
  where a.id = p_applicant_id;
end;
$$;

revoke all on function public.office_get_applicant_detail(uuid) from public;
revoke all on function public.office_get_applicant_detail(uuid) from anon;
revoke all on function public.office_get_applicant_detail(uuid) from authenticated;
grant execute on function public.office_get_applicant_detail(uuid) to service_role;

-- ---------------------------------------------------------------------
-- 2) office_get_applicant_documents
-- ---------------------------------------------------------------------
-- One row per (requirement, active document) pair, via a LEFT JOIN on
-- requirement_id excluding 'superseded' — a requirement with no active
-- document still produces exactly one row (every document_* column
-- null, meaning "not yet uploaded"); a requirement with an active
-- document (including the pending_upload/not-yet-confirmed case, same
-- "active" definition components/onboarding/documents-form.tsx's own
-- ACTIVE_STATUSES already uses) produces one row per active document,
-- which also naturally handles max_files > 1 (e.g. multiple payslips)
-- without dropping any of them. 'superseded' documents are historical
-- and excluded, matching every other "current state" view in this
-- project.
--
-- Does not call seed_applicant_document_requirements — see this
-- migration's header comment. Never selects storage_path.
create or replace function public.office_get_applicant_documents(
  p_applicant_id uuid
)
returns table (
  requirement_id uuid,
  document_type text,
  is_required boolean,
  document_id uuid,
  status public.document_status_enum,
  original_filename text,
  uploaded_at timestamptz,
  rejection_reason text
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
    r.id as requirement_id,
    r.document_type,
    r.is_required,
    d.id as document_id,
    d.status,
    d.original_filename,
    d.uploaded_at,
    d.rejection_reason
  from public.applicant_document_requirements r
  left join public.applicant_documents d
    on d.requirement_id = r.id
    and d.status <> 'superseded'
  where r.applicant_id = p_applicant_id
  order by r.document_type, d.uploaded_at;
end;
$$;

revoke all on function public.office_get_applicant_documents(uuid) from public;
revoke all on function public.office_get_applicant_documents(uuid) from anon;
revoke all on function public.office_get_applicant_documents(uuid) from authenticated;
grant execute on function public.office_get_applicant_documents(uuid) to service_role;
