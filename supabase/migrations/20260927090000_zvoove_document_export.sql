-- Ticket T11: extends the single "An zvoove übertragen" Office action to
-- also export applicant documents to Zvoove (candidate Kontakt upload or
-- direct employee file upload), alongside the existing structured-data
-- export. Purely additive: no existing table, column, row, or function
-- signature is removed; every function below is CREATE OR REPLACE against
-- an unchanged signature (grants are preserved automatically — same
-- reasoning as 20260924090000_zvoove_export_workflow_transition.sql's own
-- header) except the two brand-new objects (the document-exports table and
-- its recording RPC).
--
-- Required-document gate (architecture-locked): a document type is
-- "required" per applicant_document_requirements.is_required. An applicant
-- is only ever considered to have satisfied its required documents when
-- every required requirement has a CURRENT (non-superseded) document row
-- with status = 'verified' — missing, pending_upload, uploaded, and
-- rejected all block. This is enforced at two RPC boundaries, both using
-- the same single predicate function so the rule can never drift between
-- them:
--   1. office_transition_applicant_workflow, only when transitioning INTO
--      'export_ready' — closes the real production gap that let an
--      applicant (Jasin, resource 100007136) reach export_ready with a
--      rejected identity_document.
--   2. zvoove_export_acquire_claim — the actual Zvoove-write boundary;
--      even if (1) were ever bypassed by some future code path, no export
--      claim (and therefore no structured PUT, no Kontakt, no document
--      upload) can ever be acquired for an applicant with an unverified
--      required document.

-- =========================================================================
-- 1) applicant_required_documents_verified — shared read-only predicate.
-- =========================================================================
create function public.applicant_required_documents_verified(p_applicant_id uuid)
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
      and (d.id is null or d.status <> 'verified')
  );
$$;

