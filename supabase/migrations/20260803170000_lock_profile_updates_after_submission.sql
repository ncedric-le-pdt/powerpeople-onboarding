-- Forward-only correction (Ticket 5.9.1): the five profile-step RPCs
-- (update_personal_data, update_address, update_employment,
-- update_bank_details, update_additional_info) have never checked
-- applicants.status. Every Documents RPC has enforced
-- status = 'in_progress' since Ticket 5.8.1, but these five predate
-- that convention and were never brought in line with it — a submitted
-- (or completed/archived) applicant could still call any of them
-- directly and mutate their profile. This migration closes that gap.
--
-- A single private helper (assert_applicant_in_progress) is called as
-- the very first statement in all five RPCs, before any table is
-- touched, rather than duplicating the same three lines five times —
-- one place to audit, matching how complete_documents_step already
-- reuses get_document_completion instead of re-querying its rule.
-- Documents RPCs already perform this exact check inline and are not
-- touched here.
--
-- Every other part of each of the five functions — signature, column
-- list, casts, current_step target, last_activity_at behavior, and the
-- existing "not found" P0002 checks — is preserved byte-for-byte. Only
-- one new line (a call to the helper) is added at the top of each
-- function body.

create function public.assert_applicant_in_progress(
  p_applicant_id uuid
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_status public.applicant_status_enum;
begin
  select status into v_status
  from public.applicants
  where id = p_applicant_id;

  if not found then
    raise exception 'applicant not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  if v_status <> 'in_progress' then
    raise exception 'applicant is not in progress'
      using errcode = 'P0003';
  end if;
end;
$$;

revoke all on function public.assert_applicant_in_progress(uuid) from public;
revoke all on function public.assert_applicant_in_progress(uuid) from anon;
revoke all on function public.assert_applicant_in_progress(uuid) from authenticated;
grant execute on function public.assert_applicant_in_progress(uuid) to service_role;

-- ---------------------------------------------------------------------
-- update_personal_data
-- ---------------------------------------------------------------------
revoke all on function public.update_personal_data(
  uuid, text, text, date, text, text, text, text, text
) from public;
revoke all on function public.update_personal_data(
  uuid, text, text, date, text, text, text, text, text
) from anon;
revoke all on function public.update_personal_data(
  uuid, text, text, date, text, text, text, text, text
) from authenticated;
revoke all on function public.update_personal_data(
  uuid, text, text, date, text, text, text, text, text
) from service_role;

drop function public.update_personal_data(
  uuid, text, text, date, text, text, text, text, text
);

create function public.update_personal_data(
  p_applicant_id uuid,
  p_first_name text,
  p_last_name text,
  p_date_of_birth date,
  p_place_of_birth text,
  p_country_of_birth text,
  p_nationality text,
  p_gender text,
  p_marital_status text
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
    first_name = p_first_name,
    last_name = p_last_name,
    date_of_birth = p_date_of_birth,
    place_of_birth = p_place_of_birth,
    country_of_birth = p_country_of_birth,
    nationality = p_nationality,
    gender = p_gender,
    marital_status = p_marital_status
  where public.applicant_profiles.applicant_id = p_applicant_id;

  if not found then
    raise exception 'applicant profile not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  update public.applicants
  set
    current_step = greatest(public.applicants.current_step, 2),
    last_activity_at = now()
  where public.applicants.id = p_applicant_id;

  if not found then
    raise exception 'applicant not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  return p_applicant_id;
end;
$$;

revoke all on function public.update_personal_data(
  uuid, text, text, date, text, text, text, text, text
) from public;
revoke all on function public.update_personal_data(
  uuid, text, text, date, text, text, text, text, text
) from anon;
revoke all on function public.update_personal_data(
  uuid, text, text, date, text, text, text, text, text
) from authenticated;
grant execute on function public.update_personal_data(
  uuid, text, text, date, text, text, text, text, text
) to service_role;

-- ---------------------------------------------------------------------
-- update_address
-- ---------------------------------------------------------------------
revoke all on function public.update_address(
  uuid, text, text, text, text, text, text, text
) from public;
revoke all on function public.update_address(
  uuid, text, text, text, text, text, text, text
) from anon;
revoke all on function public.update_address(
  uuid, text, text, text, text, text, text, text
) from authenticated;
revoke all on function public.update_address(
  uuid, text, text, text, text, text, text, text
) from service_role;

drop function public.update_address(
  uuid, text, text, text, text, text, text, text
);

create function public.update_address(
  p_applicant_id uuid,
  p_street text,
  p_house_number text,
  p_address_addition text,
  p_postal_code text,
  p_city text,
  p_country text,
  p_contact_phone text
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
    street = p_street,
    house_number = p_house_number,
    address_addition = p_address_addition,
    postal_code = p_postal_code,
    city = p_city,
    country = p_country,
    contact_phone = p_contact_phone
  where public.applicant_profiles.applicant_id = p_applicant_id;

  if not found then
    raise exception 'applicant profile not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  update public.applicants
  set
    current_step = greatest(public.applicants.current_step, 3),
    last_activity_at = now()
  where public.applicants.id = p_applicant_id;

  if not found then
    raise exception 'applicant not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  return p_applicant_id;
end;
$$;

revoke all on function public.update_address(
  uuid, text, text, text, text, text, text, text
) from public;
revoke all on function public.update_address(
  uuid, text, text, text, text, text, text, text
) from anon;
revoke all on function public.update_address(
  uuid, text, text, text, text, text, text, text
) from authenticated;
grant execute on function public.update_address(
  uuid, text, text, text, text, text, text, text
) to service_role;

-- ---------------------------------------------------------------------
-- update_employment
-- ---------------------------------------------------------------------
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
  p_employment_priority text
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
    employment_priority = p_employment_priority::public.employment_priority_enum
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
  uuid, text, text, text, date, numeric, text
) from public;
revoke all on function public.update_employment(
  uuid, text, text, text, date, numeric, text
) from anon;
revoke all on function public.update_employment(
  uuid, text, text, text, date, numeric, text
) from authenticated;
grant execute on function public.update_employment(
  uuid, text, text, text, date, numeric, text
) to service_role;

-- ---------------------------------------------------------------------
-- update_bank_details
-- ---------------------------------------------------------------------
revoke all on function public.update_bank_details(
  uuid, text, text, text
) from public;
revoke all on function public.update_bank_details(
  uuid, text, text, text
) from anon;
revoke all on function public.update_bank_details(
  uuid, text, text, text
) from authenticated;
revoke all on function public.update_bank_details(
  uuid, text, text, text
) from service_role;

drop function public.update_bank_details(
  uuid, text, text, text
);

create function public.update_bank_details(
  p_applicant_id uuid,
  p_account_holder text,
  p_iban text,
  p_tax_id text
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
    account_holder = p_account_holder,
    iban = p_iban,
    tax_id = p_tax_id
  where public.applicant_profiles.applicant_id = p_applicant_id;

  if not found then
    raise exception 'applicant profile not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  update public.applicants
  set
    current_step = greatest(public.applicants.current_step, 5),
    last_activity_at = now()
  where public.applicants.id = p_applicant_id;

  if not found then
    raise exception 'applicant not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  return p_applicant_id;
end;
$$;

revoke all on function public.update_bank_details(
  uuid, text, text, text
) from public;
revoke all on function public.update_bank_details(
  uuid, text, text, text
) from anon;
revoke all on function public.update_bank_details(
  uuid, text, text, text
) from authenticated;
grant execute on function public.update_bank_details(
  uuid, text, text, text
) to service_role;

-- ---------------------------------------------------------------------
-- update_additional_info
-- ---------------------------------------------------------------------
revoke all on function public.update_additional_info(
  uuid, text, text, text, text, text, text, boolean, boolean, boolean, date
) from public;
revoke all on function public.update_additional_info(
  uuid, text, text, text, text, text, text, boolean, boolean, boolean, date
) from anon;
revoke all on function public.update_additional_info(
  uuid, text, text, text, text, text, text, boolean, boolean, boolean, date
) from authenticated;
revoke all on function public.update_additional_info(
  uuid, text, text, text, text, text, text, boolean, boolean, boolean, date
) from service_role;

drop function public.update_additional_info(
  uuid, text, text, text, text, text, text, boolean, boolean, boolean, date
);

create function public.update_additional_info(
  p_applicant_id uuid,
  p_health_insurance_type text,
  p_health_insurance_provider_name text,
  p_emergency_first_name text,
  p_emergency_last_name text,
  p_emergency_relationship text,
  p_emergency_phone text,
  p_is_eu_citizen boolean,
  p_has_residence_permit boolean,
  p_has_work_permit boolean,
  p_permit_valid_until date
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
    health_insurance_type = p_health_insurance_type::public.health_insurance_type_enum,
    health_insurance_provider_name = p_health_insurance_provider_name,
    emergency_first_name = p_emergency_first_name,
    emergency_last_name = p_emergency_last_name,
    emergency_relationship = p_emergency_relationship,
    emergency_phone = p_emergency_phone,
    is_eu_citizen = p_is_eu_citizen,
    has_residence_permit = p_has_residence_permit,
    has_work_permit = p_has_work_permit,
    permit_valid_until = p_permit_valid_until
  where public.applicant_profiles.applicant_id = p_applicant_id;

  if not found then
    raise exception 'applicant profile not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  update public.applicants
  set
    current_step = greatest(public.applicants.current_step, 6),
    last_activity_at = now()
  where public.applicants.id = p_applicant_id;

  if not found then
    raise exception 'applicant not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  return p_applicant_id;
end;
$$;

revoke all on function public.update_additional_info(
  uuid, text, text, text, text, text, text, boolean, boolean, boolean, date
) from public;
revoke all on function public.update_additional_info(
  uuid, text, text, text, text, text, text, boolean, boolean, boolean, date
) from anon;
revoke all on function public.update_additional_info(
  uuid, text, text, text, text, text, text, boolean, boolean, boolean, date
) from authenticated;
grant execute on function public.update_additional_info(
  uuid, text, text, text, text, text, text, boolean, boolean, boolean, date
) to service_role;
