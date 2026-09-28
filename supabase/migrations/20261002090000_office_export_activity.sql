-- Office global Exportverlauf — ZIP exports and Zvoove export attempts
-- in one list (Ticket P0-B).
--
-- Purely additive: two new read-only RPCs — office_list_export_activity
-- (the combined list) and office_get_zvoove_export_attempt (one Zvoove
-- attempt's inline details, below). office_list_export_history
-- (ZIP-only) is left completely unchanged and keeps serving any caller
-- that still uses it; no table, index, grant or existing function is
-- modified, and nothing here writes.
--
-- Both sources are filtered to the caller's branch INSIDE the query
-- (applicant_profiles.branch = p_office_branch, the same rule
-- office_list_export_history already applies), and the UNION ALL is
-- paginated as one set, so page boundaries and total_count are correct
-- across mixed ZIP/Zvoove history.
--
-- Deterministic order: occurred_at desc, then kind, then entry_id desc.
-- entry_id is unique within its own source table and kind separates the
-- two sources, so (kind, entry_id) is unique across the combined set —
-- the final tiebreaker needed for stable, gap-free pagination (a batch
-- ZIP export shares one generated_at across every row it writes).
--
-- Never returned: claim tokens, checksums, Kontakt/contact ids,
-- resolved Zvoove resource type/id, or any user id. The actor is
-- resolved to office_users.full_name only (null when the auth user no
-- longer resolves to an Office user). attempted_fields holds logical
-- field NAMES only (never values), exactly as stored.

create function public.office_list_export_activity(
  p_page integer default 1,
  p_page_size integer default 25,
  p_office_branch public.branch_enum default null
)
returns table (
  items jsonb,
  total_count bigint
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_offset integer;
begin
  if p_office_branch is null then
    raise exception 'office branch is required' using errcode = 'P0004';
  end if;

  if p_page is null or p_page < 1 then
    raise exception 'page must be >= 1' using errcode = 'P0004';
  end if;

  if p_page_size is null or p_page_size < 1 or p_page_size > 100 then
    raise exception 'page_size must be between 1 and 100' using errcode = 'P0004';
  end if;

  v_offset := (p_page - 1) * p_page_size;

  return query
  with entries as (
    select
      'zip'::text as kind,
      h.id as entry_id,
      h.applicant_id,
      h.generated_at as occurred_at,
      h.generated_by as actor_id,
      h.generated_filename,
      h.export_version,
      null::text as status,
      null::text as error_code,
      null::text as personalnummer,
      null::text[] as attempted_fields
    from public.applicant_export_history h
    join public.applicant_profiles p on p.applicant_id = h.applicant_id
    where p.branch = p_office_branch

    union all

    select
      'zvoove'::text,
      a.id,
      a.applicant_id,
      a.created_at,
      a.initiated_by,
      null::text,
      null::integer,
      a.status,
      a.error_code,
      a.personalnummer,
      a.attempted_fields
    from public.applicant_zvoove_export_attempts a
    join public.applicant_profiles p on p.applicant_id = a.applicant_id
    where p.branch = p_office_branch
  ),
  counted as (
    select count(*) as row_count from entries
  ),
  paged as (
    select e.*
    from entries e
    order by e.occurred_at desc, e.kind asc, e.entry_id desc
    limit p_page_size
    offset v_offset
  ),
  enriched as (
    select
      pg.kind,
      pg.entry_id,
      pg.occurred_at,
      jsonb_build_object(
        'kind', pg.kind,
        'entry_id', pg.entry_id,
        'applicant_id', pg.applicant_id,
        'first_name', p.first_name,
        'last_name', p.last_name,
        'occurred_at', pg.occurred_at,
        'actor_name', u.full_name,
        'generated_filename', pg.generated_filename,
        'export_version', pg.export_version,
        'status', pg.status,
        'error_code', pg.error_code,
        'personalnummer', pg.personalnummer,
        'attempted_fields', pg.attempted_fields,
        'documents_total', docs.documents_total,
        'documents_succeeded', docs.documents_succeeded,
        'documents_failed', docs.documents_failed,
        'documents_reconciliation_required', docs.documents_reconciliation_required
      ) as item
    from paged pg
    join public.applicant_profiles p on p.applicant_id = pg.applicant_id
    left join public.office_users u on u.id = pg.actor_id
    left join lateral (
      select
        count(*) as documents_total,
        count(*) filter (where d.status = 'success') as documents_succeeded,
        count(*) filter (where d.status = 'failed') as documents_failed,
        count(*) filter (where d.status = 'reconciliation_required') as documents_reconciliation_required
      from public.applicant_zvoove_document_exports d
      where d.export_attempt_id = pg.entry_id
    ) docs on pg.kind = 'zvoove'
  )
  select
    coalesce(
      (select jsonb_agg(en.item order by en.occurred_at desc, en.kind asc, en.entry_id desc) from enriched en),
      '[]'::jsonb
    ) as items,
    (select c.row_count from counted c) as total_count;
end;
$$;

revoke all on function public.office_list_export_activity(integer, integer, public.branch_enum) from public;
revoke all on function public.office_list_export_activity(integer, integer, public.branch_enum) from anon;
revoke all on function public.office_list_export_activity(integer, integer, public.branch_enum) from authenticated;
grant execute on function public.office_list_export_activity(integer, integer, public.branch_enum) to service_role;

-- ---------------------------------------------------------------------
-- office_get_zvoove_export_attempt — one Zvoove export attempt with its
-- per-document rows, for the global Exportverlauf's inline details.
--
-- Branch isolation is enforced here, inside the query: the attempt is
-- returned only when its applicant's applicant_profiles.branch equals
-- p_office_branch. A nonexistent attempt and another branch's attempt
-- both return zero rows — indistinguishable, so an attempt id can never
-- be used to probe another branch.
--
-- Returns only what the Office details view needs. Never returned:
-- claim_token, sha256_checksum, zvoove_kontakt_id/zvoove_contact_id/
-- zvoove_contact_db_id, resolved Zvoove resource type/id,
-- applicant_document_id, or any user id — the actor is resolved to
-- office_users.full_name only.
-- ---------------------------------------------------------------------
create function public.office_get_zvoove_export_attempt(
  p_attempt_id uuid,
  p_office_branch public.branch_enum default null
)
returns table (
  attempt jsonb
)
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_office_branch is null then
    raise exception 'office branch is required' using errcode = 'P0004';
  end if;

  return query
  select jsonb_build_object(
    'attempt_id', a.id,
    'created_at', a.created_at,
    'resolved_at', a.resolved_at,
    'status', a.status,
    'personalnummer', a.personalnummer,
    'error_code', a.error_code,
    'attempted_fields', a.attempted_fields,
    'actor_name', u.full_name,
    'documents', coalesce(
      (
        select jsonb_agg(
          jsonb_build_object(
            'document_export_id', d.id,
            'document_type', ad.document_type,
            'document_route', d.document_route,
            'status', d.status,
            'error_code', d.error_code,
            'error_http_status', d.error_http_status,
            'created_at', d.created_at
          )
          order by d.created_at asc, d.id asc
        )
        from public.applicant_zvoove_document_exports d
        join public.applicant_documents ad on ad.id = d.applicant_document_id
        where d.export_attempt_id = a.id
      ),
      '[]'::jsonb
    )
  )
  from public.applicant_zvoove_export_attempts a
  join public.applicant_profiles p on p.applicant_id = a.applicant_id
  left join public.office_users u on u.id = a.initiated_by
  where a.id = p_attempt_id
    and p.branch = p_office_branch;
end;
$$;

revoke all on function public.office_get_zvoove_export_attempt(uuid, public.branch_enum) from public;
revoke all on function public.office_get_zvoove_export_attempt(uuid, public.branch_enum) from anon;
revoke all on function public.office_get_zvoove_export_attempt(uuid, public.branch_enum) from authenticated;
grant execute on function public.office_get_zvoove_export_attempt(uuid, public.branch_enum) to service_role;
