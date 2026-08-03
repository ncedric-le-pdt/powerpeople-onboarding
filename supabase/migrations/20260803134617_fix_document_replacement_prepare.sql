-- Forward-only correction (Ticket 5.8.1 correction): prepare_document_upload
-- previously had no way to prepare a replacement for a max_files = 1
-- requirement without first superseding the existing uploaded document —
-- because the active-file count (pending_upload, uploaded, verified)
-- always included that very document, "supersede first, then prepare"
-- was the only workaround, and that workaround is unacceptable: a failed
-- new upload would leave the applicant with zero active documents for
-- that requirement.
--
-- This migration replaces the five-parameter prepare_document_upload
-- with a six-parameter version that accepts an optional
-- p_replaced_document_id. When provided, that exact row (and only that
-- row) is excluded from the active-file count for max_files enforcement
-- — the old document itself is never modified by this function; it
-- stays 'uploaded' (or 'rejected') throughout preparation and the
-- browser upload. The atomic swap (new -> uploaded, old -> superseded)
-- continues to happen exclusively inside confirm_document_replacement,
-- which already performed this correctly and is NOT modified here.
--
-- The already-applied 20260803131104_document_status_pending_upload.sql
-- and 20260803131152_documents_foundation.sql migrations are left
-- untouched, per the forward-only correction requirement — this is a
-- new migration, not an edit to either of them.
--
-- Because the old five-parameter function is already deployed, its
-- exact signature is explicitly revoked and dropped first, so exactly
-- one prepare_document_upload overload exists after this migration.

revoke all on function public.prepare_document_upload(
  uuid, uuid, text, text, bigint
) from public;
revoke all on function public.prepare_document_upload(
  uuid, uuid, text, text, bigint
) from anon;
revoke all on function public.prepare_document_upload(
  uuid, uuid, text, text, bigint
) from authenticated;
revoke all on function public.prepare_document_upload(
  uuid, uuid, text, text, bigint
) from service_role;

drop function public.prepare_document_upload(uuid, uuid, text, text, bigint);

create function public.prepare_document_upload(
  p_applicant_id uuid,
  p_requirement_id uuid,
  p_original_filename text,
  p_mime_type text,
  p_file_size bigint,
  p_replaced_document_id uuid default null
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
  v_replaced_status public.document_status_enum;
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

  -- Replacement-target validation: same combined existence + ownership +
  -- requirement-match query pattern used everywhere else in this file —
  -- a target that exists but belongs to another applicant, or to a
  -- different requirement, is indistinguishable from one that doesn't
  -- exist at all. This function only ever reads the target's status
  -- here; it never updates it — the target remains exactly as it was
  -- (uploaded or rejected) for the entire duration of preparation and
  -- the browser upload. Only confirm_document_replacement may change
  -- its status, and only once the new document is itself confirmed.
  if p_replaced_document_id is not null then
    select status into v_replaced_status
    from public.applicant_documents
    where id = p_replaced_document_id
      and applicant_id = p_applicant_id
      and requirement_id = p_requirement_id;

    if not found then
      raise exception 'replacement target not found for applicant and requirement'
        using errcode = 'P0002';
    end if;

    if v_replaced_status not in ('uploaded', 'rejected') then
      raise exception 'replacement target cannot be replaced from its current status'
        using errcode = 'P0003';
    end if;
  end if;

  -- Active-file count for max_files enforcement. When a replacement
  -- target was validated above, that exact row (and only that row) is
  -- excluded — every other active document for this requirement still
  -- counts normally, so a replacement can never be used to bypass the
  -- limit for unrelated files. When p_replaced_document_id is null,
  -- this clause is a no-op and behavior is identical to before this
  -- migration.
  select count(*) into v_active_count
  from public.applicant_documents
  where requirement_id = p_requirement_id
    and status in ('pending_upload', 'uploaded', 'verified')
    and (p_replaced_document_id is null or id <> p_replaced_document_id);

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
  uuid, uuid, text, text, bigint, uuid
) from public;
revoke all on function public.prepare_document_upload(
  uuid, uuid, text, text, bigint, uuid
) from anon;
revoke all on function public.prepare_document_upload(
  uuid, uuid, text, text, bigint, uuid
) from authenticated;
grant execute on function public.prepare_document_upload(
  uuid, uuid, text, text, bigint, uuid
) to service_role;
