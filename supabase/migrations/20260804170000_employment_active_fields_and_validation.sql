-- Employment form active-field rework (Ticket 5.11.3), built on the
-- database foundation from Ticket 5.11.2.
--
-- Scope:
--   1) update_employment is dropped and recreated with only the fields
--      the Employment form now actively collects: current_status,
--      other_current_status, desired_start_date,
--      has_secondary_employment, secondary_employment_type,
--      secondary_employment_other, apprenticeship_company_name.
--      preferred_employment_type, weekly_hours, and employment_priority
--      are dropped from the signature entirely — the function no longer
--      accepts or touches those three columns, so their existing stored
--      values are preserved exactly as-is (untouched, not merely
--      "not overwritten with the same value").
--   2) No grant changes: the same four Ticket 5.11.2 columns
--      (has_secondary_employment, secondary_employment_type,
--      secondary_employment_other, apprenticeship_company_name) are
--      already granted SELECT to service_role; this migration touches
--      no grants at all.
--   3) Database-side conditional validation is added to this RPC for
--      the first time among the step-update functions (every other
--      update_* RPC in this project explicitly defers all business
--      validation to its Zod schema — see e.g. 20260801110814_
--      employment_access.sql's own header comment). This is a
--      deliberate, ticket-directed exception: defense in depth for
--      exactly the fields this ticket introduces conditional
--      requirements for. Every violation raises the same generic P0004
--      error, mirroring submit_applicant_onboarding's convention
--      ("Generic P0004 for every incompleteness reason; never reveals
--      which column") rather than one distinguishable error per field.
--   4) Stale-value clearing is enforced in the UPDATE itself via CASE
--      expressions keyed on the just-validated inputs — defense in
--      depth alongside toEmploymentPayload's identical client-side
--      nulling, not a replacement for it.
--
-- Preserved byte-for-byte from the live (Ticket 5.11.2) function:
-- the assert_applicant_in_progress guard, both "not found" checks,
-- current_step advancement to greatest(current_step, 4),
-- last_activity_at bump, SECURITY DEFINER, search_path pinned to '',
-- fully schema-qualified objects, and service_role-only EXECUTE (no
-- direct UPDATE grant to service_role on either table — all writes
-- still go through this function). applicant_profiles.updated_at is
-- unaffected by any of this — it's already maintained automatically by
-- the existing set_applicant_profiles_updated_at trigger on every
-- UPDATE, regardless of which columns this function's own UPDATE
-- statement lists.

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
revoke all on function public.update_employment(
  uuid, text, text, text, date, numeric, text, boolean,
  public.secondary_employment_type_enum, text, text
) from service_role;

drop function public.update_employment(
  uuid, text, text, text, date, numeric, text, boolean,
  public.secondary_employment_type_enum, text, text
);

create function public.update_employment(
  p_applicant_id uuid,
  p_current_status text,
  p_other_current_status text,
  p_desired_start_date date,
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

  -- Conditional completeness validation. Generic P0004 for every
  -- incompleteness reason; never reveals which condition failed, same
  -- convention as submit_applicant_onboarding.
  if p_current_status is null
    or (p_current_status = 'other' and (p_other_current_status is null or btrim(p_other_current_status) = ''))
    or (p_current_status = 'apprentice' and (p_apprenticeship_company_name is null or btrim(p_apprenticeship_company_name) = ''))
    or p_has_secondary_employment is null
    or (p_has_secondary_employment and p_secondary_employment_type is null)
    or (p_secondary_employment_type = 'other' and (p_secondary_employment_other is null or btrim(p_secondary_employment_other) = ''))
  then
    raise exception 'employment profile is incomplete'
      using errcode = 'P0004';
  end if;

  -- Stale-value clearing happens here too (defense in depth alongside
  -- toEmploymentPayload's identical client-side nulling): each
  -- conditional column is only ever set to its supplied value when its
  -- own condition holds, and forced to null otherwise, regardless of
  -- what the caller actually passed for it.
  update public.applicant_profiles
  set
    current_status = p_current_status::public.current_status_enum,
    other_current_status = case
      when p_current_status = 'other' then p_other_current_status
      else null
    end,
    desired_start_date = p_desired_start_date,
    has_secondary_employment = p_has_secondary_employment,
    secondary_employment_type = case
      when p_has_secondary_employment then p_secondary_employment_type
      else null
    end,
    secondary_employment_other = case
      when p_has_secondary_employment and p_secondary_employment_type = 'other' then p_secondary_employment_other
      else null
    end,
    apprenticeship_company_name = case
      when p_current_status = 'apprentice' then p_apprenticeship_company_name
      else null
    end
  where public.applicant_profiles.applicant_id = p_applicant_id;
  -- preferred_employment_type, weekly_hours, and employment_priority
  -- are deliberately absent from this SET list — their existing stored
  -- values remain completely untouched.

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
  uuid, text, text, date, boolean, public.secondary_employment_type_enum, text, text
) from public;
revoke all on function public.update_employment(
  uuid, text, text, date, boolean, public.secondary_employment_type_enum, text, text
) from anon;
revoke all on function public.update_employment(
  uuid, text, text, date, boolean, public.secondary_employment_type_enum, text, text
) from authenticated;

grant execute on function public.update_employment(
  uuid, text, text, date, boolean, public.secondary_employment_type_enum, text, text
) to service_role;
