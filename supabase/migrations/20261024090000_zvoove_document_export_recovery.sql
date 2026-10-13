-- Zvoove document export — failure diagnostics and evidence-based recovery
-- of a 'reconciliation_required' document.
--
-- Background. A document whose upload ended in an uncertain outcome (for
-- example an HTTP 500 from Zvoove) is recorded 'reconciliation_required'
-- and, by design, never re-sent automatically: the write may have landed
-- and a blind retry could create a duplicate file. The only way out was
-- zvoove_resolve_document_export_reconciliation, a free-text-only manual
-- UPDATE that no application code can call safely (no branch check, no
-- evidence about the remote file). This migration adds:
--
--   1. Three nullable columns on applicant_zvoove_document_exports:
--        failure_stage          where the outcome arose (fixed vocabulary)
--        file_size_bytes        size of the document that was sent
--        reconciliation_outcome how a recovery settled the row
--      Purely additive; existing rows are unaffected.
--
--   2. zvoove_export_record_document_result — same function, two new
--      optional trailing parameters (failure stage, file size).
--
--   3. zvoove_resolve_document_export_by_evidence — the guarded recovery:
--        adopted_existing  the application found a byte-identical copy in
--                          Zvoove: the uncertain row becomes 'failed'
--                          (history kept) and a NEW 'success' row records
--                          the file.
--        attested_absent   an Office user attests that the file does NOT
--                          exist in Zvoove (they checked, or obtained a
--                          confirmation from someone with Zvoove access):
--                          the uncertain row becomes 'failed' (retryable).
--                          The system itself never concludes absence — the
--                          Zvoove file list is not proven to be complete —
--                          so this outcome records a human attestation
--                          (user, time, reason), not a measurement.
--      Every decision is fenced by the caller's own documents_only export
--      claim, the Office user's branch, and the current Zvoove target.
--
--   4. The older zvoove_resolve_document_export_reconciliation is
--      DISABLED: it had no branch check, no minimum age and no evidence
--      requirement. It now raises, and service_role can no longer execute
--      it.

-- ---------------------------------------------------------------------
-- 1) Columns
-- ---------------------------------------------------------------------
alter table public.applicant_zvoove_document_exports
  add column failure_stage text,
  add column file_size_bytes integer,
  add column reconciliation_outcome text;

alter table public.applicant_zvoove_document_exports
  add constraint applicant_zvoove_document_exports_failure_stage_check
    check (
      failure_stage is null
      or failure_stage in ('precheck', 'contact_lookup', 'contact_create', 'file_listing', 'file_upload', 'file_readback')
    ),
  add constraint applicant_zvoove_document_exports_file_size_check
    check (file_size_bytes is null or file_size_bytes >= 0),
  add constraint applicant_zvoove_document_exports_success_has_no_stage
    check (status <> 'success' or failure_stage is null),
  add constraint applicant_zvoove_document_exports_reconciliation_outcome_check
    check (
      reconciliation_outcome is null
      or (reconciliation_outcome in ('attested_absent', 'adopted_existing') and reconciliation_resolved_at is not null)
    );

grant select (failure_stage, file_size_bytes, reconciliation_outcome)
  on public.applicant_zvoove_document_exports to service_role;

