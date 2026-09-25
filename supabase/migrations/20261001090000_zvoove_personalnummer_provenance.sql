-- Zvoove Personalnummer provenance foundation (Ticket 1).
--
-- Business context: the Cockpit -> Transfer -> Applicant workflow uses
-- the Zvoove candidate's own `id` as the Personalnummer shown in the
-- Zvoove UI at the moment of transfer (externalPayrollEmployeeNumber is
-- typically still null at that point). This differs from every existing
-- import path (changelog discovery, the administrative one-off import),
-- which resolve Personalnummer from externalPayrollEmployeeNumber, per
-- lib/zvoove/inbound/personalnummer-resolver.ts's own established
-- contract. Both are legitimate, coexisting conventions going forward —
-- this migration only lays the provenance groundwork so a link's stored
-- personalnummer can later be verified against the *correct* live field
-- during export, never a global switch from one convention to the
-- other.
--
-- No existing data needs (or gets) touched: every current zvoove_links
-- row keeps behaving exactly as it does today, via the column's own
-- default.

-- ---------------------------------------------------------------------
-- 1) zvoove_links.personalnummer_source
-- ---------------------------------------------------------------------
-- A two-value, integration-specific field — a CHECK constraint, not a
-- native enum type, matching this table's own existing convention for
-- resource_type immediately above it.
alter table public.zvoove_links
  add column personalnummer_source text not null default 'external_payroll_employee_number'
    check (personalnummer_source in ('external_payroll_employee_number', 'candidate_id'));

comment on column public.zvoove_links.personalnummer_source is
  'Which live Zvoove field the stored personalnummer must be verified '
  'against on export: externalPayrollEmployeeNumber (legacy/default) or '
  'the resource''s own id (the Cockpit-transfer workflow). Never inferred '
  'from numeric equality — always set explicitly at import time.';

-- Existing column-level SELECT grant (see this table's own foundation
-- migration) is additive, not replaced — this only grants the one new
-- column, same service-role-only posture as every other column here.
grant select (personalnummer_source) on public.zvoove_links to service_role;

-- ---------------------------------------------------------------------
-- 2) zvoove_inbound_import_candidate — gains a trailing, defaulted
-- p_personalnummer_source parameter.
--
-- A new output-shape-compatible parameter appended at the end WOULD be
-- eligible for CREATE OR REPLACE, but adding it still changes the
-- function's argument-type signature, which Postgres treats as a
-- distinct overload rather than a replacement of the existing one —
-- exactly the reasoning already documented in this repository's own
-- prior signature-changing migrations (see office_list_applicants,
-- internal_list_automatic_reminder_candidates). Drop the old signature
-- explicitly so no stray, ungoverned duplicate is left behind.
--
-- Defaulting to 'external_payroll_employee_number' means every existing
-- caller (lib/zvoove/inbound/processing-service.ts's changelog-driven
-- import, unmodified by this ticket) keeps its exact current behavior
-- without passing this parameter at all.
-- ---------------------------------------------------------------------
drop function public.zvoove_inbound_import_candidate(
  uuid, uuid, text, text, integer, text, text, text, text, text
);

