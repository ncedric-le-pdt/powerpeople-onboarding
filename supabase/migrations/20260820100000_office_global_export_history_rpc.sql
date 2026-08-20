-- Global (cross-applicant) Export History — read-only RPC.
--
-- Product correction on top of 20260820090000_office_batch_export_and_history.sql:
-- Office users also need one paginated, newest-first view across every
-- applicant's export history, not only the per-applicant Exportverlauf
-- dialog that migration already added. Reuses applicant_export_history
-- as-is — no new table, no change to its schema or to either existing
-- export-recording RPC.
--
-- Mirrors office_list_applicants' own pagination shape exactly
-- (20260811120000_office_applicant_list_rpc.sql): one row out,
-- `(items jsonb, total_count bigint)`, with the same
-- filtered/counted/paged CTE structure and the same p_page/p_page_size
-- validation — this is a listing RPC, so it reuses that established
-- convention rather than inventing a new pagination shape for one more
-- Office list.
--
-- generated_by is resolved to office_users.full_name here, exactly like
-- office_get_applicant_export_history already does — no raw id ever
-- reaches the browser. applicant_id/first_name/last_name are returned
-- raw (not concatenated) so the application layer formats the name via
-- the same formatApplicantName() helper every other Office list/detail
-- view already uses, and so the row can link to the applicant's own
-- detail page.
create function public.office_list_export_history(
  p_page integer default 1,
  p_page_size integer default 25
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
  if p_page is null or p_page < 1 then
    raise exception 'page must be >= 1' using errcode = 'P0004';
  end if;

  if p_page_size is null or p_page_size < 1 or p_page_size > 100 then
    raise exception 'page_size must be between 1 and 100' using errcode = 'P0004';
  end if;

  v_offset := (p_page - 1) * p_page_size;

  return query
  with counted as (
    select count(*) as row_count from public.applicant_export_history
  ),
  paged as (
    select
      h.id as export_id,
      h.applicant_id,
      p.first_name,
      p.last_name,
      h.generated_at,
      h.generated_filename,
      h.export_version,
      u.full_name as generated_by_name
    from public.applicant_export_history h
    left join public.applicant_profiles p on p.applicant_id = h.applicant_id
    left join public.office_users u on u.id = h.generated_by
    -- Same tiebreaker shape as office_list_applicants: generated_at can
    -- collide across an entire batch (every row in one batch call
    -- shares the same now() — see the batch RPC's own comment), and
    -- export_version is only unique per applicant, not globally, so
    -- export_id is the unconditional final tiebreaker that actually
    -- guarantees stable, gap-free pagination.
    order by h.generated_at desc, h.export_version desc, h.id desc
    limit p_page_size
    offset v_offset
  )
  select
    coalesce((select jsonb_agg(row_to_json(paged)) from paged), '[]'::jsonb) as items,
    (select row_count from counted) as total_count;
end;
$$;

revoke all on function public.office_list_export_history(integer, integer) from public;
revoke all on function public.office_list_export_history(integer, integer) from anon;
revoke all on function public.office_list_export_history(integer, integer) from authenticated;
grant execute on function public.office_list_export_history(integer, integer) to service_role;
