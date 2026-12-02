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

drop function if exists public.lohn_list_outstanding_requirements(uuid, integer, integer, text);
drop function if exists public.lohn_resolve_outstanding_requirement(uuid, uuid, uuid, text, text);
drop function if exists public.lohn_close_information_request(uuid, uuid, uuid, text, text);
drop function if exists public.internal_lohn_completed_since(uuid);
drop function if exists public.internal_lohn_work_states(public.branch_enum, uuid[]);
drop function if exists public.internal_lohn_outstanding_rows(public.branch_enum, uuid[]);

commit;
