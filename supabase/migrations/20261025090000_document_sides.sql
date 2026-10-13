-- Front / back identification for permit documents.
--
-- Aufenthaltstitel (residence_permit) and Arbeitserlaubnis (work_permit)
-- already allow two files per requirement (max_files = 2); each file is its
-- own applicant_documents row, reviewed, replaced and exported on its own.
-- What was missing is WHICH side a file is. This migration adds that, and
-- nothing else about the document model changes:
--
--   * applicant_documents.side  'front' | 'back' | NULL. NULL is every
--     existing row and any upload made without a side (an older browser
--     tab during a deployment): they keep working exactly as before.
--   * prepare_document_upload   gains an optional p_side. At most one ACTIVE
--     file per side and requirement (checked under a per-requirement lock,
--     so two simultaneous uploads of the same side cannot both succeed).
--     A replacement keeps the side of the file it replaces (and may give a
--     side to a file that had none). A side is only accepted for the two
--     permit types.
--   * office_get_applicant_documents also returns side, so Office can show
--     "Vorderseite" / "Rückseite".
--
-- Deliberately unchanged: requirement completion (any one uploaded or
-- verified file still satisfies a requirement), the Lohn review set, the
-- export routing (both sides go to the same Kontakt type as before), and
-- every existing row.

-- ---------------------------------------------------------------------
-- 1) Column
-- ---------------------------------------------------------------------
alter table public.applicant_documents
  add column side text;

alter table public.applicant_documents
  add constraint applicant_documents_side_check
    check (side is null or side in ('front', 'back'));

grant select (side) on public.applicant_documents to service_role;

-- ---------------------------------------------------------------------
-- 2) prepare_document_upload — + optional p_side
-- ---------------------------------------------------------------------
drop function public.prepare_document_upload(uuid, uuid, text, text, bigint, uuid);

create function public.prepare_document_upload(
  p_applicant_id uuid,
  p_requirement_id uuid,
  p_original_filename text,
  p_mime_type text,
  p_file_size bigint,
  p_replaced_document_id uuid default null,
  p_side text default null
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
  v_replaced_side text;
  v_side text;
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

  select document_type, max_files into v_document_type, v_max_files
  from public.applicant_document_requirements
  where id = p_requirement_id
    and applicant_id = p_applicant_id;

  if not found then
    raise exception 'requirement not found for applicant'
      using errcode = 'P0002';
  end if;

  if public.is_retired_document_type(v_document_type) then
    raise exception 'document type is retired'
      using errcode = 'P0003';
  end if;

  if v_applicant_status <> 'in_progress'
     and not (
       v_applicant_status = 'submitted'
       and public.applicant_has_open_document_request(p_applicant_id, p_requirement_id)
     )
  then
    raise exception 'applicant is not in progress'
      using errcode = 'P0003';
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

  if p_side is not null then
    if p_side not in ('front', 'back') then
      raise exception 'invalid side' using errcode = 'P0004';
    end if;
    if v_document_type not in ('residence_permit', 'work_permit') then
      raise exception 'this document type has no front/back side' using errcode = 'P0004';
    end if;
  end if;

  -- Serializes concurrent uploads for this requirement, so the slot checks
  -- below cannot both pass for two simultaneous uploads of the same side.
  perform pg_advisory_xact_lock(hashtextextended(p_requirement_id::text, 0));

  v_side := p_side;

  if p_replaced_document_id is not null then
    select status, side into v_replaced_status, v_replaced_side
    from public.applicant_documents
    where id = p_replaced_document_id
      and applicant_id = p_applicant_id
      and requirement_id = p_requirement_id;

    if not found then
      raise exception 'replacement target not found for applicant and requirement'
        using errcode = 'P0002';
    end if;

    if v_replaced_status not in ('uploaded', 'rejected')
       and not (v_replaced_status = 'verified' and public.internal_document_lohn_rejected(p_replaced_document_id)) then
      raise exception 'replacement target cannot be replaced from its current status'
        using errcode = 'P0003';
    end if;

    -- A replacement keeps the side of the file it replaces. A file that
    -- had no side may be given one by its replacement.
    if v_replaced_side is not null then
      if p_side is not null and p_side <> v_replaced_side then
        raise exception 'a replacement keeps the side of the replaced file' using errcode = 'P0004';
      end if;
      v_side := v_replaced_side;
    end if;
  end if;

  select count(*) into v_active_count
  from public.applicant_documents
  where requirement_id = p_requirement_id
    and status in ('pending_upload', 'uploaded', 'verified')
    and not (status = 'verified' and public.internal_document_lohn_rejected(id)) -- Lohn-rejected does not use a slot
    and (p_replaced_document_id is null or id <> p_replaced_document_id);

  if v_active_count >= v_max_files then
    raise exception 'maximum files reached for requirement'
      using errcode = 'P0003';
  end if;

  if v_side is not null and exists (
    select 1
    from public.applicant_documents d
    where d.requirement_id = p_requirement_id
      and d.side = v_side
      and d.status in ('pending_upload', 'uploaded', 'verified')
      and not (d.status = 'verified' and public.internal_document_lohn_rejected(d.id))
      and (p_replaced_document_id is null or d.id <> p_replaced_document_id)
  ) then
    raise exception 'this side has already been uploaded'
      using errcode = 'P0003';
  end if;

  v_document_id := gen_random_uuid();

  v_extension := case p_mime_type
    when 'application/pdf' then 'pdf'
    when 'image/jpeg' then 'jpg'
    when 'image/png' then 'png'
  end;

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
    status,
    side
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
    'pending_upload',
    v_side
  );

  return query select v_document_id, v_storage_path;
