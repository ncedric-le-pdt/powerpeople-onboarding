-- ROLLBACK for 20261206090000_lohn_nachreichung_offen_and_archive_rule.sql. Never run automatically: only on the
-- owner's decision. It restores the previous definitions of the five replaced functions (taken verbatim from the
-- migrations that defined them) and drops the objects the migration added. It changes no applicant data.
--
-- Kept on purpose (additive, harmless without the new functions, and they hold audit history):
--   * columns applicant_document_requirement_waivers.reason, applicant_document_requirement_completions.reason and
--     applicant_information_requests.resolution_kind / resolution_reason / resolved_by_name, and their constraints
--   * the setting lohn_archive_rule_effective_at
--   * waiver / completion / closed-request rows written by Lohn while the release was live
--
-- Effects of rolling back:
--   * automatic archiving is again decided by the previous rule (export completed, five inactive days, export current)
--     and open Office work no longer blocks it: run production-impact-preview.sql section 2 first to see who this
--     affects; consider setting auto_archive_enabled = 'false' for the duration (a setting change, owner decision)
--   * archive rows created while the release was live keep inactive_since = archived_at - 5 days (no change needed)
--   * Lohn lists show archived applicants again until the earlier build is restored
--   * a Lohn-closed information request is answerable again through its link (the old lookup does not know the close)
-- The application must be rolled back FIRST (an older build does not call the new functions), then this script.
begin;

drop trigger if exists trg_lohn_archive_clock on public.applicant_archives;
drop function if exists public.trg_lohn_archive_clock();

create or replace function public.internal_applicants_due_for_auto_archive(
  p_now timestamptz,
  p_days integer,
  p_applicant_ids uuid[] default null
)
returns table (applicant_id uuid, export_completed_at timestamptz)
language sql
stable
security definer
set search_path = ''
as $$
  select a.id, x.completed_at
  from public.applicants a
  cross join lateral (
    select max(t.resolved_at) as completed_at
    from public.applicant_zvoove_export_attempts t
    where t.applicant_id = a.id
      and t.status in ('success', 'already_current')
      and t.resolved_at is not null
  ) x
  where x.completed_at is not null
    and (p_applicant_ids is null or a.id = any(p_applicant_ids))
    and not exists (select 1 from public.applicant_archives ar where ar.applicant_id = a.id)
    and not public.internal_applicant_has_unresolved_partial_export(a.id)
    and public.internal_applicant_export_currency(a.id) = 'current'
    and public.internal_applicant_qualifying_activity(a.id) + make_interval(hours => p_days * 24) <= p_now
    and coalesce(public.internal_applicant_reminder2_hold_until(a.id) <= p_now, true)
  order by x.completed_at, a.id;
$$;

revoke all on function public.internal_applicants_due_for_auto_archive(timestamptz, integer, uuid[]) from public, anon, authenticated, service_role;

create or replace function public.information_request_lookup(p_token_hash text)
returns table (
  outcome text,
  message text,
  answered_at timestamptz,
  expires_at timestamptz
)
language plpgsql
security definer
set search_path = ''
stable
as $$
#variable_conflict use_column
declare
  v_req public.applicant_information_requests%rowtype;
begin
  if p_token_hash is null or p_token_hash !~ '^[0-9a-f]{64}$' then
    outcome := 'invalid';
    return next;
    return;
  end if;

  select * into v_req from public.applicant_information_requests r where r.token_hash = p_token_hash;

  if not found then
    outcome := 'invalid';
  elsif v_req.answered_at is not null then
    outcome := 'answered';
    answered_at := v_req.answered_at;
  elsif v_req.token_expires_at <= now() then
    outcome := 'expired';
  else
    outcome := 'ok';
    message := v_req.message;
    expires_at := v_req.token_expires_at;
  end if;
  return next;
end;
$$;

revoke all on function public.information_request_lookup(text) from public;
revoke all on function public.information_request_lookup(text) from anon;
revoke all on function public.information_request_lookup(text) from authenticated;
grant execute on function public.information_request_lookup(text) to service_role;

