-- Zvoove outbound document export — audited manual resolution of a
-- 'reconciliation_required' document-export row (Ticket P0-C).
--
-- A settled 'reconciliation_required' row blocks every later export of
-- the exact same (document version, resolved target, route): the export
-- skips it and the attempt can only finalize 'partial_success'. The
-- original design (20260927090000_zvoove_document_export.sql) states that
-- "the only way past 'reconciliation_required' is a deliberate manual
-- reconciliation UPDATE, never a fresh automatic insert". This migration
-- makes that deliberate step one guarded, audited function instead of an
-- ad-hoc UPDATE.
--
-- The only transition allowed is reconciliation_required -> failed, used
-- once an operator has verified in Zvoove that the uncertain write did
-- NOT land (no Kontakt/file for this document). 'failed' is outside the
-- settled-identity unique index, so the next Office-triggered export may
-- retry that document normally. Nothing else about the row changes: the
-- original error_code, error_http_status, resolved_at and every
-- identifying column are preserved, and who/when/why is recorded in the
-- three new audit columns.
--
-- Additive only: three nullable columns (existing rows unaffected), one
-- check constraint, one new function. No change to the export flow, the
-- unique index, or any existing function.

alter table public.applicant_zvoove_document_exports
  add column reconciliation_resolved_at timestamptz,
  add column reconciliation_resolved_by uuid
    references auth.users (id) on delete set null,
  add column reconciliation_note text;

-- resolved_at and note are written together, exactly once, by the
-- function below. resolved_by may later become null only through the
-- auth.users ON DELETE SET NULL (the note and timestamp remain).
alter table public.applicant_zvoove_document_exports
  add constraint applicant_zvoove_document_exports_reconciliation_audit_check
    check (
      (reconciliation_resolved_at is null and reconciliation_resolved_by is null and reconciliation_note is null)
      or (reconciliation_resolved_at is not null and reconciliation_note is not null and status = 'failed')
    );

grant select (reconciliation_resolved_at, reconciliation_resolved_by, reconciliation_note)
  on public.applicant_zvoove_document_exports to service_role;

-- ---------------------------------------------------------------------
-- zvoove_resolve_document_export_reconciliation
--
-- Guards, in order (every failure raises and changes nothing):
--   1. all inputs present; note is non-blank and at most 1000 characters
--      (P0004);
--   2. p_resolved_by is an Office user (P0004);
--   3. the exact row exists (P0002 — same error whether or not some
--      other row exists, nothing about other rows is revealed);
--   4. no export claim is currently held for the row's applicant — the
--      zvoove_links row is locked FOR UPDATE first, so a concurrent
--      zvoove_export_acquire_claim waits for this transaction instead of
--      racing it (P0003);
--   5. the row is still 'reconciliation_required' and was never resolved
--      before (P0003);
--   6. the row carries no Zvoove Kontakt/contact/contact-db identifier —
--      a row that references something in Zvoove must never be released
--      for a retry that could upload a duplicate (P0003).
-- ---------------------------------------------------------------------
create function public.zvoove_resolve_document_export_reconciliation(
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
declare
  v_note text;
  v_applicant_id uuid;
  v_row public.applicant_zvoove_document_exports%rowtype;
  v_claim_token uuid;
begin
  if p_document_export_id is null or p_resolved_by is null or p_note is null then
    raise exception 'p_document_export_id, p_resolved_by and p_note are required' using errcode = 'P0004';
  end if;

  v_note := btrim(p_note);
  if v_note = '' then
    raise exception 'resolution note must not be blank' using errcode = 'P0004';
  end if;
  if char_length(v_note) > 1000 then
    raise exception 'resolution note is too long' using errcode = 'P0004';
  end if;

  if not exists (select 1 from public.office_users u where u.id = p_resolved_by) then
    raise exception 'resolved_by must be an office user' using errcode = 'P0004';
  end if;

  select att.applicant_id into v_applicant_id
  from public.applicant_zvoove_document_exports d
  join public.applicant_zvoove_export_attempts att on att.id = d.export_attempt_id
  where d.id = p_document_export_id;

  if not found then
    raise exception 'document export not found' using errcode = 'P0002';
  end if;

  -- Lock the applicant's link before the row, the same order the export
  -- claim path uses, so an export cannot start while this resolves.
  select l.export_claim_token into v_claim_token
  from public.zvoove_links l
  where l.applicant_id = v_applicant_id
  for update;

  if v_claim_token is not null then
    raise exception 'an export claim is currently held for this applicant' using errcode = 'P0003';
  end if;

  select d.* into v_row
  from public.applicant_zvoove_document_exports d
  where d.id = p_document_export_id
  for update;

  if v_row.status <> 'reconciliation_required' or v_row.reconciliation_resolved_at is not null then
    raise exception 'document export is not awaiting reconciliation' using errcode = 'P0003';
  end if;

  if v_row.zvoove_kontakt_id is not null or v_row.zvoove_contact_id is not null or v_row.zvoove_contact_db_id is not null then
    raise exception 'document export references a Zvoove Kontakt or file and cannot be released' using errcode = 'P0003';
  end if;

  return query
  update public.applicant_zvoove_document_exports d
  set status = 'failed',
      reconciliation_resolved_at = now(),
      reconciliation_resolved_by = p_resolved_by,
      reconciliation_note = v_note
  where d.id = p_document_export_id
  returning d.id, d.status, d.error_code, d.error_http_status, d.reconciliation_resolved_at;
end;
$$;

revoke all on function public.zvoove_resolve_document_export_reconciliation(uuid, uuid, text) from public;
revoke all on function public.zvoove_resolve_document_export_reconciliation(uuid, uuid, text) from anon;
revoke all on function public.zvoove_resolve_document_export_reconciliation(uuid, uuid, text) from authenticated;
grant execute on function public.zvoove_resolve_document_export_reconciliation(uuid, uuid, text) to service_role;