-- ---------------------------------------------------------------------
-- 2) zvoove_export_record_document_result — + failure stage, file size
-- ---------------------------------------------------------------------
drop function if exists public.zvoove_export_record_document_result(
  uuid, uuid, uuid, text, text, text, text, text, text, integer, integer, integer, integer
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
  p_zvoove_contact_db_id integer default null,
  p_failure_stage text default null,
  p_file_size_bytes integer default null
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

  if p_status = 'success' and (p_error_code is not null or p_error_http_status is not null or p_failure_stage is not null) then
    raise exception 'success rows must not carry error_code, error_http_status or failure_stage' using errcode = 'P0004';
  end if;

  if p_error_http_status is not null and (p_error_http_status < 100 or p_error_http_status > 599) then
    raise exception 'error_http_status must be between 100 and 599' using errcode = 'P0004';
  end if;

  if p_failure_stage is not null
     and p_failure_stage not in ('precheck', 'contact_lookup', 'contact_create', 'file_listing', 'file_upload', 'file_readback') then
    raise exception 'invalid failure_stage: %', p_failure_stage using errcode = 'P0004';
  end if;

  if p_file_size_bytes is not null and p_file_size_bytes < 0 then
    raise exception 'file_size_bytes must not be negative' using errcode = 'P0004';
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
    status, error_code, error_http_status, failure_stage, file_size_bytes, resolved_at
  ) values (
    v_attempt_id, p_applicant_document_id, p_sha256_checksum,
    p_resolved_resource_type, p_resolved_resource_id, p_document_route,
    p_zvoove_kontakt_id, p_zvoove_contact_id, p_zvoove_contact_db_id,
    p_status, p_error_code, p_error_http_status, p_failure_stage, p_file_size_bytes, now()
  )
  returning applicant_zvoove_document_exports.id, applicant_zvoove_document_exports.status, applicant_zvoove_document_exports.resolved_at
  into v_new_id, v_new_status, v_new_created_at;

  return query select v_new_id, v_new_status, v_new_created_at;
end;
$$;

revoke all on function public.zvoove_export_record_document_result(
  uuid, uuid, uuid, text, text, text, text, text, text, integer, integer, integer, integer, text, integer
) from public;
revoke all on function public.zvoove_export_record_document_result(
  uuid, uuid, uuid, text, text, text, text, text, text, integer, integer, integer, integer, text, integer
) from anon;
revoke all on function public.zvoove_export_record_document_result(
  uuid, uuid, uuid, text, text, text, text, text, text, integer, integer, integer, integer, text, integer
) from authenticated;
grant execute on function public.zvoove_export_record_document_result(
  uuid, uuid, uuid, text, text, text, text, text, text, integer, integer, integer, integer, text, integer
) to service_role;

