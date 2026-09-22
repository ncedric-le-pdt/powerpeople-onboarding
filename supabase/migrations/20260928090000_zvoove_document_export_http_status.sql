-- =========================================================================
-- Ticket T11.2 — observability only: preserve the numeric HTTP status
-- associated with a failed/reconciliation_required document-export
-- outcome, alongside the existing sanitized error_code. Purely additive:
-- no existing column, constraint, grant, or behavior is removed or
-- weakened; historical rows are untouched and naturally read back as
-- NULL for the new column. Does not change HTTP classification,
-- reconciliation semantics, request bodies, routing, or workflow.
-- =========================================================================

-- 1) New nullable column. NULL is the default/expected value for every
--    non-HTTP failure (timeout, network_error, configuration_error) and
--    for every historical row recorded before this ticket.
alter table public.applicant_zvoove_document_exports
  add column error_http_status integer;

-- 2) When present, a genuine HTTP status is always in 100-599 — this
--    can only ever be a caller bug otherwise, never a real Zvoove
--    response, so it is rejected outright rather than silently stored.
alter table public.applicant_zvoove_document_exports
  add constraint applicant_zvoove_document_exports_error_http_status_range
    check (error_http_status is null or (error_http_status between 100 and 599));

-- 3) A successfully-recorded document export must never carry a
--    diagnostic error field — error_code (existing, T11.1) or
--    error_http_status (new, T11.2) exist only to explain an unresolved
--    failed/reconciliation_required outcome. This is a genuine
--    strengthening of an invariant error_code already had in practice
--    (every application code path only ever passes it on a non-success
--    outcome) but had never had enforced at the database level.
alter table public.applicant_zvoove_document_exports
  add constraint applicant_zvoove_document_exports_success_has_no_error
    check (status <> 'success' or (error_code is null and error_http_status is null));

-- 4) Extend the existing read grant to cover the new column, matching
--    the exact same select-list convention as every other column here.
grant select (
  id, export_attempt_id, applicant_document_id, sha256_checksum, resolved_resource_type,
  resolved_resource_id, document_route, zvoove_kontakt_id, zvoove_contact_id, zvoove_contact_db_id,
  status, error_code, error_http_status, created_at, resolved_at
) on public.applicant_zvoove_document_exports to service_role;

-- =========================================================================
-- 5) zvoove_export_record_document_result — widened to accept and
--    persist p_error_http_status. Adding a new parameter changes the
--    function's argument-type signature, so CREATE OR REPLACE cannot be
--    used to update the existing 12-argument function in place (Postgres
--    would instead create a second, overloaded function alongside it) —
--    the old signature is dropped explicitly first so exactly one
--    definition exists afterward. Every other validation, the claim-
--    token/pending-attempt fencing, the explicit search_path, and the
--    revoke/grant posture are preserved unchanged; only the two new
--    invariant checks (success-carries-no-error, http-status-range) and
--    the new column in the insert are added.
-- =========================================================================
drop function if exists public.zvoove_export_record_document_result(
  uuid, uuid, uuid, text, text, text, text, text, text, integer, integer, integer
);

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
  p_error_http_status integer default null,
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

  -- Ticket T11.2 — a success row must never carry a diagnostic error
  -- field. Checked explicitly here (with the same clear P0004 style as
  -- every other validation in this function) in addition to the table's
  -- own identical CHECK constraint added by this ticket's migration —
  -- the same dual-layer (friendly RPC exception + defensive table
  -- constraint) discipline this function already applies to
  -- p_sha256_checksum above.
  if p_status = 'success' and (p_error_code is not null or p_error_http_status is not null) then
    raise exception 'success rows must not carry error_code or error_http_status' using errcode = 'P0004';
  end if;

  -- Ticket T11.2 — a genuine HTTP status, when present, is always
  -- 100-599; anything outside that range can only be a caller bug.
  if p_error_http_status is not null and (p_error_http_status < 100 or p_error_http_status > 599) then
    raise exception 'error_http_status must be between 100 and 599' using errcode = 'P0004';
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
    status, error_code, error_http_status, resolved_at
  ) values (
    v_attempt_id, p_applicant_document_id, p_sha256_checksum,
    p_resolved_resource_type, p_resolved_resource_id, p_document_route,
    p_zvoove_kontakt_id, p_zvoove_contact_id, p_zvoove_contact_db_id,
    p_status, p_error_code, p_error_http_status, now()
  )
  returning applicant_zvoove_document_exports.id, applicant_zvoove_document_exports.status, applicant_zvoove_document_exports.resolved_at
  into v_new_id, v_new_status, v_new_created_at;

  return query select v_new_id, v_new_status, v_new_created_at;
end;
$$;

revoke all on function public.zvoove_export_record_document_result(
  uuid, uuid, uuid, text, text, text, text, text, text, integer, integer, integer, integer
) from public;
revoke all on function public.zvoove_export_record_document_result(
  uuid, uuid, uuid, text, text, text, text, text, text, integer, integer, integer, integer
) from anon;
revoke all on function public.zvoove_export_record_document_result(
  uuid, uuid, uuid, text, text, text, text, text, text, integer, integer, integer, integer
) from authenticated;
grant execute on function public.zvoove_export_record_document_result(
  uuid, uuid, uuid, text, text, text, text, text, text, integer, integer, integer, integer
) to service_role;