revoke all on function public.applicant_required_documents_verified(uuid) from public;
revoke all on function public.applicant_required_documents_verified(uuid) from anon;
revoke all on function public.applicant_required_documents_verified(uuid) from authenticated;
-- Called from inside the two SECURITY DEFINER functions below (which run
-- as this function's owner regardless of this grant) — granted to
-- service_role too so it stays directly callable for diagnostics/tests,
-- matching this project's own convention of granting execute on every
-- read-only helper to service_role even when not strictly required
-- internally.
grant execute on function public.applicant_required_documents_verified(uuid) to service_role;

-- =========================================================================
-- 2) office_transition_applicant_workflow — add the required-document gate
--    to the export_ready transition specifically. Every other behavior
--    (branch check, applicant-status check, allowed-transition matrix,
--    missing_info_requested reason handling) is byte-for-byte unchanged
--    from the current, deployed definition
--    (supabase/migrations/20260908091500_branch_standort_rpc_enforcement.sql).
-- =========================================================================
create or replace function public.office_transition_applicant_workflow(
  p_applicant_id uuid,
  p_target_status text,
  p_office_user_id uuid,
  p_clarification_reason text default null,
  p_office_branch public.branch_enum default null
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_applicant_status public.applicant_status_enum;
  v_current public.office_workflow_status_enum;
  v_target public.office_workflow_status_enum;
  v_allowed boolean;
  v_trimmed_reason text;
begin
  if p_office_branch is null then
    raise exception 'office branch is required' using errcode = 'P0004';
  end if;

  if p_target_status not in ('missing_info_requested', 'supplied', 'export_ready') then
    raise exception 'invalid target workflow status' using errcode = 'P0004';
  end if;
  v_target := p_target_status::public.office_workflow_status_enum;

  select a.status into v_applicant_status
  from public.applicants a
  join public.applicant_profiles p on p.applicant_id = a.id
  where a.id = p_applicant_id
    and p.branch = p_office_branch;

  if not found then
    raise exception 'applicant not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  if v_applicant_status <> 'submitted' then
    raise exception 'applicant is not in an active review state'
      using errcode = 'P0003';
  end if;

  select status into v_current
  from public.applicant_office_workflow
  where applicant_id = p_applicant_id
  for update;

  if not found then
    raise exception 'workflow not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  v_allowed :=
    (v_current = 'new' and v_target = 'missing_info_requested')
    or (v_current = 'new' and v_target = 'export_ready')
    or (v_current = 'missing_info_requested' and v_target = 'supplied')
    or (v_current = 'supplied' and v_target = 'missing_info_requested')
    or (v_current = 'supplied' and v_target = 'export_ready');

  if not v_allowed then
    raise exception 'transition from % to % is not allowed', v_current, v_target
      using errcode = 'P0003';
  end if;

  -- Ticket T11: required-document gate, export_ready only.
  if v_target = 'export_ready' and not public.applicant_required_documents_verified(p_applicant_id) then
    raise exception 'required documents are not all verified for %', p_applicant_id
      using errcode = 'P0006';
  end if;

  if v_target = 'missing_info_requested' then
    v_trimmed_reason := btrim(p_clarification_reason);
    if v_trimmed_reason is null or v_trimmed_reason = '' then
      raise exception 'clarification reason is required'
        using errcode = 'P0004';
    end if;
    if char_length(v_trimmed_reason) > 2000 then
      raise exception 'clarification reason is too long'
        using errcode = 'P0004';
    end if;

    update public.applicant_office_workflow
    set status = v_target, last_changed_by = p_office_user_id, clarification_reason = v_trimmed_reason
    where applicant_id = p_applicant_id;
  else
    v_trimmed_reason := null;

    update public.applicant_office_workflow
    set status = v_target, last_changed_by = p_office_user_id
    where applicant_id = p_applicant_id;
  end if;

  insert into public.applicant_workflow_events (applicant_id, from_status, to_status, changed_by, reason)
  values (p_applicant_id, v_current, v_target, p_office_user_id, v_trimmed_reason);

  return p_applicant_id;
end;
$$;

-- =========================================================================
-- 3) zvoove_export_acquire_claim — add the same required-document gate as
--    a precondition, before any claim is ever taken (so no Zvoove write of
--    any kind — structured PUT, Kontakt, document upload — can ever begin
--    for an applicant with an unverified required document, regardless of
--    whatever workflow status it currently carries). Every other behavior
--    is byte-for-byte unchanged from
--    supabase/migrations/20260923090000_zvoove_export_foundation.sql.
-- =========================================================================
create or replace function public.zvoove_export_acquire_claim(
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
  branch public.branch_enum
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
    v_link.resource_type, v_link.zvoove_resource_id, v_link.zvoove_office_id, v_link.branch;
end;
$$;

-- =========================================================================
-- 4) applicant_zvoove_export_attempts.status — widen to add
--    'partial_success' (structured phase succeeded, but at least one
--    eligible document failed or needs manual reconciliation). The
--    constraint is the unnamed inline CHECK Postgres auto-named
--    applicant_zvoove_export_attempts_status_check when the column was
--    first declared (supabase/migrations/20260923090000_zvoove_export_foundation.sql)
--    — dropped and recreated under that exact, verified name. All
--    existing rows keep their current status values; every one of them
--    is still a member of the widened set.
-- =========================================================================
alter table public.applicant_zvoove_export_attempts
  drop constraint applicant_zvoove_export_attempts_status_check;
alter table public.applicant_zvoove_export_attempts
  add constraint applicant_zvoove_export_attempts_status_check
  check (status in ('pending', 'success', 'already_current', 'verification_failed', 'failed', 'partial_success'));