-- ---------------------------------------------------------------------
-- 3) zvoove_resolve_document_export_by_evidence
--
-- Guards, in order (every failure raises and changes nothing):
--   1. inputs present and well-formed; note non-blank, <= 1000 chars;
--      outcome 'adopted_existing' needs both file identifiers,
--      'attested_absent' forbids them (P0004);
--   2. the caller's own pending documents_only export claim (token +
--      applicant + initiated_by = p_resolved_by); anything else, including
--      a stale or foreign claim, is P0002;
--   3. p_resolved_by is an Office user whose branch equals the applicant's
--      branch (P0002 — same error as a missing row, no existence oracle);
--   4. the target is the applicant's CURRENT Zvoove link (P0003);
--   5. the exact uncertain row exists and is still
--      'reconciliation_required' (P0003);
--   6. attested_absent only: the row references no remote file, and is at
--      least 10 minutes old — the Zvoove contract documents no
--      read-after-write guarantee, so even an attestation is not accepted
--      for a fresh uncertain write (file named: P0003, too recent: P0006);
--   7. adopted_existing only: if the row already names a file, the
--      supplied identifiers must be that file (P0003).
-- ---------------------------------------------------------------------
create function public.zvoove_resolve_document_export_by_evidence(
  p_claim_token uuid,
  p_applicant_id uuid,
  p_applicant_document_id uuid,
  p_sha256_checksum text,
  p_resolved_resource_type text,
  p_resolved_resource_id text,
  p_document_route text,
  p_resolved_by uuid,
  p_outcome text,
  p_note text,
  p_zvoove_kontakt_id integer default null,
  p_zvoove_contact_id integer default null,
  p_zvoove_contact_db_id integer default null
)
returns table (
  resolution text,
  document_export_id uuid
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_note text;
  v_attempt_id uuid;
  v_row public.applicant_zvoove_document_exports%rowtype;
  v_new_id uuid;
begin
  if p_claim_token is null or p_applicant_id is null or p_applicant_document_id is null
     or p_resolved_by is null or p_outcome is null or p_note is null
     or p_resolved_resource_type is null or p_resolved_resource_id is null or p_document_route is null then
    raise exception 'all identifying parameters and a note are required' using errcode = 'P0004';
  end if;

  if p_outcome not in ('attested_absent', 'adopted_existing') then
    raise exception 'invalid resolution outcome: %', p_outcome using errcode = 'P0004';
  end if;

  if p_resolved_resource_type not in ('candidate', 'employee') then
    raise exception 'resolved_resource_type must be candidate or employee' using errcode = 'P0004';
  end if;

  if p_sha256_checksum is null or p_sha256_checksum !~ '^[0-9a-f]{64}$' then
    raise exception 'sha256_checksum must be a 64-character lowercase hex digest' using errcode = 'P0004';
  end if;

  v_note := btrim(p_note);
  if v_note = '' then
    raise exception 'resolution note must not be blank' using errcode = 'P0004';
  end if;
  if char_length(v_note) > 1000 then
    raise exception 'resolution note is too long' using errcode = 'P0004';
  end if;

  if p_outcome = 'adopted_existing' and (p_zvoove_contact_id is null or p_zvoove_contact_db_id is null) then
    raise exception 'adopting an existing file needs its identifiers' using errcode = 'P0004';
  end if;
  if p_outcome = 'attested_absent'
     and (p_zvoove_contact_id is not null or p_zvoove_contact_db_id is not null or p_zvoove_kontakt_id is not null) then
    raise exception 'an absence attestation must not carry file identifiers' using errcode = 'P0004';
  end if;
  if p_resolved_resource_type = 'employee' and p_zvoove_kontakt_id is not null then
    raise exception 'employees have no Kontakt' using errcode = 'P0004';
  end if;

  -- 2) the caller's own documents_only claim
  select att.id into v_attempt_id
  from public.applicant_zvoove_export_attempts att
  join public.zvoove_links l on l.applicant_id = att.applicant_id
  where att.applicant_id = p_applicant_id
    and att.claim_token = p_claim_token
    and att.status = 'pending'
    and att.scope = 'documents_only'
    and att.initiated_by = p_resolved_by
    and l.export_claim_token = p_claim_token
  for update of att;

  if not found then
    raise exception 'export claim not found, already finalized, or not held by this user'
      using errcode = 'P0002';
  end if;

  -- 3) Office user in the applicant's branch
  if not exists (
    select 1
    from public.office_users u
    join public.applicant_profiles p on p.applicant_id = p_applicant_id and p.branch = u.branch
    where u.id = p_resolved_by
  ) then
    raise exception 'applicant not found for %', p_applicant_id using errcode = 'P0002';
  end if;

  -- 4) the applicant's current target
  if not exists (
    select 1 from public.zvoove_links l
    where l.applicant_id = p_applicant_id
      and l.resource_type = p_resolved_resource_type
      and l.zvoove_resource_id = p_resolved_resource_id
  ) then
    raise exception 'target is not the applicant''s current Zvoove link' using errcode = 'P0003';
  end if;

  -- 5) the exact uncertain row
  select e.* into v_row
  from public.applicant_zvoove_document_exports e
  join public.applicant_documents d on d.id = e.applicant_document_id and d.applicant_id = p_applicant_id
  where e.applicant_document_id = p_applicant_document_id
    and e.sha256_checksum = p_sha256_checksum
    and e.resolved_resource_type = p_resolved_resource_type
    and e.resolved_resource_id = p_resolved_resource_id
    and e.document_route = p_document_route
    and e.status = 'reconciliation_required'
  for update of e;

  if not found then
    raise exception 'document export is not awaiting reconciliation' using errcode = 'P0003';
  end if;

  if p_outcome = 'attested_absent' then
    -- 6)
    if v_row.zvoove_contact_id is not null or v_row.zvoove_contact_db_id is not null then
      raise exception 'document export references a Zvoove file and cannot be released' using errcode = 'P0003';
    end if;
    if v_row.created_at > now() - interval '10 minutes' then
      raise exception 'uncertain export is too recent to be treated as absent' using errcode = 'P0006';
    end if;

    update public.applicant_zvoove_document_exports e
    set status = 'failed',
        reconciliation_resolved_at = now(),
        reconciliation_resolved_by = p_resolved_by,
        reconciliation_note = v_note,
        reconciliation_outcome = 'attested_absent'
    where e.id = v_row.id;

    return query select 'released'::text, v_row.id;
    return;
  end if;

  -- adopted_existing
  if (v_row.zvoove_contact_id is not null and v_row.zvoove_contact_id <> p_zvoove_contact_id)
     or (v_row.zvoove_contact_db_id is not null and v_row.zvoove_contact_db_id <> p_zvoove_contact_db_id) then
    raise exception 'supplied file does not match the file recorded for this export' using errcode = 'P0003';
  end if;

  update public.applicant_zvoove_document_exports e
  set status = 'failed',
      reconciliation_resolved_at = now(),
      reconciliation_resolved_by = p_resolved_by,
      reconciliation_note = v_note,
      reconciliation_outcome = 'adopted_existing'
  where e.id = v_row.id;

  insert into public.applicant_zvoove_document_exports (
    export_attempt_id, applicant_document_id, sha256_checksum,
    resolved_resource_type, resolved_resource_id, document_route,
    zvoove_kontakt_id, zvoove_contact_id, zvoove_contact_db_id,
    status, file_size_bytes, resolved_at
  ) values (
    v_attempt_id, p_applicant_document_id, p_sha256_checksum,
    p_resolved_resource_type, p_resolved_resource_id, p_document_route,
    p_zvoove_kontakt_id, p_zvoove_contact_id, p_zvoove_contact_db_id,
    'success', v_row.file_size_bytes, now()
  )
  returning id into v_new_id;

  return query select 'adopted'::text, v_new_id;
