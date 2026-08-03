-- Documents step foundation: private Storage bucket, per-requirement
-- max_files support, least-privilege grants, and the RPC surface for
-- preparing/confirming/superseding/replacing uploads and computing
-- completeness (Ticket 5.8.1).
--
-- Depends on 20260803131104_document_status_pending_upload.sql having
-- already added and committed the 'pending_upload' enum value — that
-- addition had to be its own migration (see that file's header comment
-- for why) and must be applied before this one.
--
-- Scope is exactly: the Storage bucket, one new column
-- (applicant_document_requirements.max_files), least-privilege SELECT
-- grants on the two applicant-facing document tables, and six RPCs.
-- document_reminders is untouched (no grant, no RPC) — reminders remain
-- an internal/ops concern, not applicant-facing. No declaration field
-- (information_correct, privacy_notice_acknowledged,
-- document_authenticity_confirmed, required_consent_given,
-- privacy_notice_version, declarations_confirmed_at) is touched.
--
-- Error code convention introduced by this migration's functions (no
-- prior convention existed for anything beyond "not found", since no
-- earlier RPC needed business-rule or validation rejections):
--   P0002 — not found (applicant, or requirement/document not found
--           for that specific applicant — ownership and existence are
--           checked in one query so a caller can never distinguish
--           "wrong owner" from "doesn't exist").
--   P0003 — state conflict (applicant no longer in_progress, max_files
--           reached, document not in the expected status for the
--           requested transition, documents belonging to different
--           requirements).
--   P0004 — request validation failure (bad filename, bad file size,
--           unsupported MIME type). Messages are generic and never
--           echo back the actual bad value.
--
-- Ownership checks throughout use applicant_id directly, never inferred
-- from the resume-token session (that verification is the future
-- Server Action's job, exactly as every existing onboarding RPC already
-- assumes a pre-verified applicant_id).

-- ---------------------------------------------------------------------
-- 1) Storage bucket
-- ---------------------------------------------------------------------
-- storage.buckets is a plain Postgres table, so bucket configuration is
-- expressed here as a tracked, reproducible INSERT rather than a
-- dashboard-only action. Confirmed live before writing this migration:
-- no bucket currently exists, so this is a fresh insert; the
-- ON CONFLICT guard only protects against accidentally re-running this
-- migration outside the normal Supabase migration flow.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'applicant-documents',
  'applicant-documents',
  false,
  10485760, -- 10 MB, matches applicant_documents.file_size's application-level ceiling
  array['application/pdf', 'image/jpeg', 'image/png']
)
on conflict (id) do nothing;

-- No storage.objects policy is added. service_role has rolbypassrls = true
-- (confirmed live), identical to every other table in this project —
-- the future application layer mints signed upload/download URLs
-- exclusively through the server-only service-role Storage client, so
-- anon/authenticated never touch storage.objects directly and need no
-- policy at all. Adding one now would be speculative and unused.

-- ---------------------------------------------------------------------
-- 2) max_files on applicant_document_requirements
-- ---------------------------------------------------------------------
-- Single source of truth for how many concurrently-active files a
-- requirement permits. max_files = 1 is the common case (one document);
-- higher values permit several active files for the same requirement
-- (e.g. multiple payslips). No universal one-active-document-per-
-- requirement rule is enforced anywhere below — active-file counting
-- always compares against this column's value.
alter table public.applicant_document_requirements
  add column max_files smallint not null default 1
    check (max_files >= 1 and max_files <= 20);

-- ---------------------------------------------------------------------
-- 3) Least-privilege SELECT grants
-- ---------------------------------------------------------------------
-- Mirrors every prior step's access migration: RLS being enabled does
-- not itself grant anything, so service_role needs an explicit,
-- column-scoped grant. document_reminders is deliberately excluded —
-- no grant, no RPC — it stays an internal/ops table.
grant select (
  id,
  applicant_id,
  document_type,
  is_required,
  reason,
  due_at,
  satisfied_at,
  max_files,
  created_at,
  updated_at
)
on public.applicant_document_requirements
to service_role;

grant select (
  id,
  applicant_id,
  requirement_id,
  document_type,
  storage_path,
  original_filename,
  mime_type,
  file_size,
  status,
  uploaded_at,
  verified_at,
  rejected_at,
  rejection_reason,
  created_at,
  updated_at
)
on public.applicant_documents
to service_role;

