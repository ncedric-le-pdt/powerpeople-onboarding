-- Employment database foundation for the upcoming secondary-employment
-- and apprenticeship-company questions (Ticket 5.11.2).
--
-- Scope is deliberately foundation-only: new enum, new nullable columns,
-- a matching grant, and an update_employment RPC that also accepts and
-- stores the four new fields. No column is dropped, no existing
-- parameter is removed, no validation or conditional-requirement logic
-- is added — preferredEmploymentType/weeklyHours/employmentPriority
-- stay exactly as required today; only a later ticket relaxes them at
-- the application layer. desired_start_date is untouched (no column
-- change; it becomes optional in a later ticket, application-side
-- only).
--
-- 1) secondary_employment_type_enum — new enum type, following the
--    exact convention already established by every other fixed-
--    vocabulary column in this project (native Postgres ENUM, not
--    TEXT + CHECK). Unlike ALTER TYPE ... ADD VALUE (which cannot be
--    referenced in the same transaction it runs in — see
--    20260803131104_document_status_pending_upload.sql's header
--    comment), a brand-new CREATE TYPE has no such restriction and can
--    be referenced by the same migration's later statements.
--
-- 2) Four new nullable columns on applicant_profiles:
--    has_secondary_employment boolean, secondary_employment_type
--    secondary_employment_type_enum, secondary_employment_other text,
--    apprenticeship_company_name text. All nullable, matching every
--    other progressively-filled applicant_profiles column — this
--    migration stores values only, and enforces no requiredness or
--    cross-field conditional rule (has_secondary_employment required,
--    secondary_employment_other required only when
--    secondary_employment_type = 'other', apprenticeship_company_name
--    required only when current_status = 'apprentice') — those belong
--    to a future Zod schema and/or submission-completeness ticket.
--
-- 3) Column-level SELECT grant on public.applicant_profiles, mirroring
--    20260801110814_employment_access.sql: enabling RLS does not
--    itself grant anything, so service_role needs an explicit grant to
--    read these four columns via the profile loader. Nothing else is
--    granted or altered.
--
-- 4) update_employment is dropped and recreated (its live signature is
--    the seven-parameter one from
--    20260803170000_lock_profile_updates_after_submission.sql, which
--    added the assert_applicant_in_progress guard — that guard, the
--    two not-found checks, the current_step advancement to
--    greatest(current_step, 4), and last_activity_at are all preserved
--    byte-for-byte). Four parameters are added:
--    p_has_secondary_employment boolean,
--    p_secondary_employment_type secondary_employment_type_enum,
--    p_secondary_employment_other text,
--    p_apprenticeship_company_name text.
--
--    p_secondary_employment_type is declared with the enum type
--    directly, per this ticket's explicit specification — a deliberate
--    deviation from this project's established pattern for the other
--    three enum-backed parameters on this same function
--    (current_status, preferred_employment_type, employment_priority),
--    which are accepted as plain text and cast explicitly inside the
--    body specifically so an invalid value raises a clear casting
--    error rather than relying on the caller boundary's implicit
--    coercion. Both approaches reject an invalid value with a Postgres
--    error; only the point at which the error is raised differs
--    (parameter binding here, vs. the explicit `::` cast for the other
--    three). Flagged in the ticket report as a known inconsistency,
--    not silently "fixed" to match the older pattern.
--
--    No validation or conditional-requirement logic is added: NULL is
--    accepted for every new parameter, and the four new columns are
--    simply stored exactly as given, mirroring how every other
--    optional column on this function already behaves.

create type public.secondary_employment_type_enum as enum (
  'mini_job', 'short_term', 'part_time', 'full_time', 'other'
);

alter table public.applicant_profiles
  add column has_secondary_employment boolean,
  add column secondary_employment_type public.secondary_employment_type_enum,
  add column secondary_employment_other text,
  add column apprenticeship_company_name text;

grant select (
  has_secondary_employment,
  secondary_employment_type,
  secondary_employment_other,
  apprenticeship_company_name
)
on public.applicant_profiles
to service_role;

revoke all on function public.update_employment(
  uuid, text, text, text, date, numeric, text
) from public;
revoke all on function public.update_employment(
  uuid, text, text, text, date, numeric, text
) from anon;
revoke all on function public.update_employment(
  uuid, text, text, text, date, numeric, text
) from authenticated;
revoke all on function public.update_employment(
  uuid, text, text, text, date, numeric, text
) from service_role;

drop function public.update_employment(
  uuid, text, text, text, date, numeric, text
);

create function public.update_employment(
  p_applicant_id uuid,
  p_current_status text,
  p_other_current_status text,
  p_preferred_employment_type text,
  p_desired_start_date date,
  p_weekly_hours numeric,
  p_employment_priority text,
  p_has_secondary_employment boolean,
  p_secondary_employment_type public.secondary_employment_type_enum,
  p_secondary_employment_other text,
  p_apprenticeship_company_name text
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform public.assert_applicant_in_progress(p_applicant_id);

  update public.applicant_profiles
  set
    current_status = p_current_status::public.current_status_enum,
    other_current_status = p_other_current_status,
    preferred_employment_type = p_preferred_employment_type::public.employment_type_enum,
    desired_start_date = p_desired_start_date,
    weekly_hours = p_weekly_hours,
    employment_priority = p_employment_priority::public.employment_priority_enum,
    has_secondary_employment = p_has_secondary_employment,
    secondary_employment_type = p_secondary_employment_type,
    secondary_employment_other = p_secondary_employment_other,
    apprenticeship_company_name = p_apprenticeship_company_name
  where public.applicant_profiles.applicant_id = p_applicant_id;

  if not found then
    raise exception 'applicant profile not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  update public.applicants
  set
    current_step = greatest(public.applicants.current_step, 4),
    last_activity_at = now()
  where public.applicants.id = p_applicant_id;

  if not found then
    raise exception 'applicant not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  return p_applicant_id;
end;
$$;

revoke all on function public.update_employment(
  uuid, text, text, text, date, numeric, text, boolean,
  public.secondary_employment_type_enum, text, text
) from public;
revoke all on function public.update_employment(
  uuid, text, text, text, date, numeric, text, boolean,
  public.secondary_employment_type_enum, text, text
) from anon;
revoke all on function public.update_employment(
  uuid, text, text, text, date, numeric, text, boolean,
  public.secondary_employment_type_enum, text, text
) from authenticated;

grant execute on function public.update_employment(
  uuid, text, text, text, date, numeric, text, boolean,
  public.secondary_employment_type_enum, text, text
) to service_role;