end;
$$;

revoke all on function public.prepare_document_upload(uuid, uuid, text, text, bigint, uuid, text) from public;
revoke all on function public.prepare_document_upload(uuid, uuid, text, text, bigint, uuid, text) from anon;
revoke all on function public.prepare_document_upload(uuid, uuid, text, text, bigint, uuid, text) from authenticated;
grant execute on function public.prepare_document_upload(uuid, uuid, text, text, bigint, uuid, text) to service_role;

-- ---------------------------------------------------------------------
-- 3) office_get_applicant_documents — + side
-- ---------------------------------------------------------------------
drop function public.office_get_applicant_documents(uuid, public.branch_enum);

create function public.office_get_applicant_documents(
  p_applicant_id uuid,
  p_office_branch public.branch_enum default null
)
returns table (
  requirement_id uuid,
  document_type text,
  is_required boolean,
  document_id uuid,
  status public.document_status_enum,
  original_filename text,
  uploaded_at timestamptz,
  rejection_reason text,
  side text
)
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_office_branch is null then
    raise exception 'office branch is required' using errcode = 'P0004';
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

  return query
  select
    r.id as requirement_id,
    r.document_type,
    r.is_required,
    d.id as document_id,
    d.status,
    d.original_filename,
    d.uploaded_at,
    d.rejection_reason,
    d.side
  from public.applicant_document_requirements r
  left join public.applicant_documents d
    on d.requirement_id = r.id
    and d.status <> 'superseded'
  where r.applicant_id = p_applicant_id
  order by r.document_type, (case d.side when 'front' then 0 when 'back' then 1 else 2 end), d.uploaded_at;
end;
$$;

revoke all on function public.office_get_applicant_documents(uuid, public.branch_enum) from public;
revoke all on function public.office_get_applicant_documents(uuid, public.branch_enum) from anon;
revoke all on function public.office_get_applicant_documents(uuid, public.branch_enum) from authenticated;
grant execute on function public.office_get_applicant_documents(uuid, public.branch_enum) to service_role;

-- ---------------------------------------------------------------------
-- 4) set_document_side — label an EXISTING unlabeled permit file
--
-- Files uploaded before sides existed have side NULL and each uses one of
-- the requirement's max_files slots. Without this, an applicant holding
-- two such files could never add or label a side. This lets the applicant
-- say which side an existing file is — a label only: the file, its status,
-- its review and its export evidence are untouched.
--
-- Allowed only for: the applicant's own file of a permit type, with no
-- side yet, still 'uploaded' or 'rejected' (never once Office verified it),
-- while the applicant can still change documents (in progress, or an open
-- Office request), and only into a side that is not already taken. A side,
-- once set, is never changed here.
-- ---------------------------------------------------------------------
create function public.set_document_side(
  p_applicant_id uuid,
  p_document_id uuid,
  p_side text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_applicant_status public.applicant_status_enum;
  v_requirement_id uuid;
  v_document_type text;
  v_status public.document_status_enum;
  v_current_side text;
begin
  if p_side is null or p_side not in ('front', 'back') then
    raise exception 'invalid side' using errcode = 'P0004';
  end if;

  select status into v_applicant_status
  from public.applicants
  where id = p_applicant_id;

  if not found then
    raise exception 'applicant not found for %', p_applicant_id using errcode = 'P0002';
  end if;

  select d.requirement_id, d.document_type, d.status, d.side
    into v_requirement_id, v_document_type, v_status, v_current_side
  from public.applicant_documents d
  where d.id = p_document_id
    and d.applicant_id = p_applicant_id;

  if not found then
    raise exception 'document not found for applicant' using errcode = 'P0002';
  end if;

  if v_document_type not in ('residence_permit', 'work_permit') then
    raise exception 'this document type has no front/back side' using errcode = 'P0004';
  end if;

  if v_applicant_status <> 'in_progress'
     and not (
       v_applicant_status = 'submitted'
       and v_requirement_id is not null
       and public.applicant_has_open_document_request(p_applicant_id, v_requirement_id)
     )
  then
    raise exception 'applicant is not in progress' using errcode = 'P0003';
  end if;

  perform pg_advisory_xact_lock(hashtextextended(v_requirement_id::text, 0));

  -- Re-read under the lock.
  select d.status, d.side into v_status, v_current_side
  from public.applicant_documents d
  where d.id = p_document_id;

  if v_current_side is not null then
    raise exception 'this file already has a side' using errcode = 'P0003';
  end if;

  if v_status not in ('uploaded', 'rejected') then
    raise exception 'this file can no longer be labeled' using errcode = 'P0003';
  end if;

  if exists (
    select 1
    from public.applicant_documents d
    where d.requirement_id = v_requirement_id
      and d.id <> p_document_id
      and d.side = p_side
      and d.status in ('pending_upload', 'uploaded', 'verified')
      and not (d.status = 'verified' and public.internal_document_lohn_rejected(d.id))
  ) then
    raise exception 'this side has already been uploaded' using errcode = 'P0003';
  end if;

  update public.applicant_documents
  set side = p_side
  where id = p_document_id;
end;
$$;

revoke all on function public.set_document_side(uuid, uuid, text) from public;
revoke all on function public.set_document_side(uuid, uuid, text) from anon;
revoke all on function public.set_document_side(uuid, uuid, text) from authenticated;
grant execute on function public.set_document_side(uuid, uuid, text) to service_role;
