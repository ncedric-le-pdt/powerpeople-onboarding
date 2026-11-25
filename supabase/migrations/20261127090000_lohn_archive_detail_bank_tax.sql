-- Lohn Archiv detail: show the applicant's bank and tax data.
--
-- lohn_get_archived_applicant_detail (20261126090000_lohn_archive_views.sql) removed IBAN, account holder,
-- Steuer-ID, the other-employer tax flag and the social security number from the detail it returns. Lohn needs
-- the bank and tax data to cross-check an archived person, exactly as Office sees it. Only those four fields are
-- released now; the social security number stays removed (not bank/tax data, not needed for this view).
--
-- Authorization is unchanged: internal_lohn_user_branch resolves the caller's branch from lohn_users (42501 for a
-- non-Lohn id), the applicant must be archived and in that branch (P0002 otherwise, indistinguishable), and the
-- function stays executable by service_role only. The list and overview RPCs are untouched and never carry these
-- columns. No data is modified.
create or replace function public.lohn_get_archived_applicant_detail(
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
    (select to_jsonb(d) - 'social_security_number'
     from public.office_get_applicant_detail_v2(p_applicant_id, v_branch) d),
    coalesce(
      (select jsonb_agg(to_jsonb(x)) from public.office_get_applicant_documents(p_applicant_id, v_branch) x),
      '[]'::jsonb
    );
end;
$$;

revoke all on function public.lohn_get_archived_applicant_detail(uuid, uuid) from public, anon, authenticated;
grant execute on function public.lohn_get_archived_applicant_detail(uuid, uuid) to service_role;