-- =========================================================================
-- 5) zvoove_export_finalize_attempt — accept 'partial_success' as a valid
--    terminal status. Deliberately NOT added to the `p_status in
--    ('success', 'already_current')` exported-transition check further
--    down in this same function body — a partial_success (or any other
--    non-success outcome) must never move the workflow to 'exported'.
--    Every other behavior is byte-for-byte unchanged from
--    supabase/migrations/20260924090000_zvoove_export_workflow_transition.sql.
-- =========================================================================
create or replace function public.zvoove_export_finalize_attempt(
  p_claim_token uuid,
  p_status text,
  p_error_code text default null,
  p_attempted_fields text[] default '{}',
  p_resolved_resource_type text default null,
  p_resolved_resource_id text default null
)
returns table (
  id uuid,
  applicant_id uuid,
  status text,
  resolved_at timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_link public.zvoove_links;
  v_attempt_id uuid;
  v_resolved_at timestamptz;
  v_initiated_by uuid;
begin
  if p_claim_token is null then
    raise exception 'p_claim_token is required' using errcode = 'P0004';
  end if;

  if p_status not in ('success', 'already_current', 'verification_failed', 'failed', 'partial_success') then
    raise exception 'invalid finalize status: %', p_status using errcode = 'P0004';
  end if;

  if p_resolved_resource_type is not null and p_resolved_resource_type not in ('candidate', 'employee') then
    raise exception 'resolved_resource_type must be candidate or employee' using errcode = 'P0004';
  end if;

  update public.zvoove_links l
  set export_claim_token = null, export_claimed_at = null
  where l.export_claim_token = p_claim_token
  returning l.* into v_link;

  if not found then
    raise exception 'export claim not found or already finalized' using errcode = 'P0002';
  end if;

  update public.applicant_zvoove_export_attempts att
  set
    status = p_status,
    error_code = p_error_code,
    attempted_fields = p_attempted_fields,
    resolved_resource_type = coalesce(p_resolved_resource_type, att.resolved_resource_type),
    resolved_zvoove_resource_id = coalesce(p_resolved_resource_id, att.resolved_zvoove_resource_id),
    resolved_at = now()
  where att.applicant_id = v_link.applicant_id
    and att.claim_token = p_claim_token
    and att.status = 'pending'
  returning att.id, att.resolved_at, att.initiated_by into v_attempt_id, v_resolved_at, v_initiated_by;

  if not found then
    raise exception 'pending export attempt not found for this claim' using errcode = 'P0002';
  end if;

  -- Only a fully-confirmed business outcome (structured success/
  -- already_current, AND — per this ticket's own orchestration contract —
  -- the caller only ever passes 'success'/'already_current' when every
  -- eligible document also settled at 'success', never otherwise)
  -- completes the applicant's export. partial_success, verification_failed
  -- and failed never reach this branch — the workflow stays exactly where
  -- it was, exportable again on a future retry.
  if p_status in ('success', 'already_current') then
    update public.applicant_office_workflow w
    set status = 'exported', last_changed_by = v_initiated_by
    where w.applicant_id = v_link.applicant_id
      and w.status = 'export_ready';

    if found then
      insert into public.applicant_workflow_events (applicant_id, from_status, to_status, changed_by, reason)
      values (v_link.applicant_id, 'export_ready', 'exported', v_initiated_by, null);
    end if;
  end if;

  return query select v_attempt_id, v_link.applicant_id, p_status, v_resolved_at;
end;
$$;

-- =========================================================================
-- 6) applicant_zvoove_document_exports — durable per-document export audit
--    (new table). One row per settled document-export attempt (this
--    ticket's orchestration is fully synchronous — upload and its
--    checksum verification complete within the same request that started
--    them — so a row is only ever inserted once its outcome is already
--    known; 'pending' remains in the status vocabulary for schema
--    completeness/future async use, but no code path in this ticket
--    inserts one).
--
--    Idempotency key (architecture-locked, review round 2): applicant_
--    document_id + sha256_checksum + resolved_resource_type +
--    resolved_resource_id + document_route together identify "this exact
--    document version, exported to this exact resolved Zvoove target, via
--    this exact logical route" — strictly narrower than document identity
--    alone, so a stale success recorded against a since-superseded
--    resolved identity can never suppress a needed future export against a
--    different one. document_route holds the Kontakt type code (AE/IS/GB/
--    PA) for a candidate-resolved row, or the PP document_type itself for
--    an employee-resolved row (employees have no Kontakt concept — see
--    this ticket's own architecture note on why a single normalized text
--    column, not a candidate-only kontakt_type NOT NULL column, is used
--    here).
--
--    zvoove_kontakt_id is populated only for candidate-resolved rows and
--    stays null for every employee-resolved row — enforced by the check
--    constraint below, not by a separate subtype table, matching this
--    ticket's own "additive, minimal schema change" mandate.
--
--    Retention (pre-commit review correction): both foreign keys below
--    are ON DELETE RESTRICT, not CASCADE. This table is durable evidence
--    of what was actually sent to Zvoove — a materially more sensitive
--    compliance record than its sibling applicant_zvoove_export_attempts
--    (T9.1), which does cascade from applicants.id. Empirically verified
--    against a live Postgres instance that RESTRICT on only one of the
--    two FKs is NOT sufficient: when both applicant_documents and
--    applicant_zvoove_export_attempts are reachable by cascade from the
--    same applicants-row deletion, Postgres resolves the
--    export_attempt_id CASCADE first and deletes this row before a
--    RESTRICT on applicant_document_id alone is ever checked — silently
--    losing the evidence exactly as if neither FK were protective at
--    all. Only making BOTH foreign keys RESTRICT actually blocks the
--    deletion (confirmed by direct reproduction against a scratch table
--    set: multi-path cascades converging on one child row bypass a lone
--    RESTRICT leg). This mirrors the existing, deliberate precedent set
--    by zvoove_inbound_candidates.applicant_id (NO ACTION — blocks
--    applicant deletion unless nulled first) rather than the more
--    permissive precedent set by applicant_zvoove_export_attempts
--    itself. In current code no application code path ever deletes an
--    individual applicant_documents row or an individual
--    applicant_zvoove_export_attempts row independent of the whole
--    applicant (confirmed by inspection — documents are only ever
--    superseded, never deleted), so this changes no existing behavior
--    today; it only takes effect if a future applicant-deletion feature
--    is ever added, at which point it correctly forces a human decision
--    about retained Zvoove-export evidence instead of silently
--    discarding it.
-- =========================================================================
create table public.applicant_zvoove_document_exports (
  id uuid primary key default gen_random_uuid(),
  export_attempt_id uuid not null
    references public.applicant_zvoove_export_attempts (id) on delete restrict,
  applicant_document_id uuid not null
    references public.applicant_documents (id) on delete restrict,
  sha256_checksum text not null
    check (sha256_checksum ~ '^[0-9a-f]{64}$'),
  resolved_resource_type text not null
    check (resolved_resource_type in ('candidate', 'employee')),
  resolved_resource_id text not null,
  document_route text not null
    check (length(btrim(document_route)) > 0),
  zvoove_kontakt_id integer,
  zvoove_contact_id integer,
  zvoove_contact_db_id integer,
  status text not null
    check (status in ('pending', 'success', 'failed', 'reconciliation_required')),
  error_code text,
  created_at timestamptz not null default now(),
  resolved_at timestamptz,
  constraint applicant_zvoove_document_exports_kontakt_only_for_candidate
    check (resolved_resource_type = 'candidate' or zvoove_kontakt_id is null)
);