-- outcome: submitted | already_answered | expired | invalid | invalid_answer
-- The answer is write-once: the row is locked, and a second submit (double
-- click, retry, second tab) finds the first answer and changes nothing.
create or replace function public.information_request_submit_answer(p_token_hash text, p_answer text)
returns table (
  outcome text,
  answered_at timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_req public.applicant_information_requests%rowtype;
  v_answer text;
begin
  if p_token_hash is null or p_token_hash !~ '^[0-9a-f]{64}$' then
    outcome := 'invalid';
    return next;
    return;
  end if;

  select * into v_req
  from public.applicant_information_requests r
  where r.token_hash = p_token_hash
  for update;

  if not found then
    outcome := 'invalid';
    return next;
    return;
  end if;

  if v_req.answered_at is not null then
    outcome := 'already_answered';
    answered_at := v_req.answered_at;
    return next;
    return;
  end if;

  if v_req.token_expires_at <= now() then
    outcome := 'expired';
    return next;
    return;
  end if;

  v_answer := regexp_replace(p_answer, '^\s+|\s+$', '', 'g');
  if v_answer is null or char_length(v_answer) not between 1 and 5000 then
    outcome := 'invalid_answer';
    return next;
    return;
  end if;

  update public.applicant_information_requests r
  set answer = v_answer, answered_at = now()
  where r.id = v_req.id
  returning r.answered_at into answered_at;

  outcome := 'submitted';
  return next;
end;
$$;

revoke all on function public.information_request_submit_answer(text, text) from public;
revoke all on function public.information_request_submit_answer(text, text) from anon;
revoke all on function public.information_request_submit_answer(text, text) from authenticated;
grant execute on function public.information_request_submit_answer(text, text) to service_role;

drop function public.lohn_get_review_counts(uuid);
create function public.lohn_get_review_counts(p_lohn_user_id uuid)
returns table (
  exported_count bigint,
  recent_count bigint,
  completed_count bigint
)
language plpgsql
security definer
set search_path = ''
stable
as $$
declare
  v_branch public.branch_enum;
begin
  v_branch := public.internal_lohn_user_branch(p_lohn_user_id);

  return query
  select
    count(*) filter (where s.state = 'exported'),
    count(*) filter (where s.state = 'recent'),
    count(*) filter (where s.state = 'completed')
  from public.internal_lohn_review_states(v_branch) s;
end;
$$;

revoke all on function public.lohn_get_review_counts(uuid) from public;
revoke all on function public.lohn_get_review_counts(uuid) from anon;
revoke all on function public.lohn_get_review_counts(uuid) from authenticated;
grant execute on function public.lohn_get_review_counts(uuid) to service_role;

drop function public.lohn_list_reviews(uuid, text, integer, integer, text);
create function public.lohn_list_reviews(
  p_lohn_user_id uuid,
  p_state text,
  p_page integer default 1,
  p_page_size integer default 25,
  p_search text default null
)
returns table (
  items jsonb,
  total_count bigint
)
language plpgsql
security definer
set search_path = ''
stable
as $$
declare
  v_branch public.branch_enum;
  v_offset integer;
  v_search text := nullif(btrim(p_search), '');
begin
  v_branch := public.internal_lohn_user_branch(p_lohn_user_id);

  if p_state is null or p_state not in ('exported', 'recent', 'completed') then
    raise exception 'unsupported state value' using errcode = 'P0004';
  end if;
  if p_page is null or p_page < 1 then
    raise exception 'page must be >= 1' using errcode = 'P0004';
  end if;
  if p_page_size is null or p_page_size < 1 or p_page_size > 100 then
    raise exception 'page_size must be between 1 and 100' using errcode = 'P0004';
  end if;
  if v_search is not null and length(v_search) > 100 then
    raise exception 'search too long' using errcode = 'P0004';
  end if;
  if v_search is not null then
    v_search := replace(replace(replace(v_search, '\', '\\'), '%', '\%'), '_', '\_');
  end if;

  v_offset := (p_page - 1) * p_page_size;

  return query
  with filtered as (
    select s.*,
      (select l.personalnummer from public.zvoove_links l where l.applicant_id = s.applicant_id order by l.created_at desc limit 1) as personalnummer
    from public.internal_lohn_review_states(v_branch) s
    where s.state = p_state
      and public.internal_lohn_search_match(s.applicant_id, s.first_name, s.last_name, v_search)
  ),
  paged as (
    select
      f.applicant_id,
      f.first_name,
      f.last_name,
      f.personalnummer,
      f.state,
      f.exported_at,
      f.last_completed_at,
      f.last_document_export_at,
      f.new_document_count,
      f.activity_at
    from filtered f
    order by f.activity_at desc nulls last, f.applicant_id
    limit p_page_size
    offset v_offset
  )
  select
    coalesce((select jsonb_agg(row_to_json(paged)) from paged), '[]'::jsonb),
    (select count(*) from filtered);
end;
$$;

revoke all on function public.lohn_list_reviews(uuid, text, integer, integer, text) from public;
revoke all on function public.lohn_list_reviews(uuid, text, integer, integer, text) from anon;
revoke all on function public.lohn_list_reviews(uuid, text, integer, integer, text) from authenticated;
grant execute on function public.lohn_list_reviews(uuid, text, integer, integer, text) to service_role;

-- the dry-run preview as defined by lifecycle v2
create or replace function public.internal_office_lifecycle_preview(
  p_now timestamptz default now(),
  p_applicant_ids uuid[] default null
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_days integer;
  v_ret_days integer;
  v_result jsonb;
begin
  select coalesce((select s.value::integer from public.applicant_lifecycle_settings s where s.key = 'office_inactivity_archive_days'), 5) into v_days;
  select coalesce((select s.value::integer from public.applicant_lifecycle_settings s where s.key = 'retention_handoff_days'), 30) into v_ret_days;

  with exported as (
    select a.id as applicant_id,
           (select max(t.resolved_at) from public.applicant_zvoove_export_attempts t
             where t.applicant_id = a.id and t.status in ('success', 'already_current') and t.resolved_at is not null) as completed_at
    from public.applicants a
    where p_applicant_ids is null or a.id = any(p_applicant_ids)
  ),
  ex as (
    select e.applicant_id, e.completed_at,
           exists (select 1 from public.applicant_archives ar where ar.applicant_id = e.applicant_id) as archived,
           public.internal_applicant_qualifying_activity(e.applicant_id) as last_activity,
           coalesce((select s.in_flight from public.internal_applicant_export_state(e.applicant_id) s), false) as in_flight,
           public.internal_applicant_export_currency(e.applicant_id) as currency
    from exported e
    where e.completed_at is not null
  ),
  classified as (
    select ex.*,
      case
        when ex.archived then 'already_archived'
        when ex.in_flight then 'export_in_flight'
        when ex.currency <> 'current' then 'export_not_current'
        when coalesce(ex.last_activity, ex.completed_at) + make_interval(days => v_days) > p_now then 'recent_activity'
        else 'eligible'
      end as bucket
    from ex
  ),
  issues as (
    select distinct i.applicant_id
    from (select b from unnest(enum_range(null::public.branch_enum)) b) br
    cross join lateral public.internal_office_document_issue_rows(br.b, p_applicant_ids, true) i
  )
  select jsonb_build_object(
    'inactivity_days', v_days,
    'exported', (select count(*) from classified),
    'eligible', (select count(*) from classified where bucket = 'eligible'),
    'already_archived', (select count(*) from classified where bucket = 'already_archived'),
    'excluded_recent_activity', (select count(*) from classified where bucket = 'recent_activity'),
    'excluded_export_in_flight', (select count(*) from classified where bucket = 'export_in_flight'),
    'excluded_export_not_current', (select count(*) from classified where bucket = 'export_not_current'),
    'with_unresolved_document_issues', (select count(*) from classified c where c.applicant_id in (select applicant_id from issues)),
    'eligible_with_unresolved_document_issues',
      (select count(*) from classified c where c.bucket = 'eligible' and c.applicant_id in (select applicant_id from issues)),
    'retention_days', v_ret_days,
    'would_enter_retention_handoff', (
      select count(*) from public.applicant_archives ar
      where (p_applicant_ids is null or ar.applicant_id = any(p_applicant_ids))
        and ar.archived_at + make_interval(days => v_ret_days) <= p_now),
    'archived_total', (
      select count(*) from public.applicant_archives ar where p_applicant_ids is null or ar.applicant_id = any(p_applicant_ids))
  ) into v_result;

  return v_result;
end;
$$;

revoke all on function public.internal_office_lifecycle_preview(timestamptz, uuid[]) from public, anon, authenticated;
grant execute on function public.internal_office_lifecycle_preview(timestamptz, uuid[]) to service_role;

drop function if exists public.lohn_list_outstanding_requirements(uuid, integer, integer, text);
drop function if exists public.lohn_resolve_outstanding_requirement(uuid, uuid, uuid, text, text);
drop function if exists public.lohn_close_information_request(uuid, uuid, uuid, text, text);
drop function if exists public.internal_lohn_completed_since(uuid);
drop function if exists public.internal_lohn_work_states(public.branch_enum, uuid[]);
drop function if exists public.internal_lohn_outstanding_rows(public.branch_enum, uuid[]);

commit;
