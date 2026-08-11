-- Office document review — verify/reject/history RPCs (Ticket 5.13.3).
--
-- The schema already anticipated this ticket: applicant_documents has
-- carried verified_at/rejected_at/rejection_reason, and
-- document_status_enum has carried 'verified'/'rejected', since
-- 20260803131152_documents_foundation.sql — no RPC has ever set either
-- status until now. No new rejection-reason storage is added here; the
-- only schema change is reviewer identity (reviewed_by/rejected_by),
-- for future auditability (Ticket 5.13.6 will build the full audit
-- system on top of this — this ticket does not).
--
-- service_role has SELECT/REFERENCES but no UPDATE on
-- applicant_documents (confirmed against live grants) — only postgres
-- (table owner) does, so SECURITY DEFINER RPCs are not merely this
-- project's convention here, they are the only way a mutation can
-- happen at all. Every RPC below runs as postgres regardless of the
-- caller's own grants, exactly like every other applicant-facing
-- mutation RPC.
--
-- Completion semantics are deliberately untouched: get_document_completion
-- already only counts ('uploaded', 'verified') as complete (rejected/
-- superseded were always excluded by original design), and
-- submit_applicant_onboarding's own comment already states "No
-- document-completeness check, no office-verification check" —
-- submission has always been decoupled from document review state.
-- Making 'rejected' reachable does not change either function's
-- behavior; it only lets a state they already handle correctly occur
-- for the first time.

alter table public.applicant_documents
  add column reviewed_by uuid references auth.users (id) on delete set null,
  add column rejected_by uuid references auth.users (id) on delete set null;

-- The RPCs below need no grant of their own (SECURITY DEFINER runs as
-- postgres, the table owner, regardless of the caller's grants — see
-- this migration's header comment). This grant exists solely so
-- service_role's own direct reads (e.g. Ticket 5.13.6's future audit
-- work, or a server-only diagnostic read) can SELECT these two columns
-- at all — RLS being enabled does not itself grant anything (same
-- point every prior access migration in this project already makes),
-- and the original documents_foundation.sql grant predates these
-- columns entirely.
grant select (reviewed_by, rejected_by) on public.applicant_documents to service_role;