-- At most one SETTLED (success/reconciliation_required) row per exact
-- (document version, resolved target, route). 'failed'/'pending' rows are
-- never blocked by this index — a clean failure must always allow a fresh
-- retry row for the same key; once a key reaches 'success' or
-- 'reconciliation_required', no further row may ever be inserted for it —
-- the only way past 'reconciliation_required' is a deliberate manual
-- reconciliation UPDATE, never a fresh automatic insert.
create unique index applicant_zvoove_document_exports_settled_identity_key
  on public.applicant_zvoove_document_exports
    (applicant_document_id, sha256_checksum, resolved_resource_type, resolved_resource_id, document_route)
  where status in ('success', 'reconciliation_required');

create index idx_applicant_zvoove_document_exports_attempt_id
  on public.applicant_zvoove_document_exports (export_attempt_id);
create index idx_applicant_zvoove_document_exports_document_id
  on public.applicant_zvoove_document_exports (applicant_document_id);

alter table public.applicant_zvoove_document_exports enable row level security;

-- Same posture as applicant_zvoove_export_attempts: no INSERT/UPDATE/
-- DELETE grant to anything — every write happens exclusively through
-- zvoove_export_record_document_result below. SELECT is granted so
-- service_role's own direct reads (idempotency-skip checks from the
-- orchestrator, integration tests) can query it directly, matching the
-- parent table's own grant convention exactly.
grant select (
  id, export_attempt_id, applicant_document_id, sha256_checksum, resolved_resource_type,
  resolved_resource_id, document_route, zvoove_kontakt_id, zvoove_contact_id, zvoove_contact_db_id,
  status, error_code, created_at, resolved_at
) on public.applicant_zvoove_document_exports to service_role;