end;
$$;

revoke all on function public.zvoove_resolve_document_export_by_evidence(
  uuid, uuid, uuid, text, text, text, text, uuid, text, text, integer, integer, integer
) from public;
revoke all on function public.zvoove_resolve_document_export_by_evidence(
  uuid, uuid, uuid, text, text, text, text, uuid, text, text, integer, integer, integer
) from anon;
revoke all on function public.zvoove_resolve_document_export_by_evidence(
  uuid, uuid, uuid, text, text, text, text, uuid, text, text, integer, integer, integer
) from authenticated;
grant execute on function public.zvoove_resolve_document_export_by_evidence(
  uuid, uuid, uuid, text, text, text, text, uuid, text, text, integer, integer, integer
) to service_role;

-- ---------------------------------------------------------------------
-- 4) Disable the old, unguarded reconciliation function.
--    Same signature and return type, so existing references stay valid;
--    it can no longer change anything, and service_role cannot call it.
-- ---------------------------------------------------------------------
create or replace function public.zvoove_resolve_document_export_reconciliation(
  p_document_export_id uuid,
  p_resolved_by uuid,
  p_note text
)
returns table (
  id uuid,
  status text,
  error_code text,
  error_http_status integer,
  reconciliation_resolved_at timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
begin
  raise exception 'zvoove_resolve_document_export_reconciliation is disabled; use zvoove_resolve_document_export_by_evidence'
    using errcode = 'P0003';
end;
$$;

revoke all on function public.zvoove_resolve_document_export_reconciliation(uuid, uuid, text) from public;
revoke all on function public.zvoove_resolve_document_export_reconciliation(uuid, uuid, text) from anon;
revoke all on function public.zvoove_resolve_document_export_reconciliation(uuid, uuid, text) from authenticated;
revoke all on function public.zvoove_resolve_document_export_reconciliation(uuid, uuid, text) from service_role;