-- ---------------------------------------------------------------------
-- 1) office_verify_applicant_document
-- ---------------------------------------------------------------------
-- Strict state transition: succeeds only from 'uploaded'. Already-
-- verified, already-rejected, rejected->verified, and superseded are
-- all rejected deterministically (P0003) rather than treated as
-- idempotent no-ops — matches the strict-by-default convention every
-- other document RPC in this project already uses (e.g.
-- confirm_document_upload rejects a re-confirm attempt rather than
-- silently succeeding), and avoids the ambiguity of "whose reviewed_by
-- wins" on a double-call. Reversing a rejection requires a real
-- replacement upload (confirm_document_replacement, unchanged, already
-- supersedes the rejected row) — not an Office-side undo, which
-- nothing in this ticket's product spec authorizes.
--
-- p_office_user_id is trusted from the caller exactly like every other
-- applicant-facing RPC trusts p_applicant_id: the Server Action layer
-- (lib/office/session.ts's verifyOfficeSession()) is what authoritatively
-- establishes it before this function is ever called; this function
-- does not re-derive or re-check office_users membership itself.
create or replace function public.office_verify_applicant_document(
  p_applicant_id uuid,
  p_document_id uuid,
  p_office_user_id uuid
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_status public.document_status_enum;
begin
  -- Filtering by both id and applicant_id in the same query means a
  -- document that exists but belongs to another applicant is
  -- indistinguishable from one that doesn't exist at all — same
  -- ownership-oracle avoidance already used throughout this project
  -- (see lib/applicants/document-service.ts's loadOwnedDocumentRow).
  select status into v_status
  from public.applicant_documents
  where id = p_document_id
    and applicant_id = p_applicant_id;

  if not found then
    raise exception 'document not found for %', p_document_id
      using errcode = 'P0002';
  end if;

  if v_status <> 'uploaded' then
    raise exception 'document is not in a reviewable state'
      using errcode = 'P0003';
  end if;

  update public.applicant_documents
  set
    status = 'verified',
    verified_at = now(),
    reviewed_by = p_office_user_id
  where id = p_document_id;

  return p_document_id;
end;
$$;

revoke all on function public.office_verify_applicant_document(uuid, uuid, uuid) from public;
revoke all on function public.office_verify_applicant_document(uuid, uuid, uuid) from anon;
revoke all on function public.office_verify_applicant_document(uuid, uuid, uuid) from authenticated;
grant execute on function public.office_verify_applicant_document(uuid, uuid, uuid) to service_role;

-- ---------------------------------------------------------------------
-- 2) office_reject_applicant_document
-- ---------------------------------------------------------------------
-- Same strict 'uploaded'-only precondition as verify (symmetric rule —
-- see that function's own comment). p_rejection_reason is required,
-- trimmed, and capped at 1000 characters — validated here, not via a
-- table CHECK constraint, matching this schema's existing convention of
-- keeping business-rule string-length limits in the RPC body rather
-- than the table definition (no other text column in this schema has a
-- length CHECK).
create or replace function public.office_reject_applicant_document(
  p_applicant_id uuid,
  p_document_id uuid,
  p_office_user_id uuid,
  p_rejection_reason text
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_status public.document_status_enum;
  v_trimmed_reason text;
begin
  select status into v_status
  from public.applicant_documents
  where id = p_document_id
    and applicant_id = p_applicant_id;

  if not found then
    raise exception 'document not found for %', p_document_id
      using errcode = 'P0002';
  end if;

  if v_status <> 'uploaded' then
    raise exception 'document is not in a reviewable state'
      using errcode = 'P0003';
  end if;

  v_trimmed_reason := btrim(p_rejection_reason);
  if v_trimmed_reason is null or v_trimmed_reason = '' then
    raise exception 'rejection reason is required'
      using errcode = 'P0004';
  end if;

  if char_length(v_trimmed_reason) > 1000 then
    raise exception 'rejection reason is too long'
      using errcode = 'P0004';
  end if;

  update public.applicant_documents
  set
    status = 'rejected',
    rejected_at = now(),
    rejection_reason = v_trimmed_reason,
    rejected_by = p_office_user_id
  where id = p_document_id;

  return p_document_id;
end;
$$;

revoke all on function public.office_reject_applicant_document(uuid, uuid, uuid, text) from public;
revoke all on function public.office_reject_applicant_document(uuid, uuid, uuid, text) from anon;
revoke all on function public.office_reject_applicant_document(uuid, uuid, uuid, text) from authenticated;
grant execute on function public.office_reject_applicant_document(uuid, uuid, uuid, text) to service_role;

-- ---------------------------------------------------------------------
-- 3) office_get_applicant_document_history
-- ---------------------------------------------------------------------
-- Read-only, no side effects, no seed/reseed call. Purely additive:
-- office_get_applicant_documents (Ticket 5.13.2C, unchanged by this
-- migration) already shows the current, non-superseded state per
-- requirement — so "history" is exactly the complement of that:
-- every document currently in 'superseded' state. A document that was
-- rejected but not yet replaced is still 'rejected', not 'superseded',
-- and so is already visible via the existing current-state RPC, not
-- this one.
create or replace function public.office_get_applicant_document_history(
  p_applicant_id uuid
)
returns table (
  document_id uuid,
  requirement_id uuid,
  document_type text,
  status public.document_status_enum,
  original_filename text,
  uploaded_at timestamptz,
  verified_at timestamptz,
  rejected_at timestamptz,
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
    d.id as document_id,
    d.requirement_id,
    d.document_type,
    d.status,
    d.original_filename,
    d.uploaded_at,
    d.verified_at,
    d.rejected_at,
    d.rejection_reason
  from public.applicant_documents d
  where d.applicant_id = p_applicant_id
    and d.status = 'superseded'
  order by d.document_type, d.uploaded_at;
end;
$$;

revoke all on function public.office_get_applicant_document_history(uuid) from public;
revoke all on function public.office_get_applicant_document_history(uuid) from anon;
revoke all on function public.office_get_applicant_document_history(uuid) from authenticated;
grant execute on function public.office_get_applicant_document_history(uuid) to service_role;