-- =========================================================================
-- 7) zvoove_export_record_document_result — the single entry point for
--    recording one document's export outcome. Fenced by claim_token
--    exactly like zvoove_export_reconcile_link_resource: the caller must
--    supply the export_claim_token currently held for this applicant AND
--    that claim's own pending applicant_zvoove_export_attempts row (not
--    yet finalized) — a stale, superseded, fabricated, or
--    already-finalized token matches zero rows and is rejected with
--    P0002. Deliberately does not itself touch the claim's lifecycle or
--    the parent attempt's own status — finalize (unchanged) always
--    happens separately, once, after every document this attempt will
--    ever touch has already been recorded.
-- =========================================================================
create function public.zvoove_export_record_document_result(
  p_claim_token uuid,
  p_applicant_id uuid,
  p_applicant_document_id uuid,
  p_sha256_checksum text,
  p_resolved_resource_type text,
  p_resolved_resource_id text,
  p_document_route text,
  p_status text,
  p_error_code text default null,
  p_zvoove_kontakt_id integer default null,
  p_zvoove_contact_id integer default null,
  p_zvoove_contact_db_id integer default null
)
returns table (
  id uuid,
  status text,
  created_at timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_attempt_id uuid;
  v_new_id uuid;
  v_new_status text;
  v_new_created_at timestamptz;
begin
  if p_claim_token is null or p_applicant_id is null or p_applicant_document_id is null then
    raise exception 'p_claim_token, p_applicant_id and p_applicant_document_id are required'
      using errcode = 'P0004';
  end if;

  if p_status not in ('success', 'failed', 'reconciliation_required') then
    raise exception 'invalid document export status: %', p_status using errcode = 'P0004';
  end if;

  if p_resolved_resource_type not in ('candidate', 'employee') then
    raise exception 'resolved_resource_type must be candidate or employee' using errcode = 'P0004';
  end if;

  if p_sha256_checksum !~ '^[0-9a-f]{64}$' then
    raise exception 'sha256_checksum must be a 64-character lowercase hex digest' using errcode = 'P0004';
  end if;

  select att.id into v_attempt_id
  from public.applicant_zvoove_export_attempts att
  join public.zvoove_links l on l.applicant_id = att.applicant_id
  where att.applicant_id = p_applicant_id
    and att.claim_token = p_claim_token
    and att.status = 'pending'
    and l.export_claim_token = p_claim_token
  for update of att;

  if not found then
    raise exception 'export claim not found, already finalized, or does not match applicant'
      using errcode = 'P0002';
  end if;

  if not exists (
    select 1 from public.applicant_documents d
    where d.id = p_applicant_document_id and d.applicant_id = p_applicant_id
  ) then
    raise exception 'document not found for applicant' using errcode = 'P0002';
  end if;

  insert into public.applicant_zvoove_document_exports (
    export_attempt_id, applicant_document_id, sha256_checksum,
    resolved_resource_type, resolved_resource_id, document_route,
    zvoove_kontakt_id, zvoove_contact_id, zvoove_contact_db_id,
    status, error_code, resolved_at
  ) values (
    v_attempt_id, p_applicant_document_id, p_sha256_checksum,
    p_resolved_resource_type, p_resolved_resource_id, p_document_route,
    p_zvoove_kontakt_id, p_zvoove_contact_id, p_zvoove_contact_db_id,
    p_status, p_error_code, now()
  )
  returning applicant_zvoove_document_exports.id, applicant_zvoove_document_exports.status, applicant_zvoove_document_exports.resolved_at
  into v_new_id, v_new_status, v_new_created_at;

  return query select v_new_id, v_new_status, v_new_created_at;
end;
$$;

revoke all on function public.zvoove_export_record_document_result(
  uuid, uuid, uuid, text, text, text, text, text, text, integer, integer, integer
) from public;
revoke all on function public.zvoove_export_record_document_result(
  uuid, uuid, uuid, text, text, text, text, text, text, integer, integer, integer
) from anon;
revoke all on function public.zvoove_export_record_document_result(
  uuid, uuid, uuid, text, text, text, text, text, text, integer, integer, integer
) from authenticated;
grant execute on function public.zvoove_export_record_document_result(
  uuid, uuid, uuid, text, text, text, text, text, text, integer, integer, integer
) to service_role;
