-- =======================================================================
-- Lohn: Archiv / Aufbewahrung / Löschprüfung (read access)
-- =======================================================================
-- Lohn sees the same lifecycle records as Office for its own branch. Nothing is duplicated: every function
-- below is a thin SECURITY DEFINER wrapper that
--   1) resolves the caller's branch from lohn_users inside the database (internal_lohn_user_branch; 42501 for
--      anyone who is not a Lohn user, so the caller can never pass a branch), and
--   2) delegates to the existing Office function for that branch, which owns the lifecycle rules, and
--   3) removes what Lohn does not need: the names of Office staff who completed a retention review, and the
--      bank / tax / social-security fields of the applicant detail.
-- No table, lifecycle stage, timer or setting changes. These functions only read. internal_lohn_review_states
-- (the Lohn work queues) is untouched. The two deletion flags stay as they are.

-- Review-history entries without the staff member's name. The recorded kind (office | system), time, note and
-- the issues that were open stay: they are the evidence for the cross-check.
create function public.internal_lohn_archive_item(p_item jsonb)
returns jsonb
language sql
immutable
security definer
set search_path = ''
as $$
  select jsonb_set(
    p_item,
    '{review_history}',
    coalesce(
      (select jsonb_agg(h.entry - 'resolved_by_name' order by h.ord)
       from jsonb_array_elements(case when jsonb_typeof(p_item -> 'review_history') = 'array' then p_item -> 'review_history' else '[]'::jsonb end)
            with ordinality as h(entry, ord)),
      '[]'::jsonb
    )
  );
$$;

revoke all on function public.internal_lohn_archive_item(jsonb) from public, anon, authenticated, service_role;

create function public.lohn_list_archived_applicants(
  p_lohn_user_id uuid,
  p_search text default null,
  p_operational_outcome text default null,
  p_page integer default 1,
  p_page_size integer default 25,
  p_view text default 'archive'
)
returns table (items jsonb, total_count bigint)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_branch public.branch_enum;
begin
  v_branch := public.internal_lohn_user_branch(p_lohn_user_id);

  return query
  select
    coalesce(
      (select jsonb_agg(public.internal_lohn_archive_item(t.entry) order by t.ord)
       from jsonb_array_elements(o.items) with ordinality as t(entry, ord)),
      '[]'::jsonb
    ),
    o.total_count
  from public.office_list_archived_applicants(
    p_search, p_operational_outcome, p_page, p_page_size, v_branch, p_view
  ) o;
end;
$$;

revoke all on function public.lohn_list_archived_applicants(uuid, text, text, integer, integer, text) from public, anon, authenticated;
grant execute on function public.lohn_list_archived_applicants(uuid, text, text, integer, integer, text) to service_role;

create function public.lohn_get_archive_overview(
  p_lohn_user_id uuid,
  p_search text default null,
  p_operational_outcome text default null
)
returns table (archive_total bigint, retention_total bigint, deletion_review_total bigint)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_branch public.branch_enum;
begin
  v_branch := public.internal_lohn_user_branch(p_lohn_user_id);

  return query
  select o.archive_total, o.retention_total, o.deletion_review_total
  from public.office_get_archive_overview(v_branch, p_search, p_operational_outcome) o;
end;
$$;

revoke all on function public.lohn_get_archive_overview(uuid, text, text) from public, anon, authenticated;
grant execute on function public.lohn_get_archive_overview(uuid, text, text) to service_role;

-- One archived applicant of the caller's branch: the same list item the tables show (lifecycle location, days,
-- open issues, review history), the applicant's identity / contact / employment data and the document list.
-- P0002 when the applicant does not exist, is not archived or belongs to another branch (all indistinguishable).
-- Not returned: IBAN, account holder, Steuer-ID, social security number.
create function public.lohn_get_archived_applicant_detail(
  p_lohn_user_id uuid,
  p_applicant_id uuid
)
returns table (archive_item jsonb, detail jsonb, documents jsonb)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_branch public.branch_enum;
  v_stage text;
  v_item jsonb;
begin
  v_branch := public.internal_lohn_user_branch(p_lohn_user_id);

  select s.lifecycle_stage into v_stage
  from public.office_get_archive_states(array[p_applicant_id], v_branch) s
  where s.applicant_id = p_applicant_id;

  if v_stage is null then
    raise exception 'applicant not found for %', p_applicant_id using errcode = 'P0002';
  end if;

  -- The list item of exactly this applicant: the list's own search matches the applicant id.
  select e.entry into v_item
  from public.office_list_archived_applicants(p_applicant_id::text, null, 1, 100, v_branch, v_stage) l
  cross join lateral jsonb_array_elements(l.items) as e(entry)
  where e.entry ->> 'applicant_id' = p_applicant_id::text
  limit 1;

  if v_item is null then
    raise exception 'applicant not found for %', p_applicant_id using errcode = 'P0002';
  end if;

  return query
  select
    public.internal_lohn_archive_item(v_item),
    (select to_jsonb(d) - 'iban' - 'account_holder' - 'tax_id' - 'tax_id_provided_to_other_employer' - 'social_security_number'
     from public.office_get_applicant_detail_v2(p_applicant_id, v_branch) d),
    coalesce(
      (select jsonb_agg(to_jsonb(x)) from public.office_get_applicant_documents(p_applicant_id, v_branch) x),
      '[]'::jsonb
    );
end;
$$;

revoke all on function public.lohn_get_archived_applicant_detail(uuid, uuid) from public, anon, authenticated;
grant execute on function public.lohn_get_archived_applicant_detail(uuid, uuid) to service_role;
