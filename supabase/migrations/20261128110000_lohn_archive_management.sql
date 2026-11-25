-- Archive management belongs to Lohn.
--
-- Until now Lohn could only READ Archiv / Aufbewahrung / Löschprüfung (lohn_list_archived_applicants,
-- lohn_get_archive_overview, lohn_get_archived_applicant_detail). The three write operations lived in
-- Office and check the caller against office_users:
--   office_archive_applicant          -> lohn_archive_applicant           ("Archivieren")
--   office_restore_applicant          -> lohn_restore_applicant           ("Wiederherstellen")
--   office_resolve_retention_review   -> lohn_resolve_retention_review    ("Prüfung abschließen")
--
-- Each Lohn function resolves the caller's branch from lohn_users inside the database
-- (internal_lohn_user_branch, 42501 for anyone who is not a Lohn user, so a caller can neither pass a
-- branch nor act as Office) and then performs exactly what the Office function does for that branch:
-- same checks, same outcomes, same error codes (P0002 not found / another branch, P0004 invalid
-- input), same shared lifecycle steps (internal_archive_applicant, internal_close_archive_period,
-- internal_retention_review_outstanding, internal_office_open_issues). The bodies are the live Office
-- bodies with only the caller check replaced; no lifecycle rule, retention calculation, timer or
-- setting changes, and nothing here deletes data or enables the retention handoff.
--
-- The acting Lohn user id is recorded in the existing actor columns (all reference auth.users, and
-- lohn_users.id is an auth user), so the audit trail keeps working. A retention review completed by
-- Lohn is stored with resolution_kind 'office' (the existing "completed by staff" kind; the CHECK
-- stays as is); resolved_by identifies the Lohn user.
--
-- The Office functions remain in the database but nothing in the Office application calls them any
-- more (their server actions and routes are removed); they are only reachable by the service role.

create function public.lohn_archive_applicant(
  p_lohn_user_id uuid,
  p_applicant_id uuid,
  p_reason text
)
returns table (outcome text)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_branch public.branch_enum;
  v_reason text := nullif(btrim(p_reason), '');
begin
  v_branch := public.internal_lohn_user_branch(p_lohn_user_id);

  if p_applicant_id is null then
    raise exception 'applicant is required' using errcode = 'P0004';
  end if;
  if v_reason is null then
    raise exception 'a reason is required' using errcode = 'P0004';
  end if;
  if length(v_reason) > 500 then
    raise exception 'reason too long' using errcode = 'P0004';
  end if;

  if not exists (
    select 1
    from public.applicants a
    join public.applicant_profiles p on p.applicant_id = a.id
    where a.id = p_applicant_id and p.branch = v_branch
  ) then
    raise exception 'applicant not found' using errcode = 'P0002';
  end if;

  outcome := public.internal_archive_applicant(p_applicant_id, 'manual', p_lohn_user_id, v_reason);
  return next;
end;
$$;

revoke all on function public.lohn_archive_applicant(uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.lohn_archive_applicant(uuid, uuid, text) to service_role;

create function public.lohn_restore_applicant(
  p_lohn_user_id uuid,
  p_applicant_id uuid
)
returns table (outcome text)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_branch public.branch_enum;
  v_period timestamptz;
begin
  v_branch := public.internal_lohn_user_branch(p_lohn_user_id);

  if p_applicant_id is null then
    raise exception 'applicant is required' using errcode = 'P0004';
  end if;

  perform 1
  from public.applicants a
  join public.applicant_profiles p on p.applicant_id = a.id
  where a.id = p_applicant_id and p.branch = v_branch
  for update of a;
  if not found then
    raise exception 'applicant not found' using errcode = 'P0002';
  end if;

  v_period := public.internal_close_archive_period(p_applicant_id, 'restored', p_lohn_user_id, null);

  if v_period is null then
    outcome := 'not_archived';
    return next;
    return;
  end if;

  insert into public.applicant_office_activity_events (applicant_id, event_type, actor, source_table)
  values (p_applicant_id, 'restored', p_lohn_user_id, 'applicant_archive_events');

  outcome := 'restored';
  return next;
end;
$$;

revoke all on function public.lohn_restore_applicant(uuid, uuid) from public, anon, authenticated;
grant execute on function public.lohn_restore_applicant(uuid, uuid) to service_role;

create function public.lohn_resolve_retention_review(
  p_lohn_user_id uuid,
  p_applicant_id uuid,
  p_note text
)
returns table (outcome text)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_branch public.branch_enum;
  v_note text := nullif(btrim(p_note), '');
  v_period timestamptz;
  v_snapshot jsonb;
begin
  v_branch := public.internal_lohn_user_branch(p_lohn_user_id);

  if p_applicant_id is null then
    raise exception 'applicant is required' using errcode = 'P0004';
  end if;
  if v_note is null then
    raise exception 'a note is required' using errcode = 'P0004';
  end if;
  if length(v_note) > 500 then
    raise exception 'note too long' using errcode = 'P0004';
  end if;

  perform 1
  from public.applicants a
  join public.applicant_profiles p on p.applicant_id = a.id
  where a.id = p_applicant_id and p.branch = v_branch
  for update of a;
  if not found then
    raise exception 'applicant not found' using errcode = 'P0002';
  end if;

  select ar.archived_at into v_period from public.applicant_archives ar where ar.applicant_id = p_applicant_id;
  if v_period is null then
    outcome := 'not_archived';
    return next;
    return;
  end if;

  if exists (
    select 1 from public.applicant_retention_reviews r
    where r.applicant_id = p_applicant_id and r.period_archived_at = v_period and r.status = 'resolved'
  ) then
    outcome := 'already_resolved';
    return next;
    return;
  end if;

  if not public.internal_retention_review_outstanding(p_applicant_id) then
    outcome := 'not_outstanding';
    return next;
    return;
  end if;

  select coalesce(jsonb_agg(jsonb_build_object(
           'source', i.source, 'document_type', i.document_type, 'state', i.state, 'reason', i.reason)
           order by i.source, i.document_type), '[]'::jsonb)
    into v_snapshot
  from public.internal_office_open_issues(array[p_applicant_id], true) i;

  insert into public.applicant_retention_reviews as r
    (applicant_id, period_archived_at, status, issues_snapshot, resolution_kind, resolved_by, resolved_at, resolution_note, closed_at)
  values
    (p_applicant_id, v_period, 'resolved', v_snapshot, 'office', p_lohn_user_id, now(), v_note, now())
  on conflict (applicant_id, period_archived_at) do update
    set status = 'resolved', issues_snapshot = excluded.issues_snapshot, resolution_kind = 'office',
        resolved_by = excluded.resolved_by, resolved_at = excluded.resolved_at,
        resolution_note = excluded.resolution_note, closed_at = excluded.closed_at
    where r.status = 'open';

  -- only the system hold of THIS review; legal holds are never touched
  update public.applicant_retention_holds h
  set released_at = now(), released_by = p_lohn_user_id
  where h.applicant_id = p_applicant_id
    and h.kind = 'retention_review'
    and h.period_archived_at = v_period
    and h.released_at is null;

  outcome := 'resolved';
  return next;
end;
$$;

revoke all on function public.lohn_resolve_retention_review(uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.lohn_resolve_retention_review(uuid, uuid, text) to service_role;
