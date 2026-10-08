-- Staff Bearbeiten + immutable Änderungsverlauf.
--
-- Staff may correct structured applicant business data after the applicant has
-- submitted, in two strictly separated phases (role handover):
--
--   before the successful Zvoove handover   Office may edit, Lohn may not
--   after  the successful Zvoove handover   Lohn may edit, Office may not
--
-- The handover is applicant_office_workflow.status = 'exported', which is set
-- only by zvoove_export_finalize_attempt for a full attempt that ended in
-- success / already_current / partial_success. As belt and braces the same
-- three attempt statuses are also read from applicant_zvoove_export_attempts
-- (never "the latest attempt": a later failed retry cannot reopen Office).
-- A successful full attempt WITHOUT an exported workflow is an anomaly: Office
-- stays blocked ('handover_anomaly') and Lohn does not see the applicant.
--
-- Editing never calls Zvoove and never starts an export.
--
-- Objects
-- -------
--   applicant_change_events / applicant_change_event_fields   immutable history
--   staff_get_applicant_edit_state       read: may this actor edit now? + version
--   staff_get_applicant_section          read: one section's stored values + version
--   staff_update_applicant_profile       write: one section save = one event
--   staff_list_applicant_changes         read: the applicant's Änderungsverlauf
--   internal_*                           helpers (no grants at all)
--
-- Concurrency / lock order
-- ------------------------
-- staff_update_applicant_profile locks, in this order:
--   1. applicant_profiles row  FOR UPDATE   (same first lock as every applicant
--                                            writer and submit_applicant_onboarding;
--                                            serializes against T6/T7 paths)
--   2. zvoove_links row        FOR UPDATE   (Office only; the lock
--                                            zvoove_export_acquire_claim and
--                                            zvoove_export_finalize_attempt take)
--   3. applicant_office_workflow row FOR SHARE
-- zvoove_export_acquire_claim reads the profile without locking it, and
-- finalize locks links -> attempts -> workflow, never the profile, so no cycle
-- exists. Whoever takes the links lock first wins: an edit that commits first is
-- read by the export (fetchPpExportFields runs after the claim); a claim that
-- commits first makes the edit return 'export_in_progress'. A stale claim is
-- refused ('export_claim_stale'), never abandoned here: claim recovery belongs
-- to the export machinery. applicants itself is not locked: the status can only
-- leave 'in_progress' through submit_applicant_onboarding, which takes the
-- profile lock first.
--
-- Stale-form protection: the caller passes the profile's updated_at (as read
-- when the form was rendered); a different current value yields 'conflict'.
--
-- Rollout: purely additive. Nothing existing is altered, nothing is backfilled
-- and no history is invented for old data, so it may be applied before the new
-- application code.

set local lock_timeout = '5s';

-- =======================================================================
-- 1) History tables
-- =======================================================================
create table public.applicant_change_events (
  id uuid primary key default gen_random_uuid(),
  applicant_id uuid not null
    references public.applicants (id) on delete cascade,
  -- Durable auth UUID of the staff member. Deliberately no foreign key: the
  -- attribution must survive the account (actor_name is the snapshot).
  actor_user_id uuid not null,
  actor_role text not null check (actor_role in ('office', 'lohn')),
  actor_name text not null check (btrim(actor_name) <> ''),
  schema_version smallint not null default 1,
  created_at timestamptz not null default now()
);

create index idx_applicant_change_events_applicant
  on public.applicant_change_events (applicant_id, created_at desc, id desc);