create function public.zvoove_inbound_import_candidate(
  p_inbound_candidate_id uuid,
  p_claim_token uuid,
  p_personalnummer text,
  p_zvoove_resource_id text,
  p_zvoove_office_id integer,
  p_first_name text,
  p_last_name text,
  p_email text,
  p_phone text,
  p_resume_token_hash text,
  p_personalnummer_source text default 'external_payroll_employee_number'
)
returns table (
  applicant_id uuid
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_branch public.branch_enum;
  v_applicant_id uuid;
  v_constraint_name text;
begin
  -- A. Validate arguments.
  if p_personalnummer is null or length(btrim(p_personalnummer)) = 0 then
    raise exception 'personalnummer must not be blank' using errcode = 'P0004';
  end if;
  if p_zvoove_resource_id is null or length(btrim(p_zvoove_resource_id)) = 0 then
    raise exception 'zvoove_resource_id must not be blank' using errcode = 'P0004';
  end if;
  if p_first_name is null or length(btrim(p_first_name)) = 0 then
    raise exception 'first name must not be blank' using errcode = 'P0004';
  end if;
  if p_last_name is null or length(btrim(p_last_name)) = 0 then
    raise exception 'last name must not be blank' using errcode = 'P0004';
  end if;
  if p_email is null or length(btrim(p_email)) = 0 then
    raise exception 'email must not be blank' using errcode = 'P0004';
  end if;
  if p_phone is null or length(btrim(p_phone)) = 0 then
    raise exception 'phone must not be blank' using errcode = 'P0004';
  end if;
  if p_resume_token_hash is null or length(btrim(p_resume_token_hash)) = 0 then
    raise exception 'resume_token_hash must not be blank' using errcode = 'P0004';
  end if;
  if p_personalnummer_source not in ('external_payroll_employee_number', 'candidate_id') then
    raise exception 'invalid personalnummer_source: %', p_personalnummer_source using errcode = 'P0004';
  end if;

  -- B. Fast, non-locking, non-authoritative early check (see header).
  if not exists (
    select 1 from public.zvoove_inbound_candidates c
    where c.id = p_inbound_candidate_id and c.claim_token = p_claim_token
  ) then
    raise exception 'claim not found or already finalized' using errcode = 'P0002';
  end if;

  -- C. Resolve office -> branch, fresh and authoritative — never
  -- trust a caller-supplied branch.
  select zob.branch into v_branch
  from public.zvoove_office_branches zob
  where zob.zvoove_office_id = p_zvoove_office_id;

  if not found then
    raise exception 'zvoove office is not mapped to a branch' using errcode = 'P0004';
  end if;

  -- D. Atomic creation. Named-constraint handling distinguishes a
  -- recognized business identity conflict from a genuinely unexpected
  -- constraint failure — the latter must never be mislabeled as the
  -- former.
  begin
    insert into public.applicants (
      email, phone, resume_token_hash, resume_token_id, last_activity_at, first_activity_at
    ) values (
      lower(btrim(p_email)), p_phone, p_resume_token_hash, null, now(), now()
    )
    returning id into v_applicant_id;
  exception
    when unique_violation then
      get stacked diagnostics v_constraint_name = constraint_name;
      if v_constraint_name = 'applicants_email_normalized_key' then
        raise exception 'an applicant with this email already exists' using errcode = 'P0003';
      else
        raise exception 'unexpected unique constraint violation on applicants insert: %', v_constraint_name
          using errcode = 'P0005';
      end if;
  end;

  insert into public.applicant_profiles (applicant_id, first_name, last_name, branch)
  values (v_applicant_id, p_first_name, p_last_name, v_branch);

  begin
    insert into public.zvoove_links (
      applicant_id, personalnummer, resource_type, zvoove_resource_id, zvoove_office_id, branch,
      personalnummer_source
    ) values (
      v_applicant_id, p_personalnummer, 'candidate', p_zvoove_resource_id, p_zvoove_office_id, v_branch,
      p_personalnummer_source
    );
  exception
    when unique_violation then
      get stacked diagnostics v_constraint_name = constraint_name;
      if v_constraint_name = 'zvoove_links_personalnummer_key' then
        raise exception 'this personalnummer is already linked to a different applicant' using errcode = 'P0003';
      else
        raise exception 'unexpected unique constraint violation on zvoove_links insert: %', v_constraint_name
          using errcode = 'P0005';
      end if;
    when foreign_key_violation then
      raise exception 'zvoove office is not mapped to this applicant''s branch' using errcode = 'P0004';
  end;

  -- E. Final authoritative fencing CAS (see header).
  update public.zvoove_inbound_candidates
  set
    status = 'imported',
    applicant_id = v_applicant_id,
    claim_token = null,
    claimed_at = null,
    attempt_count = attempt_count + 1,
    last_attempted_at = now(),
    last_error_code = null
  where id = p_inbound_candidate_id and claim_token = p_claim_token;

  if not found then
    raise exception 'claim not found or already finalized' using errcode = 'P0002';
  end if;

  return query select v_applicant_id;
end;
$$;

revoke all on function public.zvoove_inbound_import_candidate(
  uuid, uuid, text, text, integer, text, text, text, text, text, text
) from public;
revoke all on function public.zvoove_inbound_import_candidate(
  uuid, uuid, text, text, integer, text, text, text, text, text, text
) from anon;
revoke all on function public.zvoove_inbound_import_candidate(
  uuid, uuid, text, text, integer, text, text, text, text, text, text
) from authenticated;
grant execute on function public.zvoove_inbound_import_candidate(
  uuid, uuid, text, text, integer, text, text, text, text, text, text
) to service_role;

-- ---------------------------------------------------------------------
-- 3) zvoove_export_acquire_claim — gains personalnummer_source in its
-- output, so the outbound identity resolver knows which live field to
-- verify against. Adding an output column changes the function's
-- return type, which CREATE OR REPLACE never permits regardless of
-- signature compatibility — drop and recreate, same as above.
-- ---------------------------------------------------------------------
drop function public.zvoove_export_acquire_claim(uuid, public.branch_enum, uuid);