-- ---------------------------------------------------------------------
-- 4) prepare_document_upload
-- ---------------------------------------------------------------------
-- Reserves a document row and a server-computed Storage path before any
-- byte reaches Storage. The client supplies only file metadata it
-- already knows (filename, MIME type, size) — never storage_path,
-- document_type, or applicant identity. p_applicant_id is trusted here
-- exactly as every existing RPC trusts it: the caller (a future Server
-- Action) is responsible for deriving it from a verified session, never
-- from client input directly.
create or replace function public.prepare_document_upload(
  p_applicant_id uuid,
  p_requirement_id uuid,
  p_original_filename text,
  p_mime_type text,
  p_file_size bigint
)
returns table (
  document_id uuid,
  storage_path text
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_applicant_status public.applicant_status_enum;
  v_document_type text;
  v_max_files smallint;
  v_active_count bigint;
  v_document_id uuid;
  v_extension text;
  v_storage_path text;
  v_trimmed_filename text;
begin
  select status into v_applicant_status
  from public.applicants
  where id = p_applicant_id;

  if not found then
    raise exception 'applicant not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  if v_applicant_status <> 'in_progress' then
    raise exception 'applicant is not in progress'
      using errcode = 'P0003';
  end if;

  -- Existence and ownership checked in one query: a requirement id that
  -- exists but belongs to another applicant is indistinguishable from
  -- one that doesn't exist at all, so no ownership oracle is possible.
  select document_type, max_files into v_document_type, v_max_files
  from public.applicant_document_requirements
  where id = p_requirement_id
    and applicant_id = p_applicant_id;

  if not found then
    raise exception 'requirement not found for applicant'
      using errcode = 'P0002';
  end if;

  v_trimmed_filename := btrim(p_original_filename);
  if v_trimmed_filename = '' or length(v_trimmed_filename) > 255 then
    raise exception 'invalid original filename'
      using errcode = 'P0004';
  end if;

  if p_file_size <= 0 or p_file_size > 10485760 then
    raise exception 'invalid file size'
      using errcode = 'P0004';
  end if;

  if p_mime_type not in ('application/pdf', 'image/jpeg', 'image/png') then
    raise exception 'unsupported mime type'
      using errcode = 'P0004';
  end if;

  select count(*) into v_active_count
  from public.applicant_documents
  where requirement_id = p_requirement_id
    and status in ('pending_upload', 'uploaded', 'verified');

  if v_active_count >= v_max_files then
    raise exception 'maximum files reached for requirement'
      using errcode = 'P0003';
  end if;

  v_document_id := gen_random_uuid();

  v_extension := case p_mime_type
    when 'application/pdf' then 'pdf'
    when 'image/jpeg' then 'jpg'
    when 'image/png' then 'png'
  end;

  -- Built entirely from server-side/database-generated values — the
  -- applicant's original filename never appears in the path.
  v_storage_path := 'applicants/' || p_applicant_id::text || '/'
    || p_requirement_id::text || '/' || v_document_id::text || '.' || v_extension;

  insert into public.applicant_documents (
    id,
    applicant_id,
    requirement_id,
    document_type,
    storage_path,
    original_filename,
    mime_type,
    file_size,
    status
  )
  values (
    v_document_id,
    p_applicant_id,
    p_requirement_id,
    v_document_type,
    v_storage_path,
    v_trimmed_filename,
    p_mime_type,
    p_file_size,
    'pending_upload'
  );

  return query select v_document_id, v_storage_path;
end;
$$;

revoke all on function public.prepare_document_upload(
  uuid, uuid, text, text, bigint
) from public;
revoke all on function public.prepare_document_upload(
  uuid, uuid, text, text, bigint
) from anon;
revoke all on function public.prepare_document_upload(
  uuid, uuid, text, text, bigint
) from authenticated;
grant execute on function public.prepare_document_upload(
  uuid, uuid, text, text, bigint
) to service_role;

-- ---------------------------------------------------------------------
-- 5) confirm_document_upload
-- ---------------------------------------------------------------------
-- Called once the browser has actually finished uploading the file
-- bytes to the reserved storage_path. Ownership and expected status are
-- checked atomically via the UPDATE's own WHERE clause; zero rows
-- affected covers "doesn't exist", "not yours", and "not pending" alike
-- without letting a caller distinguish which.
create or replace function public.confirm_document_upload(
  p_applicant_id uuid,
  p_document_id uuid
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_applicant_status public.applicant_status_enum;
begin
  select status into v_applicant_status
  from public.applicants
  where id = p_applicant_id;

  if not found then
    raise exception 'applicant not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  if v_applicant_status <> 'in_progress' then
    raise exception 'applicant is not in progress'
      using errcode = 'P0003';
  end if;

  update public.applicant_documents
  set
    status = 'uploaded',
    uploaded_at = now()
  where id = p_document_id
    and applicant_id = p_applicant_id
    and status = 'pending_upload';

  if not found then
    raise exception 'document not found or not pending upload'
      using errcode = 'P0002';
  end if;

  return p_document_id;
end;
$$;

revoke all on function public.confirm_document_upload(uuid, uuid) from public;
revoke all on function public.confirm_document_upload(uuid, uuid) from anon;
revoke all on function public.confirm_document_upload(uuid, uuid) from authenticated;
grant execute on function public.confirm_document_upload(uuid, uuid) to service_role;

-- ---------------------------------------------------------------------
-- 6) supersede_document
-- ---------------------------------------------------------------------
-- Explicit draft removal/cleanup: marks one document superseded without
-- replacing it with anything. Never hard-deletes the row, never touches
-- Storage (actual object retention/deletion is deferred, per Ticket
-- 5.8.1's scope). verified documents and already-superseded documents
-- cannot be superseded again.
create or replace function public.supersede_document(
  p_applicant_id uuid,
  p_document_id uuid
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_applicant_status public.applicant_status_enum;
  v_current_status public.document_status_enum;
begin
  select status into v_applicant_status
  from public.applicants
  where id = p_applicant_id;

  if not found then
    raise exception 'applicant not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  if v_applicant_status <> 'in_progress' then
    raise exception 'applicant is not in progress'
      using errcode = 'P0003';
  end if;

  select status into v_current_status
  from public.applicant_documents
  where id = p_document_id
    and applicant_id = p_applicant_id;

  if not found then
    raise exception 'document not found for applicant'
      using errcode = 'P0002';
  end if;

  if v_current_status not in ('pending_upload', 'uploaded', 'rejected') then
    raise exception 'document cannot be superseded from its current status'
      using errcode = 'P0003';
  end if;

  update public.applicant_documents
  set status = 'superseded'
  where id = p_document_id
    and applicant_id = p_applicant_id;

  return p_document_id;
end;
$$;

revoke all on function public.supersede_document(uuid, uuid) from public;
revoke all on function public.supersede_document(uuid, uuid) from anon;
revoke all on function public.supersede_document(uuid, uuid) from authenticated;
grant execute on function public.supersede_document(uuid, uuid) to service_role;

-- ---------------------------------------------------------------------
-- 7) confirm_document_replacement
-- ---------------------------------------------------------------------
-- Atomically confirms a new (pending_upload) document and supersedes
-- the specific old document it replaces, both belonging to the same
-- requirement. The old row is only ever superseded after the new row
-- is successfully confirmed in this same function invocation — if any
-- check fails first, neither row changes.
create or replace function public.confirm_document_replacement(
  p_applicant_id uuid,
  p_new_document_id uuid,
  p_replaced_document_id uuid
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_applicant_status public.applicant_status_enum;
  v_new_status public.document_status_enum;
  v_new_requirement_id uuid;
  v_replaced_status public.document_status_enum;
  v_replaced_requirement_id uuid;
begin
  select status into v_applicant_status
  from public.applicants
  where id = p_applicant_id;

  if not found then
    raise exception 'applicant not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  if v_applicant_status <> 'in_progress' then
    raise exception 'applicant is not in progress'
      using errcode = 'P0003';
  end if;

  select status, requirement_id into v_new_status, v_new_requirement_id
  from public.applicant_documents
  where id = p_new_document_id
    and applicant_id = p_applicant_id;

  if not found then
    raise exception 'new document not found for applicant'
      using errcode = 'P0002';
  end if;

  select status, requirement_id into v_replaced_status, v_replaced_requirement_id
  from public.applicant_documents
  where id = p_replaced_document_id
    and applicant_id = p_applicant_id;

  if not found then
    raise exception 'replaced document not found for applicant'
      using errcode = 'P0002';
  end if;

  if v_new_requirement_id is distinct from v_replaced_requirement_id then
    raise exception 'documents belong to different requirements'
      using errcode = 'P0003';
  end if;

  if v_new_status <> 'pending_upload' then
    raise exception 'new document is not pending upload'
      using errcode = 'P0003';
  end if;

  if v_replaced_status not in ('uploaded', 'rejected') then
    raise exception 'replaced document cannot be replaced from its current status'
      using errcode = 'P0003';
  end if;

  update public.applicant_documents
  set status = 'uploaded', uploaded_at = now()
  where id = p_new_document_id
    and applicant_id = p_applicant_id;

  update public.applicant_documents
  set status = 'superseded'
  where id = p_replaced_document_id
    and applicant_id = p_applicant_id;

  return p_new_document_id;
end;
$$;

revoke all on function public.confirm_document_replacement(
  uuid, uuid, uuid
) from public;
revoke all on function public.confirm_document_replacement(
  uuid, uuid, uuid
) from anon;
revoke all on function public.confirm_document_replacement(
  uuid, uuid, uuid
) from authenticated;
grant execute on function public.confirm_document_replacement(
  uuid, uuid, uuid
) to service_role;

-- ---------------------------------------------------------------------
-- 8) get_document_completion
-- ---------------------------------------------------------------------
-- Read-only. Authoritative completeness rule: every is_required = true
-- requirement must have at least one linked document whose status is
-- 'uploaded' or 'verified'. pending_upload, rejected, and superseded
-- never count. satisfied_at is deliberately never read here — it is
-- not the authoritative source for MVP completeness.
create or replace function public.get_document_completion(
  p_applicant_id uuid
)
returns table (
  required_count bigint,
  completed_required_count bigint,
  is_complete boolean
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
    count(*) as required_count,
    count(*) filter (
      where exists (
        select 1
        from public.applicant_documents ad
        where ad.requirement_id = r.id
          and ad.status in ('uploaded', 'verified')
      )
    ) as completed_required_count,
    count(*) = count(*) filter (
      where exists (
        select 1
        from public.applicant_documents ad
        where ad.requirement_id = r.id
          and ad.status in ('uploaded', 'verified')
      )
    ) as is_complete
  from public.applicant_document_requirements r
  where r.applicant_id = p_applicant_id
    and r.is_required = true;
end;
$$;

revoke all on function public.get_document_completion(uuid) from public;
revoke all on function public.get_document_completion(uuid) from anon;
revoke all on function public.get_document_completion(uuid) from authenticated;
grant execute on function public.get_document_completion(uuid) to service_role;

-- ---------------------------------------------------------------------
-- 9) complete_documents_step
-- ---------------------------------------------------------------------
-- The only function in this migration that ever changes current_step.
-- Called exclusively when the future applicant clicks "Speichern und
-- weiter" on the Documents page — never from prepare/confirm upload,
-- never merely by visiting the page. Reuses get_document_completion's
-- rule directly (calls it) rather than duplicating the query, so the
-- two can never drift apart.
create or replace function public.complete_documents_step(
  p_applicant_id uuid
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_applicant_status public.applicant_status_enum;
  v_required_count bigint;
  v_completed_count bigint;
begin
  select status into v_applicant_status
  from public.applicants
  where id = p_applicant_id;

  if not found then
    raise exception 'applicant not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  if v_applicant_status <> 'in_progress' then
    raise exception 'applicant is not in progress'
      using errcode = 'P0003';
  end if;

  select required_count, completed_required_count
  into v_required_count, v_completed_count
  from public.get_document_completion(p_applicant_id);

  if v_completed_count < v_required_count then
    raise exception 'required documents are not yet complete'
      using errcode = 'P0003';
  end if;

  update public.applicants
  set
    current_step = greatest(public.applicants.current_step, 7),
    last_activity_at = now()
  where id = p_applicant_id;

  return p_applicant_id;
end;
$$;

revoke all on function public.complete_documents_step(uuid) from public;
revoke all on function public.complete_documents_step(uuid) from anon;
revoke all on function public.complete_documents_step(uuid) from authenticated;
grant execute on function public.complete_documents_step(uuid) to service_role;