create table public.applicant_change_event_fields (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null
    references public.applicant_change_events (id) on delete cascade,
  ordinal smallint not null check (ordinal >= 1),
  field_key text not null check (field_key ~ '^[a-z][a-z0-9_]{0,63}$'),
  previous_value jsonb,
  new_value jsonb,
  -- none           the plain values are stored
  -- masked_last4   only a "•••• 1234" style mask is stored (IBAN, Steuer-ID)
  -- changed_only   no value at all is stored (Sozialversicherungsnummer)
  redaction text not null default 'none'
    check (redaction in ('none', 'masked_last4', 'changed_only')),
  constraint applicant_change_event_fields_event_key_unique unique (event_id, field_key),
  constraint applicant_change_event_fields_event_ordinal_unique unique (event_id, ordinal),
  -- A full IBAN / Steuer-ID / SSN can never be stored by mistake.
  constraint applicant_change_event_fields_sensitive_redacted
    check (field_key not in ('iban', 'tax_id', 'social_security_number') or redaction <> 'none'),
  constraint applicant_change_event_fields_changed_only_empty
    check (redaction <> 'changed_only' or (previous_value is null and new_value is null)),
  constraint applicant_change_event_fields_masked_shape
    check (
      redaction <> 'masked_last4'
      or (
        (previous_value is null or (jsonb_typeof(previous_value) = 'string' and char_length(previous_value #>> '{}') <= 9))
        and (new_value is null or (jsonb_typeof(new_value) = 'string' and char_length(new_value #>> '{}') <= 9))
      )
    ),
  constraint applicant_change_event_fields_real_change
    check (redaction <> 'none' or previous_value is distinct from new_value)
);

create index idx_applicant_change_event_fields_event
  on public.applicant_change_event_fields (event_id, ordinal);

alter table public.applicant_change_events enable row level security;
alter table public.applicant_change_event_fields enable row level security;

-- No default-privilege assumptions: nothing for anybody, then read-only
-- column grants for the server. Rows are written only by the SECURITY
-- DEFINER function below (running as the table owner).
revoke all on table public.applicant_change_events from public, anon, authenticated, service_role;
revoke all on table public.applicant_change_event_fields from public, anon, authenticated, service_role;

grant select (id, applicant_id, actor_user_id, actor_role, actor_name, schema_version, created_at)
  on public.applicant_change_events to service_role;
grant select (id, event_id, ordinal, field_key, previous_value, new_value, redaction)
  on public.applicant_change_event_fields to service_role;

-- Owner-level immutability (grants do not bind the owner). UPDATE and
-- TRUNCATE are always refused. A row DELETE is refused unless it is the
-- cascade of deleting the whole applicant: it must run nested inside the
-- foreign-key trigger (pg_trigger_depth() > 1) AND its parent row must
-- already be gone (the applicant for an event, the event for a field row).
-- The foreign-key cascade is a later command of the same transaction, so
-- the deleted parent is invisible to it; a direct delete of a row whose
-- parent still exists is refused however deeply it is nested. This is the
-- authorized erasure path.
create function public.guard_applicant_change_history_immutable()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op = 'DELETE' and pg_catalog.pg_trigger_depth() > 1 then
    if tg_table_name = 'applicant_change_events' then
      if not exists (select 1 from public.applicants a where a.id = old.applicant_id) then
        return old;
      end if;
    elsif tg_table_name = 'applicant_change_event_fields' then
      if not exists (select 1 from public.applicant_change_events e where e.id = old.event_id) then
        return old;
      end if;
    end if;
  end if;
  raise exception 'applicant change history is immutable' using errcode = 'P0003';
end;
$$;

revoke all on function public.guard_applicant_change_history_immutable() from public, anon, authenticated, service_role;

create trigger guard_applicant_change_events_immutable
  before update or delete on public.applicant_change_events
  for each row execute function public.guard_applicant_change_history_immutable();
create trigger guard_applicant_change_events_no_truncate
  before truncate on public.applicant_change_events
  for each statement execute function public.guard_applicant_change_history_immutable();
create trigger guard_applicant_change_event_fields_immutable
  before update or delete on public.applicant_change_event_fields
  for each row execute function public.guard_applicant_change_history_immutable();
create trigger guard_applicant_change_event_fields_no_truncate
  before truncate on public.applicant_change_event_fields
  for each statement execute function public.guard_applicant_change_history_immutable();

-- =======================================================================
-- 2) Internal helpers (no grants: callable only from the functions below)
-- =======================================================================
create function public.internal_is_valid_iban(p_value text)
returns boolean
language plpgsql
immutable
set search_path = ''
as $$
declare
  v_rearranged text;
  v_remainder integer := 0;
  v_char text;
  v_digits text;
  i integer;
  j integer;
begin
  if p_value is null or char_length(p_value) < 15 or char_length(p_value) > 34
    or p_value !~ '^[A-Z0-9]+$' then
    return false;
  end if;
  v_rearranged := substr(p_value, 5) || substr(p_value, 1, 4);
  for i in 1..char_length(v_rearranged) loop
    v_char := substr(v_rearranged, i, 1);
    if v_char ~ '[A-Z]' then
      v_digits := (ascii(v_char) - 55)::text;
    else
      v_digits := v_char;
    end if;
    for j in 1..char_length(v_digits) loop
      v_remainder := (v_remainder * 10 + substr(v_digits, j, 1)::integer) % 97;
    end loop;
  end loop;
  return v_remainder = 1;
end;
$$;

create function public.internal_is_valid_tax_id(p_value text)
returns boolean
language plpgsql
immutable
set search_path = ''
as $$
declare
  v_product integer := 10;
  v_sum integer;
  v_check integer;
  i integer;
begin
  if p_value is null or p_value !~ '^[0-9]{11}$' then
    return false;
  end if;
  for i in 1..10 loop
    v_sum := (substr(p_value, i, 1)::integer + v_product) % 10;
    if v_sum = 0 then
      v_sum := 10;
    end if;
    v_product := (v_sum * 2) % 11;
  end loop;
  v_check := 11 - v_product;
  if v_check = 10 then
    v_check := 0;
  end if;
  return v_check = substr(p_value, 11, 1)::integer;
end;
$$;

create function public.internal_is_valid_social_security_number(p_value text)
returns boolean
language plpgsql
immutable
set search_path = ''
as $$
declare
  v_weights integer[] := array[2, 1, 2, 5, 7, 1, 2, 1, 2, 1, 2, 1];
  v_digits text;
  v_total integer := 0;
  v_product integer;
  i integer;
begin
  if p_value is null or p_value !~ '^[0-9]{8}[A-Z][0-9]{3}$' then
    return false;
  end if;
  v_digits := substr(p_value, 1, 8)
    || lpad((ascii(substr(p_value, 9, 1)) - ascii('A') + 1)::text, 2, '0')
    || substr(p_value, 10, 2);
  for i in 1..12 loop
    v_product := substr(v_digits, i, 1)::integer * v_weights[i];
    v_total := v_total + (v_product / 10) + (v_product % 10);
  end loop;
  return v_total % 10 = substr(p_value, 12, 1)::integer;
end;
$$;

create function public.internal_mask_last4(p_value text)
returns text
language sql
immutable
set search_path = ''
as $$
  select case
    when p_value is null then null
    when char_length(p_value) <= 4 then '••••'
    else '•••• ' || right(p_value, 4)
  end;
$$;

-- Typed readers for the jsonb payload: the wrong JSON type is a validation
-- error (P0004, hint = key:code), never silently coerced.
create function public.internal_staff_json_text(p_values jsonb, p_key text)
returns text
language plpgsql
immutable
set search_path = ''
as $$
declare
  v_type text := pg_catalog.jsonb_typeof(p_values -> p_key);
begin
  if v_type = 'null' then
    return null;
  end if;
  if v_type <> 'string' then
    raise exception 'invalid value' using errcode = 'P0004', hint = p_key || ':type';
  end if;
  return nullif(btrim(p_values ->> p_key), '');
end;
$$;

create function public.internal_staff_json_bool(p_values jsonb, p_key text)
returns boolean
language plpgsql
immutable
set search_path = ''
as $$
declare
  v_type text := pg_catalog.jsonb_typeof(p_values -> p_key);
begin
  if v_type = 'null' then
    return null;
  end if;
  if v_type <> 'boolean' then
    raise exception 'invalid value' using errcode = 'P0004', hint = p_key || ':type';
  end if;
  return (p_values ->> p_key)::boolean;
end;
$$;

create function public.internal_staff_json_int(p_values jsonb, p_key text)
returns integer
language plpgsql
immutable
set search_path = ''
as $$
declare
  v_type text := pg_catalog.jsonb_typeof(p_values -> p_key);
begin
  if v_type = 'null' then
    return null;
  end if;
  if v_type <> 'number' or (p_values ->> p_key) !~ '^[0-9]{1,9}$' then
    raise exception 'invalid value' using errcode = 'P0004', hint = p_key || ':type';
  end if;
  return (p_values ->> p_key)::integer;
end;
$$;

create function public.internal_staff_json_date(p_values jsonb, p_key text)
returns date
language plpgsql
immutable
set search_path = ''
as $$
declare
  v_type text := pg_catalog.jsonb_typeof(p_values -> p_key);
  v_text text;
begin
  if v_type = 'null' then
    return null;
  end if;
  v_text := btrim(p_values ->> p_key);
  if v_type <> 'string' or v_text !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' then
    raise exception 'invalid value' using errcode = 'P0004', hint = p_key || ':type';
  end if;
  begin
    return v_text::date;
  exception when others then
    raise exception 'invalid value' using errcode = 'P0004', hint = p_key || ':date';
  end;
end;
$$;

-- The explicit allow-list of columns each section may write. Everything
-- else (nationality, is_eu_citizen, branch, email, system and declaration
-- columns, legacy employment columns, short_term_employment_year) is not
-- listed and therefore cannot be written through this feature.
create function public.internal_staff_section_keys(p_section text)
returns text[]
language sql
immutable
set search_path = ''
as $$
  select case p_section
    when 'personal' then array[
      'salutation', 'first_name', 'last_name', 'date_of_birth', 'place_of_birth',
      'country_of_birth', 'gender', 'marital_status']
    when 'address' then array[
      'street', 'house_number', 'address_addition', 'postal_code', 'city', 'country',
      'contact_phone']
    when 'employment' then array[
      'current_status', 'other_current_status', 'desired_start_date',
      'has_secondary_employment', 'secondary_employment_type', 'secondary_employment_other',
      'secondary_employer_name', 'apprenticeship_company_name', 'current_employer_name',
      'current_employment_type', 'had_temp_agency_employment_18m', 'prior_agency_employer_name',
      'prior_agency_from', 'prior_agency_to', 'prior_agency_client_name',
      'had_short_term_employment_this_year', 'short_term_employment_days']
    when 'bank' then array['account_holder', 'iban']
    when 'tax' then array['tax_id']
    when 'insurance' then array[
      'social_security_number', 'insurance_type', 'insurance_status', 'provider_name']
    when 'residence' then array['residence_permit_valid_until', 'work_permit_valid_until']
    else null
  end;
$$;

-- Verifies the supplied actor against the table matching the stated role and
-- resolves the applicant inside the actor's population. Office: the
-- applicant must belong to the actor's branch. Lohn: the applicant must be in
-- the existing Lohn population (same branch, workflow 'exported', not
-- archived); a pre-export applicant is "not found" for Lohn. Wrong branch and
-- nonexistent applicants are indistinguishable (P0002). Returns the actor's
-- name snapshot.
create function public.internal_staff_authorize(
  p_actor_user_id uuid,
  p_actor_role text,
  p_applicant_id uuid
)
returns text
language plpgsql
security definer
set search_path = ''
stable
as $$
declare
  v_name text;
  v_branch public.branch_enum;
begin
  if p_actor_user_id is null or p_applicant_id is null or p_actor_role is null then
    raise exception 'actor, role and applicant are required' using errcode = 'P0004';
  end if;

  if p_actor_role = 'office' then
    select u.full_name, u.branch into v_name, v_branch
    from public.office_users u
    where u.id = p_actor_user_id;
  elsif p_actor_role = 'lohn' then
    select u.full_name, u.branch into v_name, v_branch
    from public.lohn_users u
    where u.id = p_actor_user_id;
  else
    raise exception 'invalid actor role' using errcode = 'P0004';
  end if;

  if not found then
    raise exception 'actor is not authorized' using errcode = '42501';
  end if;

  if not exists (
    select 1
    from public.applicants a
    join public.applicant_profiles p on p.applicant_id = a.id
    where a.id = p_applicant_id
      and p.branch = v_branch
      and (
        p_actor_role = 'office'
        or (
          a.status <> 'archived'
          and exists (
            select 1 from public.applicant_office_workflow w
            where w.applicant_id = a.id and w.status = 'exported'
          )
        )
      )
  ) then
    raise exception 'applicant not found for %', p_applicant_id using errcode = 'P0002';
  end if;

  return v_name;
end;
$$;

-- The single role-aware editability predicate. NULL = editable. The caller
-- holds the locks (or accepts a display-only answer).
create function public.internal_staff_edit_block_reason(
  p_applicant_id uuid,
  p_actor_role text
)
returns text
language plpgsql
security definer
set search_path = ''
stable
as $$
declare
  v_status public.applicant_status_enum;
  v_workflow public.office_workflow_status_enum;
  v_handover_attempt boolean;
  v_token uuid;
  v_claimed_at timestamptz;
begin
  select a.status into v_status from public.applicants a where a.id = p_applicant_id;
  if not found or v_status <> 'submitted' then
    return 'not_submitted';
  end if;

  if exists (
    select 1 from public.applicant_onboarding_suppressions s where s.applicant_id = p_applicant_id
  ) then
    return 'suppressed';
  end if;

  select w.status into v_workflow
  from public.applicant_office_workflow w
  where w.applicant_id = p_applicant_id;

  v_handover_attempt := exists (
    select 1 from public.applicant_zvoove_export_attempts x
    where x.applicant_id = p_applicant_id
      and x.scope = 'full'
      and x.status in ('success', 'already_current', 'partial_success')
  );

  if p_actor_role = 'lohn' then
    return case when v_workflow = 'exported' then null else 'not_exported' end;
  end if;

  if v_workflow is distinct from 'exported' and v_handover_attempt then
    return 'handover_anomaly';
  end if;

  if v_workflow = 'exported' then
    return 'exported_locked';
  end if;

  select l.export_claim_token, l.export_claimed_at into v_token, v_claimed_at
  from public.zvoove_links l
  where l.applicant_id = p_applicant_id;

  if v_token is not null then
    if v_claimed_at >= now() - public.zvoove_export_claim_staleness_threshold() then
      return 'export_in_progress';
    end if;
    return 'export_claim_stale';
  end if;

  return null;
end;
$$;

revoke all on function public.internal_is_valid_iban(text) from public, anon, authenticated, service_role;
revoke all on function public.internal_is_valid_tax_id(text) from public, anon, authenticated, service_role;
revoke all on function public.internal_is_valid_social_security_number(text) from public, anon, authenticated, service_role;
revoke all on function public.internal_mask_last4(text) from public, anon, authenticated, service_role;
revoke all on function public.internal_staff_section_keys(text) from public, anon, authenticated, service_role;
revoke all on function public.internal_staff_json_text(jsonb, text) from public, anon, authenticated, service_role;
revoke all on function public.internal_staff_json_bool(jsonb, text) from public, anon, authenticated, service_role;
revoke all on function public.internal_staff_json_int(jsonb, text) from public, anon, authenticated, service_role;
revoke all on function public.internal_staff_json_date(jsonb, text) from public, anon, authenticated, service_role;
revoke all on function public.internal_staff_authorize(uuid, text, uuid) from public, anon, authenticated, service_role;
revoke all on function public.internal_staff_edit_block_reason(uuid, text) from public, anon, authenticated, service_role;

-- =======================================================================
-- 3) staff_get_applicant_edit_state (display; the write path re-checks)
-- =======================================================================
create function public.staff_get_applicant_edit_state(
  p_actor_user_id uuid,
  p_actor_role text,
  p_applicant_id uuid
)
returns table (
  can_edit boolean,
  block_reason text,
  version timestamptz,
  last_completed_at timestamptz,
  lohn_changed_after_completion boolean
)
language plpgsql
security definer
set search_path = ''
stable
as $$
declare
  v_reason text;
  v_version timestamptz;
  v_completed timestamptz;
begin
  perform public.internal_staff_authorize(p_actor_user_id, p_actor_role, p_applicant_id);

  v_reason := public.internal_staff_edit_block_reason(p_applicant_id, p_actor_role);

  select p.updated_at into v_version
  from public.applicant_profiles p
  where p.applicant_id = p_applicant_id;

  select max(c.completed_at) into v_completed
  from public.lohn_review_completions c
  where c.applicant_id = p_applicant_id;

  can_edit := v_reason is null;
  block_reason := v_reason;
  version := v_version;
  last_completed_at := v_completed;
  -- Derived from timestamps only: a Lohn correction newer than the latest
  -- completion. No completion, no indication.
  lohn_changed_after_completion := v_completed is not null and exists (
    select 1 from public.applicant_change_events e
    where e.applicant_id = p_applicant_id
      and e.actor_role = 'lohn'
      and e.created_at > v_completed
  );
  return next;
end;
$$;

-- =======================================================================
-- 3b) staff_get_applicant_section: the stored values of ONE section (full
--     values, including IBAN / Steuer-ID / SSN) plus the stale-form version,
--     loaded only when a staff member starts editing. Same authorization
--     population as the write path; a locked applicant still returns the
--     block reason (and no values).
-- =======================================================================
create function public.staff_get_applicant_section(
  p_actor_user_id uuid,
  p_actor_role text,
  p_applicant_id uuid,
  p_section text
)
returns table (
  can_edit boolean,
  block_reason text,
  version timestamptz,
  "values" jsonb
)
language plpgsql
security definer
set search_path = ''
stable
as $$
declare
  v_keys text[] := public.internal_staff_section_keys(p_section);
  v_reason text;
  v_row jsonb;
  v_version timestamptz;
begin
  perform public.internal_staff_authorize(p_actor_user_id, p_actor_role, p_applicant_id);

  if v_keys is null then
    raise exception 'invalid section' using errcode = 'P0004', hint = 'unknown_section';
  end if;

  v_reason := public.internal_staff_edit_block_reason(p_applicant_id, p_actor_role);

  select to_jsonb(p), p.updated_at into v_row, v_version
  from public.applicant_profiles p
  where p.applicant_id = p_applicant_id;

  can_edit := v_reason is null;
  block_reason := v_reason;
  version := v_version;
  "values" := case when v_reason is null then (
    select coalesce(jsonb_object_agg(k, v_row -> k), '{}'::jsonb) from unnest(v_keys) as k
  ) end;
  return next;
end;
$$;

-- =======================================================================
-- 4) staff_list_applicant_changes
-- =======================================================================
create function public.staff_list_applicant_changes(
  p_actor_user_id uuid,
  p_actor_role text,
  p_applicant_id uuid
)
returns table (
  event_id uuid,
  created_at timestamptz,
  actor_name text,
  actor_role text,
  fields jsonb
)
language plpgsql
security definer
set search_path = ''
stable
as $$
begin
  perform public.internal_staff_authorize(p_actor_user_id, p_actor_role, p_applicant_id);

  return query
  select
    e.id,
    e.created_at,
    e.actor_name,
    e.actor_role,
    coalesce(
      (
        select jsonb_agg(
          jsonb_build_object(
            'field_key', f.field_key,
            'previous_value', f.previous_value,
            'new_value', f.new_value,
            'redaction', f.redaction
          )
          order by f.ordinal
        )
        from public.applicant_change_event_fields f
        where f.event_id = e.id
      ),
      '[]'::jsonb
    )
  from public.applicant_change_events e
  where e.applicant_id = p_applicant_id
  order by e.created_at desc, e.id desc;
end;
$$;

-- =======================================================================
-- 5) staff_update_applicant_profile
-- =======================================================================
create function public.staff_update_applicant_profile(
  p_actor_user_id uuid,
  p_actor_role text,
  p_applicant_id uuid,
  p_section text,
  p_values jsonb,
  p_expected_version timestamptz
)
returns table (
  outcome text,
  block_reason text,
  event_id uuid,
  changed_fields text[],
  version timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_actor_name text;
  v_keys text[];
  v_reason text;
  v_version timestamptz;
  v_old jsonb;
  v_new jsonb;
  v_changed text[];
  v_event_id uuid;
  v_today date := public.internal_berlin_today();
  v_year integer := extract(year from public.internal_berlin_today())::integer;
  v_window_start date := public.internal_prior_agency_window_start(public.internal_berlin_today());
  v_is_eu boolean;
  v_t text;
  v_country text;

  -- employment scratch
  v_status text;
  v_has_secondary boolean;
  v_secondary_type text;
  v_had_agency boolean;
  v_had_short boolean;
  v_short_days integer;
  v_short_year integer;
  v_prior_from date;
  v_prior_to date;
  v_desired date;
begin
  v_actor_name := public.internal_staff_authorize(p_actor_user_id, p_actor_role, p_applicant_id);

  if p_section is null or p_values is null or pg_catalog.jsonb_typeof(p_values) <> 'object'
    or p_expected_version is null then
    raise exception 'invalid request' using errcode = 'P0004';
  end if;

  v_keys := public.internal_staff_section_keys(p_section);

  if v_keys is null then
    raise exception 'invalid section' using errcode = 'P0004', hint = 'unknown_section';
  end if;

  -- Explicit allow-list: unknown or system keys are rejected, never ignored,
  -- and every key of the section must be present (whole-section saves).
  if exists (
    select 1 from pg_catalog.jsonb_object_keys(p_values) as k where k <> all (v_keys)
  ) then
    raise exception 'unknown key' using errcode = 'P0004', hint = 'unknown_key';
  end if;
  if exists (select 1 from unnest(v_keys) as k where not (p_values ? k)) then
    raise exception 'missing key' using errcode = 'P0004', hint = 'missing_key';
  end if;

  -- Locks: profile -> (Office) zvoove_links -> workflow. See the header.
  select p.updated_at, p.is_eu_citizen into v_version, v_is_eu
  from public.applicant_profiles p
  where p.applicant_id = p_applicant_id
  for update;

  if not found then
    raise exception 'applicant not found for %', p_applicant_id using errcode = 'P0002';
  end if;

  if p_actor_role = 'office' then
    perform 1 from public.zvoove_links l where l.applicant_id = p_applicant_id for update;
  end if;

  perform 1 from public.applicant_office_workflow w where w.applicant_id = p_applicant_id for share;

  v_reason := public.internal_staff_edit_block_reason(p_applicant_id, p_actor_role);
  if v_reason = 'not_exported' then
    -- Lohn, pre-export: not part of the Lohn population.
    raise exception 'applicant not found for %', p_applicant_id using errcode = 'P0002';
  end if;
  if v_reason is not null then
    outcome := 'blocked';
    block_reason := v_reason;
    version := v_version;
    return next;
    return;
  end if;

  if v_version is distinct from p_expected_version then
    outcome := 'conflict';
    version := v_version;
    return next;
    return;
  end if;

  select to_jsonb(p) into v_old
  from public.applicant_profiles p
  where p.applicant_id = p_applicant_id;

  -- ---------------------------------------------------------------
  -- Phase 1: normalized resulting values (pure, no validation yet)
  -- ---------------------------------------------------------------
  if p_section = 'personal' then
    v_new := jsonb_build_object(
      'salutation', public.internal_staff_json_text(p_values, 'salutation'),
      'first_name', public.internal_staff_json_text(p_values, 'first_name'),
      'last_name', public.internal_staff_json_text(p_values, 'last_name'),
      'date_of_birth', public.internal_staff_json_date(p_values, 'date_of_birth'),
      'place_of_birth', public.internal_staff_json_text(p_values, 'place_of_birth'),
      'country_of_birth', public.internal_staff_json_text(p_values, 'country_of_birth'),
      'gender', public.internal_staff_json_text(p_values, 'gender'),
      'marital_status', public.internal_staff_json_text(p_values, 'marital_status')
    );
  elsif p_section = 'address' then
    v_new := jsonb_build_object(
      'street', public.internal_staff_json_text(p_values, 'street'),
      'house_number', public.internal_staff_json_text(p_values, 'house_number'),
      'address_addition', public.internal_staff_json_text(p_values, 'address_addition'),
      'postal_code', public.internal_staff_json_text(p_values, 'postal_code'),
      'city', public.internal_staff_json_text(p_values, 'city'),
      'country', public.internal_staff_json_text(p_values, 'country'),
      'contact_phone', public.internal_staff_json_text(p_values, 'contact_phone')
    );
  elsif p_section = 'employment' then
    v_status := public.internal_staff_json_text(p_values, 'current_status');
    v_has_secondary := public.internal_staff_json_bool(p_values, 'has_secondary_employment');
    v_secondary_type := public.internal_staff_json_text(p_values, 'secondary_employment_type');
    v_had_agency := public.internal_staff_json_bool(p_values, 'had_temp_agency_employment_18m');
    v_had_short := public.internal_staff_json_bool(p_values, 'had_short_term_employment_this_year');
    v_short_days := public.internal_staff_json_int(p_values, 'short_term_employment_days');
    v_prior_from := public.internal_staff_json_date(p_values, 'prior_agency_from');
    v_prior_to := public.internal_staff_json_date(p_values, 'prior_agency_to');
    v_desired := public.internal_staff_json_date(p_values, 'desired_start_date');

    v_new := jsonb_build_object(
      'current_status', v_status,
      'other_current_status', case when v_status = 'other'
        then public.internal_staff_json_text(p_values, 'other_current_status') end,
      'desired_start_date', v_desired,
      'has_secondary_employment', v_has_secondary,
      'secondary_employment_type', case when v_has_secondary is true then v_secondary_type end,
      'secondary_employment_other', case when v_has_secondary is true and v_secondary_type = 'other'
        then public.internal_staff_json_text(p_values, 'secondary_employment_other') end,
      'secondary_employer_name', case when v_has_secondary is true and v_secondary_type is not null
        then public.internal_staff_json_text(p_values, 'secondary_employer_name') end,
      'apprenticeship_company_name', case when v_status = 'apprentice'
        then public.internal_staff_json_text(p_values, 'apprenticeship_company_name') end,
      'current_employer_name', case when v_status in ('employed', 'working_student')
        then public.internal_staff_json_text(p_values, 'current_employer_name') end,
      'current_employment_type', case when v_status = 'employed'
        then public.internal_staff_json_text(p_values, 'current_employment_type') end,
      'had_temp_agency_employment_18m', v_had_agency,
      'prior_agency_employer_name', case when v_had_agency is true
        then public.internal_staff_json_text(p_values, 'prior_agency_employer_name') end,
      'prior_agency_from', case when v_had_agency is true then v_prior_from end,
      'prior_agency_to', case when v_had_agency is true then v_prior_to end,
      'prior_agency_client_name', case when v_had_agency is true
        then public.internal_staff_json_text(p_values, 'prior_agency_client_name') end,
      'had_short_term_employment_this_year', v_had_short,
      'short_term_employment_days', case when v_had_short is true then v_short_days end
    );
  elsif p_section = 'bank' then
    v_t := upper(regexp_replace(coalesce(public.internal_staff_json_text(p_values, 'iban'), ''), '\s+', '', 'g'));
    v_new := jsonb_build_object(
      'account_holder', public.internal_staff_json_text(p_values, 'account_holder'),
      'iban', nullif(v_t, '')
    );
  elsif p_section = 'tax' then
    v_t := regexp_replace(coalesce(public.internal_staff_json_text(p_values, 'tax_id'), ''), '\s+', '', 'g');
    v_new := jsonb_build_object('tax_id', nullif(v_t, ''));
  elsif p_section = 'insurance' then
    v_t := upper(regexp_replace(coalesce(public.internal_staff_json_text(p_values, 'social_security_number'), ''), '\s+', '', 'g'));
    v_new := jsonb_build_object(
      'social_security_number', nullif(v_t, ''),
      'insurance_type', public.internal_staff_json_text(p_values, 'insurance_type'),
      'insurance_status', public.internal_staff_json_text(p_values, 'insurance_status'),
      'provider_name', public.internal_staff_json_text(p_values, 'provider_name')
    );
  else
    v_new := jsonb_build_object(
      'residence_permit_valid_until', public.internal_staff_json_date(p_values, 'residence_permit_valid_until'),
      'work_permit_valid_until', public.internal_staff_json_date(p_values, 'work_permit_valid_until')
    );
  end if;

  select coalesce(array_agg(t.k order by t.ord), '{}')
  into v_changed
  from unnest(v_keys) with ordinality as t(k, ord)
  where (v_old -> t.k) is distinct from (v_new -> t.k);

  -- ---------------------------------------------------------------
  -- Phase 2: validation. A value the staff member did not change is
  -- never re-judged (historical / temporal drift); a changed value must
  -- satisfy the same rules the applicant flow enforces.
  -- ---------------------------------------------------------------
  if p_section = 'personal' then
    if 'salutation' = any (v_changed)
      and coalesce((v_new ->> 'salutation') <> all (array['Herr', 'Frau']), true) then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'salutation:invalid';
    end if;

    foreach v_t in array array['first_name', 'last_name'] loop
      if v_t = any (v_changed) and (
        (v_new ->> v_t) is null
        or char_length(v_new ->> v_t) > 100
        or (v_new ->> v_t) ~ '[]0-9[:cntrl:]!"#$%&()*+,./:;<=>?@^_`{|}~[\\]'
      ) then
        raise exception 'invalid value' using errcode = 'P0004', hint = v_t || ':invalid';
      end if;
    end loop;

    if 'date_of_birth' = any (v_changed) and (
      (v_new ->> 'date_of_birth') is null
      or (v_new ->> 'date_of_birth')::date > (v_today - interval '16 years')::date
      or (v_new ->> 'date_of_birth')::date < date '1900-01-01'
    ) then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'date_of_birth:invalid';
    end if;

    if 'place_of_birth' = any (v_changed) and (
      (v_new ->> 'place_of_birth') is null or char_length(v_new ->> 'place_of_birth') > 100
    ) then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'place_of_birth:invalid';
    end if;

    if 'country_of_birth' = any (v_changed) and (
      (v_new ->> 'country_of_birth') is null
      or public.derive_is_eu_citizen_from_nationality(v_new ->> 'country_of_birth') is null
    ) then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'country_of_birth:invalid';
    end if;

    if 'gender' = any (v_changed) and coalesce(
      (v_new ->> 'gender') <> all (array['Männlich', 'Weiblich', 'Divers', 'Keine Angabe']), true) then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'gender:invalid';
    end if;

    if 'marital_status' = any (v_changed) and coalesce(
      (v_new ->> 'marital_status') <> all (array['Ledig', 'Verheiratet']), true) then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'marital_status:invalid';
    end if;

    update public.applicant_profiles
    set
      salutation = v_new ->> 'salutation',
      first_name = v_new ->> 'first_name',
      last_name = v_new ->> 'last_name',
      date_of_birth = (v_new ->> 'date_of_birth')::date,
      place_of_birth = v_new ->> 'place_of_birth',
      country_of_birth = v_new ->> 'country_of_birth',
      gender = v_new ->> 'gender',
      marital_status = v_new ->> 'marital_status'
    where applicant_id = p_applicant_id
      and cardinality(v_changed) > 0;

  elsif p_section = 'address' then
    v_country := v_new ->> 'country';

    foreach v_t in array array['street', 'city'] loop
      if v_t = any (v_changed) and ((v_new ->> v_t) is null or char_length(v_new ->> v_t) > 100) then
        raise exception 'invalid value' using errcode = 'P0004', hint = v_t || ':invalid';
      end if;
    end loop;
    if 'house_number' = any (v_changed) and (
      (v_new ->> 'house_number') is null or char_length(v_new ->> 'house_number') > 20) then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'house_number:invalid';
    end if;
    if 'address_addition' = any (v_changed) and char_length(coalesce(v_new ->> 'address_addition', '')) > 100 then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'address_addition:invalid';
    end if;
    if 'country' = any (v_changed) and (
      v_country is null or public.derive_is_eu_citizen_from_nationality(v_country) is null) then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'country:invalid';
    end if;
    if (v_changed && array['postal_code', 'country']) and (
      (v_new ->> 'postal_code') is null
      or char_length(v_new ->> 'postal_code') > 12
      or (v_country = 'Deutschland' and (v_new ->> 'postal_code') !~ '^[0-9]{5}$')
    ) then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'postal_code:invalid';
    end if;
    if 'contact_phone' = any (v_changed) and (
      (v_new ->> 'contact_phone') is null
      or char_length(v_new ->> 'contact_phone') > 30
      or (v_new ->> 'contact_phone') !~ '^[0-9+()[:space:]-]+$'
    ) then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'contact_phone:invalid';
    end if;

    update public.applicant_profiles
    set
      street = v_new ->> 'street',
      house_number = v_new ->> 'house_number',
      address_addition = v_new ->> 'address_addition',
      postal_code = v_new ->> 'postal_code',
      city = v_new ->> 'city',
      country = v_country,
      contact_phone = v_new ->> 'contact_phone'
    where applicant_id = p_applicant_id
      and cardinality(v_changed) > 0;

  elsif p_section = 'employment' then
    if v_status is null or v_status <> all (array[
      'school_student', 'university_student', 'apprentice', 'employed',
      'working_student', 'job_seeking', 'other']) then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'current_status:invalid';
    end if;

    if v_status = 'other' and (v_changed && array['current_status', 'other_current_status']) and (
      (v_new ->> 'other_current_status') is null or char_length(v_new ->> 'other_current_status') > 100) then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'other_current_status:invalid';
    end if;
    if v_status = 'apprentice' and (v_changed && array['current_status', 'apprenticeship_company_name']) and (
      (v_new ->> 'apprenticeship_company_name') is null
      or char_length(v_new ->> 'apprenticeship_company_name') > 100) then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'apprenticeship_company_name:invalid';
    end if;
    if v_status in ('employed', 'working_student') and (v_changed && array['current_status', 'current_employer_name'])
      and ((v_new ->> 'current_employer_name') is null or char_length(v_new ->> 'current_employer_name') > 100) then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'current_employer_name:invalid';
    end if;
    if v_status = 'employed' and (v_changed && array['current_status', 'current_employment_type'])
      and coalesce((v_new ->> 'current_employment_type') <> all (array['full_time', 'part_time']), true) then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'current_employment_type:invalid';
    end if;

    if 'desired_start_date' = any (v_changed) and v_desired is not null and v_desired < v_today then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'desired_start_date:past';
    end if;

    -- Nebenbeschäftigung. An unanswered historical NULL stays NULL.
    if v_has_secondary is null and 'has_secondary_employment' = any (v_changed) then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'has_secondary_employment:invalid';
    end if;
    if v_has_secondary is true and (v_changed && array[
      'has_secondary_employment', 'secondary_employment_type', 'secondary_employment_other',
      'secondary_employer_name']) then
      if v_secondary_type is null
        or v_secondary_type <> all (array['mini_job', 'short_term', 'part_time', 'full_time', 'other'])
        or (v_secondary_type = 'full_time' and 'secondary_employment_type' = any (v_changed)) then
        raise exception 'invalid value' using errcode = 'P0004', hint = 'secondary_employment_type:invalid';
      end if;
      if v_secondary_type = 'other' and (
        (v_new ->> 'secondary_employment_other') is null
        or char_length(v_new ->> 'secondary_employment_other') > 100) then
        raise exception 'invalid value' using errcode = 'P0004', hint = 'secondary_employment_other:invalid';
      end if;
      if (v_new ->> 'secondary_employer_name') is null
        or char_length(v_new ->> 'secondary_employer_name') > 100 then
        raise exception 'invalid value' using errcode = 'P0004', hint = 'secondary_employer_name:invalid';
      end if;
    end if;

    -- Vorbeschäftigung (18 Monate).
    if v_had_agency is null and 'had_temp_agency_employment_18m' = any (v_changed) then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'had_temp_agency_employment_18m:invalid';
    end if;
    if v_had_agency is true and (v_changed && array[
      'had_temp_agency_employment_18m', 'prior_agency_employer_name', 'prior_agency_client_name',
      'prior_agency_from', 'prior_agency_to']) then
      if (v_new ->> 'prior_agency_employer_name') is null
        or char_length(v_new ->> 'prior_agency_employer_name') > 100 then
        raise exception 'invalid value' using errcode = 'P0004', hint = 'prior_agency_employer_name:invalid';
      end if;
      if (v_new ->> 'prior_agency_client_name') is null
        or char_length(v_new ->> 'prior_agency_client_name') > 100 then
        raise exception 'invalid value' using errcode = 'P0004', hint = 'prior_agency_client_name:invalid';
      end if;
      if v_prior_from is null or v_prior_to is null or v_prior_from > v_prior_to then
        raise exception 'invalid value' using errcode = 'P0004', hint = 'prior_agency_period:invalid';
      end if;
      -- The window concerns the END of the period: changing only the start
      -- date must not be blocked by an unchanged, historically valid end date.
      if (v_changed && array['prior_agency_to', 'had_temp_agency_employment_18m'])
        and (v_prior_to > v_today or v_prior_to < v_window_start) then
        raise exception 'invalid value' using errcode = 'P0004', hint = 'prior_agency_period:window';
      end if;
    end if;

    -- Kurzfristige Beschäftigung. The stored calendar year is kept; only an
    -- unanswered (NULL) question receives the current Berlin year when it is
    -- answered now. The year is never a staff-editable value.
    if v_had_short is null and 'had_short_term_employment_this_year' = any (v_changed) then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'had_short_term_employment_this_year:invalid';
    end if;
    if v_had_short is true and (v_changed && array['had_short_term_employment_this_year', 'short_term_employment_days'])
      and (v_short_days is null or v_short_days not between 1 and 366) then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'short_term_employment_days:invalid';
    end if;
    v_short_year := case
      when v_had_short is null then (v_old ->> 'short_term_employment_year')::integer
      else coalesce((v_old ->> 'short_term_employment_year')::integer, v_year)
    end;

    update public.applicant_profiles
    set
      current_status = v_status::public.current_status_enum,
      other_current_status = v_new ->> 'other_current_status',
      desired_start_date = v_desired,
      has_secondary_employment = v_has_secondary,
      secondary_employment_type = (v_new ->> 'secondary_employment_type')::public.secondary_employment_type_enum,
      secondary_employment_other = v_new ->> 'secondary_employment_other',
      secondary_employer_name = v_new ->> 'secondary_employer_name',
      apprenticeship_company_name = v_new ->> 'apprenticeship_company_name',
      current_employer_name = v_new ->> 'current_employer_name',
      current_employment_type = (v_new ->> 'current_employment_type')::public.current_employment_type_enum,
      had_temp_agency_employment_18m = v_had_agency,
      prior_agency_employer_name = v_new ->> 'prior_agency_employer_name',
      prior_agency_from = (v_new ->> 'prior_agency_from')::date,
      prior_agency_to = (v_new ->> 'prior_agency_to')::date,
      prior_agency_client_name = v_new ->> 'prior_agency_client_name',
      had_short_term_employment_this_year = v_had_short,
      short_term_employment_days = (v_new ->> 'short_term_employment_days')::integer,
      short_term_employment_year = v_short_year
    where applicant_id = p_applicant_id
      and cardinality(v_changed) > 0;

  elsif p_section = 'bank' then
    if 'account_holder' = any (v_changed) and (
      (v_new ->> 'account_holder') is null or char_length(v_new ->> 'account_holder') > 100) then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'account_holder:invalid';
    end if;
    if 'iban' = any (v_changed) and (
      (v_new ->> 'iban') is null or not public.internal_is_valid_iban(v_new ->> 'iban')) then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'iban:invalid';
    end if;

    update public.applicant_profiles
    set
      account_holder = v_new ->> 'account_holder',
      iban = v_new ->> 'iban'
    where applicant_id = p_applicant_id
      and cardinality(v_changed) > 0;

  elsif p_section = 'tax' then
    if 'tax_id' = any (v_changed) and (v_new ->> 'tax_id') is not null
      and not public.internal_is_valid_tax_id(v_new ->> 'tax_id') then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'tax_id:invalid';
    end if;

    update public.applicant_profiles
    set tax_id = v_new ->> 'tax_id'
    where applicant_id = p_applicant_id
      and cardinality(v_changed) > 0;

  elsif p_section = 'insurance' then
    if 'social_security_number' = any (v_changed) and (v_new ->> 'social_security_number') is not null
      and not public.internal_is_valid_social_security_number(v_new ->> 'social_security_number') then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'social_security_number:invalid';
    end if;
    if 'insurance_type' = any (v_changed) and coalesce(
      (v_new ->> 'insurance_type') <> all (array['gesetzlich', 'privat']), true) then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'insurance_type:invalid';
    end if;
    if 'insurance_status' = any (v_changed) and coalesce(
      (v_new ->> 'insurance_status') <> all (array['self', 'family']), true) then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'insurance_status:invalid';
    end if;
    if 'provider_name' = any (v_changed) and (
      (v_new ->> 'provider_name') is null or char_length(v_new ->> 'provider_name') > 150) then
      raise exception 'invalid value' using errcode = 'P0004', hint = 'provider_name:invalid';
    end if;

    update public.applicant_profiles
    set
      social_security_number = v_new ->> 'social_security_number',
      insurance_type = (v_new ->> 'insurance_type')::public.insurance_type_enum,
      insurance_status = (v_new ->> 'insurance_status')::public.insurance_status_enum,
      provider_name = v_new ->> 'provider_name'
    where applicant_id = p_applicant_id
      and cardinality(v_changed) > 0;

  else
    -- residence: applicable only to an applicant stored as non-EU.
    if v_is_eu is distinct from false then
      raise exception 'section not applicable' using errcode = 'P0004', hint = 'section_not_applicable';
    end if;

    update public.applicant_profiles
    set
      residence_permit_valid_until = (v_new ->> 'residence_permit_valid_until')::date,
      work_permit_valid_until = (v_new ->> 'work_permit_valid_until')::date
    where applicant_id = p_applicant_id
      and cardinality(v_changed) > 0;
  end if;

  if cardinality(v_changed) = 0 then
    outcome := 'no_change';
    version := v_version;
    changed_fields := '{}';
    return next;
    return;
  end if;

  insert into public.applicant_change_events (applicant_id, actor_user_id, actor_role, actor_name)
  values (p_applicant_id, p_actor_user_id, p_actor_role, v_actor_name)
  returning id into v_event_id;

  insert into public.applicant_change_event_fields (
    event_id, ordinal, field_key, previous_value, new_value, redaction
  )
  select
    v_event_id,
    (row_number() over (order by t.ord))::smallint,
    t.k,
    case
      when t.k = 'social_security_number' then null
      when t.k in ('iban', 'tax_id') then to_jsonb(public.internal_mask_last4(v_old ->> t.k))
      else nullif(v_old -> t.k, 'null'::jsonb)
    end,
    case
      when t.k = 'social_security_number' then null
      when t.k in ('iban', 'tax_id') then to_jsonb(public.internal_mask_last4(v_new ->> t.k))
      else nullif(v_new -> t.k, 'null'::jsonb)
    end,
    case
      when t.k = 'social_security_number' then 'changed_only'
      when t.k in ('iban', 'tax_id') then 'masked_last4'
      else 'none'
    end
  from unnest(v_keys) with ordinality as t(k, ord)
  where t.k = any (v_changed);

  select p.updated_at into v_version
  from public.applicant_profiles p
  where p.applicant_id = p_applicant_id;

  outcome := 'saved';
  event_id := v_event_id;
  changed_fields := v_changed;
  version := v_version;
  return next;
end;
$$;

revoke all on function public.staff_get_applicant_edit_state(uuid, text, uuid) from public;
revoke all on function public.staff_get_applicant_edit_state(uuid, text, uuid) from anon;
revoke all on function public.staff_get_applicant_edit_state(uuid, text, uuid) from authenticated;
grant execute on function public.staff_get_applicant_edit_state(uuid, text, uuid) to service_role;

revoke all on function public.staff_get_applicant_section(uuid, text, uuid, text) from public;
revoke all on function public.staff_get_applicant_section(uuid, text, uuid, text) from anon;
revoke all on function public.staff_get_applicant_section(uuid, text, uuid, text) from authenticated;
grant execute on function public.staff_get_applicant_section(uuid, text, uuid, text) to service_role;

revoke all on function public.staff_list_applicant_changes(uuid, text, uuid) from public;
revoke all on function public.staff_list_applicant_changes(uuid, text, uuid) from anon;
revoke all on function public.staff_list_applicant_changes(uuid, text, uuid) from authenticated;
grant execute on function public.staff_list_applicant_changes(uuid, text, uuid) to service_role;

revoke all on function public.staff_update_applicant_profile(uuid, text, uuid, text, jsonb, timestamptz) from public;
revoke all on function public.staff_update_applicant_profile(uuid, text, uuid, text, jsonb, timestamptz) from anon;
revoke all on function public.staff_update_applicant_profile(uuid, text, uuid, text, jsonb, timestamptz) from authenticated;
grant execute on function public.staff_update_applicant_profile(uuid, text, uuid, text, jsonb, timestamptz) to service_role;