create function public.zvoove_export_acquire_claim(
  p_applicant_id uuid,
  p_office_branch public.branch_enum,
  p_office_user_id uuid
)
returns table (
  export_claim_token uuid,
  export_attempt_id uuid,
  applicant_id uuid,
  personalnummer text,
  resource_type text,
  zvoove_resource_id text,
  zvoove_office_id integer,
  branch public.branch_enum,
  personalnummer_source text
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_workflow_status public.office_workflow_status_enum;
  v_current public.zvoove_links;
  v_link public.zvoove_links;
  v_had_previous_claim boolean;
  v_previous_claim_token uuid;
  v_attempt_id uuid;
  v_abandoned_attempt_id uuid;
begin
  if p_applicant_id is null or p_office_branch is null then
    raise exception 'p_applicant_id and p_office_branch are required' using errcode = 'P0004';
  end if;

  if not exists (
    select 1
    from public.applicants a
    join public.applicant_profiles p on p.applicant_id = a.id
    where a.id = p_applicant_id
      and p.branch = p_office_branch
  ) then
    raise exception 'applicant not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  select w.status into v_workflow_status
  from public.applicant_office_workflow w
  where w.applicant_id = p_applicant_id;

  if not found or v_workflow_status <> 'export_ready' then
    raise exception 'applicant is not export-ready'
      using errcode = 'P0003';
  end if;

  -- Ticket T11: required-document gate — checked before any claim is
  -- taken. A workflow already sitting in export_ready from before this
  -- gate existed (or reached there through any future bypass) can never
  -- acquire an export claim while a required document remains unverified.
  if not public.applicant_required_documents_verified(p_applicant_id) then
    raise exception 'required documents are not all verified for %', p_applicant_id
      using errcode = 'P0006';
  end if;

  select l.* into v_current
  from public.zvoove_links l
  where l.applicant_id = p_applicant_id
  for update;

  if not found then
    raise exception 'zvoove link not found for applicant %', p_applicant_id
      using errcode = 'P0002';
  end if;

  if not (
    v_current.export_claim_token is null
    or v_current.export_claimed_at < now() - public.zvoove_export_claim_staleness_threshold()
  ) then
    -- A live, non-stale claim is already held by someone else — a
    -- routine, expected concurrency outcome, not a failure. Zero rows
    -- returned, no exception, no attempt row created, nothing finalized.
    return;
  end if;

  v_had_previous_claim := v_current.export_claim_token is not null;
  v_previous_claim_token := v_current.export_claim_token;

  update public.zvoove_links l
  set export_claim_token = gen_random_uuid(), export_claimed_at = now()
  where l.applicant_id = p_applicant_id
  returning l.* into v_link;

  if v_had_previous_claim then
    update public.applicant_zvoove_export_attempts att
    set status = 'failed', error_code = 'claim_abandoned', resolved_at = now()
    where att.applicant_id = p_applicant_id
      and att.claim_token = v_previous_claim_token
      and att.status = 'pending'
    returning att.id into v_abandoned_attempt_id;

    if not found then
      raise exception 'stale export claim % for applicant % had no matching pending export attempt to abandon',
        v_previous_claim_token, p_applicant_id
        using errcode = 'P0005';
    end if;
  end if;

  insert into public.applicant_zvoove_export_attempts (
    applicant_id, personalnummer, resolved_resource_type, resolved_zvoove_resource_id,
    initiated_by, claim_token, status
  ) values (
    v_link.applicant_id, v_link.personalnummer, v_link.resource_type, v_link.zvoove_resource_id,
    p_office_user_id, v_link.export_claim_token, 'pending'
  )
  returning id into v_attempt_id;

  return query
  select v_link.export_claim_token, v_attempt_id, v_link.applicant_id, v_link.personalnummer,
    v_link.resource_type, v_link.zvoove_resource_id, v_link.zvoove_office_id, v_link.branch,
    v_link.personalnummer_source;
end;
$$;

revoke all on function public.zvoove_export_acquire_claim(uuid, public.branch_enum, uuid) from public;
revoke all on function public.zvoove_export_acquire_claim(uuid, public.branch_enum, uuid) from anon;
revoke all on function public.zvoove_export_acquire_claim(uuid, public.branch_enum, uuid) from authenticated;
grant execute on function public.zvoove_export_acquire_claim(uuid, public.branch_enum, uuid) to service_role;
