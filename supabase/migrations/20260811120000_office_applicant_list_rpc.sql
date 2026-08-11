-- Office applicant list — read-only RPC (Ticket 5.13.2A).
--
-- office_list_applicants is the sole data-access path for the Office
-- applicant list: no authenticated Office user gets direct SELECT on
-- applicants/applicant_profiles (matches the project's existing "no
-- broad table access, RPC/service-role only" posture for every
-- applicant-facing mutation — this is the same posture applied to an
-- Office read for the first time). Like every applicant-facing RPC,
-- this is callable only by service_role; the Office session/
-- authorization gate (lib/office/session.ts's verifyOfficeSession(),
-- enforced in app/office/(dashboard)/layout.tsx) is what actually
-- decides whether a request reaches this RPC at all — this function
-- itself does not re-check office_users membership, exactly mirroring
-- how update_personal_data etc. trust the applicantId a server-verified
-- caller supplies rather than re-deriving authorization themselves.
--
-- Returns only the columns the list view needs: never iban, tax_id,
-- resume_token_hash, or resume_token_id. Sensitive/security columns are
-- not selected at all here, not merely masked — masking only applies to
-- the detail page (Ticket 5.13.2C).
--
-- Sorting is implemented with static, per-column CASE-guarded ORDER BY
-- terms rather than dynamic SQL (EXECUTE) — p_sort_by/p_sort_dir are
-- validated against a fixed allowlist above, so this is not an
-- injection concern either way, but the static form keeps the whole
-- function plain SQL. Exactly one CASE pair evaluates non-null for any
-- given (sort_by, sort_dir) combination; every other pair is NULL for
-- every row and so contributes nothing to the ordering. `applicant_id
-- asc` is an unconditional final tiebreaker — required for stable,
-- gap-free pagination whenever the active sort key has duplicate values
-- (e.g. several applicants with the same last_activity_at).
--
-- Return shape: exactly one row, `(items jsonb, total_count bigint)` —
-- not one row per applicant. An earlier version of this function
-- returned one row per applicant with `count(*) over ()` as a window
-- column, which loses total_count entirely whenever the requested page
-- has zero rows (e.g. paging past the last page) — there is no row left
-- to carry it. The fix: `counted` computes total_count from the full
-- `filtered` CTE (before LIMIT/OFFSET is ever applied), independently
-- of what `paged` returns, then the outer SELECT combines them into one
-- row unconditionally via scalar subqueries — so total_count is always
-- present and always exact, even when items is empty.
create or replace function public.office_list_applicants(
  p_search text default null,
  p_status public.applicant_status_enum default null,
  p_current_status public.current_status_enum default null,
  p_page integer default 1,
  p_page_size integer default 25,
  p_sort_by text default 'last_activity',
  p_sort_dir text default 'desc'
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
  v_search text;
  v_sort_dir text;
  v_offset integer;
begin
  if p_page is null or p_page < 1 then
    raise exception 'page must be >= 1' using errcode = 'P0004';
  end if;

  if p_page_size is null or p_page_size < 1 or p_page_size > 100 then
    raise exception 'page_size must be between 1 and 100' using errcode = 'P0004';
  end if;

  if p_sort_by is null or p_sort_by not in ('name', 'status', 'last_activity', 'created') then
    raise exception 'unsupported sort_by value' using errcode = 'P0004';
  end if;

  v_sort_dir := lower(coalesce(p_sort_dir, ''));
  if v_sort_dir not in ('asc', 'desc') then
    raise exception 'unsupported sort_dir value' using errcode = 'P0004';
  end if;

  -- Empty/whitespace-only search is treated identically to "no search"
  -- (no filter applied), same convention as every applicant-facing
  -- optional-text RPC parameter in this project.
  v_search := nullif(btrim(p_search), '');
  v_offset := (p_page - 1) * p_page_size;

  return query
  with filtered as (
    select
      a.id as applicant_id,
      p.first_name,
      p.last_name,
      a.email,
      a.status,
      a.current_step,
      a.progress_percentage,
      p.current_status,
      a.last_activity_at,
      a.created_at
    from public.applicants a
    left join public.applicant_profiles p on p.applicant_id = a.id
    where
      (
        (p_status is not null and a.status = p_status)
        or (p_status is null and a.status <> 'archived')
      )
      and (
        v_search is null
        or p.first_name ilike '%' || v_search || '%'
        or p.last_name ilike '%' || v_search || '%'
        or a.email ilike '%' || v_search || '%'
      )
      and (p_current_status is null or p.current_status = p_current_status)
  ),
  -- Named row_count, not total_count: office_list_applicants' own OUT
  -- parameter is already named total_count, which plpgsql implicitly
  -- declares as a variable in scope for the whole function body. Reading
  -- a same-named column back out of a CTE via a nested scalar subquery
  -- (as the final SELECT below does) is genuinely ambiguous to plpgsql
  -- between "the OUT parameter" and "the column" (confirmed: raises
  -- 42702, "column reference is ambiguous") — this alias only exists to
  -- avoid that collision. The final SELECT still assigns the value to
  -- the total_count OUT column via `as total_count`, which is a plain
  -- write/target-list position, not a read, so it's unambiguous.
  counted as (
    select count(*) as row_count from filtered
  ),
  paged as (
    select *
    from filtered
    order by
      case when p_sort_by = 'name' and v_sort_dir = 'asc'
        then coalesce(last_name, '') || coalesce(first_name, '') end asc,
      case when p_sort_by = 'name' and v_sort_dir = 'desc'
        then coalesce(last_name, '') || coalesce(first_name, '') end desc,
      case when p_sort_by = 'status' and v_sort_dir = 'asc' then status end asc,
      case when p_sort_by = 'status' and v_sort_dir = 'desc' then status end desc,
      case when p_sort_by = 'last_activity' and v_sort_dir = 'asc' then last_activity_at end asc nulls last,
      case when p_sort_by = 'last_activity' and v_sort_dir = 'desc' then last_activity_at end desc nulls last,
      case when p_sort_by = 'created' and v_sort_dir = 'asc' then created_at end asc,
      case when p_sort_by = 'created' and v_sort_dir = 'desc' then created_at end desc,
      applicant_id asc
    limit p_page_size
    offset v_offset
  )
  select
    coalesce((select jsonb_agg(row_to_json(paged)) from paged), '[]'::jsonb) as items,
    (select row_count from counted) as total_count;
end;
$$;

revoke all on function public.office_list_applicants(
  text, public.applicant_status_enum, public.current_status_enum, integer, integer, text, text
) from public;
revoke all on function public.office_list_applicants(
  text, public.applicant_status_enum, public.current_status_enum, integer, integer, text, text
) from anon;
revoke all on function public.office_list_applicants(
  text, public.applicant_status_enum, public.current_status_enum, integer, integer, text, text
) from authenticated;
grant execute on function public.office_list_applicants(
  text, public.applicant_status_enum, public.current_status_enum, integer, integer, text, text
) to service_role;

-- last_activity_at is the default operational sort (§16 of the 5.13.2
-- design report) and currently has no supporting index.
create index idx_applicants_last_activity_at on public.applicants (last_activity_at);
