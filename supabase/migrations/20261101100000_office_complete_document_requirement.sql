-- Office "Erledigt": close one outstanding Nachreichung by hand.
--
-- Office may receive a requested document through another channel (email, in
-- person). This records that ONE document requirement of ONE applicant is
-- closed, without creating a document, a Storage object or any "uploaded"
-- state: documents, requirements, reminders and communication history are
-- never touched.
--
-- Model: append-only applicant_document_requirement_completions (who, when).
-- A requirement counts as manually closed while its newest completion is not
-- older than the newest request naming its document type (Office request, or
-- a sent automatic reminder) and not older than the newest rejection of one of
-- its documents. A later request or rejection therefore re-opens it by itself.
-- internal_requirement_manually_closed is the single predicate; it feeds:
--   * applicant_has_open_document_request / applicant_open_document_request_requirement_ids
--     (the open-Nachreichung source of truth; a closed requirement no longer
--     authorizes an applicant upload through a Nachreichung link),
--   * office_get_document_update_queue (Aktualisierung list and dashboard count),
--   * claim_automatic_document_reminder (a reminder is never claimed for a closed
--     requirement, so a scheduler run racing the completion cannot send one),
--   * applicant_manually_closed_requirement_ids (read by the reminder service so
--     closed documents are left out of automatic and manual reminder lists).
-- The three redefined functions are their live definitions with only the
-- marked condition added.

create table public.applicant_document_requirement_completions (
  id uuid primary key default gen_random_uuid(),
  requirement_id uuid not null references public.applicant_document_requirements (id) on delete cascade,
  applicant_id uuid not null references public.applicants (id) on delete cascade,
  completed_at timestamptz not null default now(),
  completed_by uuid references auth.users (id) on delete set null
);

create index idx_document_requirement_completions_requirement
  on public.applicant_document_requirement_completions (requirement_id, completed_at desc);
create index idx_document_requirement_completions_applicant
  on public.applicant_document_requirement_completions (applicant_id);

alter table public.applicant_document_requirement_completions enable row level security;
revoke all on table public.applicant_document_requirement_completions from public;
revoke all on table public.applicant_document_requirement_completions from anon;
revoke all on table public.applicant_document_requirement_completions from authenticated;
revoke all on table public.applicant_document_requirement_completions from service_role;

create function public.internal_requirement_manually_closed(p_requirement_id uuid)
returns boolean
language sql
security definer
set search_path = ''
stable
as $$
  select coalesce(
    (select max(c.completed_at) from public.applicant_document_requirement_completions c
      where c.requirement_id = p_requirement_id)
    >= coalesce(
      greatest(
        (select max(case when r.reminder_type = 'automatic_reminder' then r.sent_at else r.created_at end)
           from public.applicant_document_requirements req
           join public.applicant_document_reminders r on r.applicant_id = req.applicant_id
          where req.id = p_requirement_id
            and req.document_type = any(r.missing_document_types)
            and (r.reminder_type = 'office_missing_documents_request'
                 or (r.reminder_type = 'automatic_reminder' and r.status = 'sent'))),
        (select max(d.rejected_at) from public.applicant_documents d where d.requirement_id = p_requirement_id)
      ),
      '-infinity'::timestamptz
    ),
    false
  );
$$;

revoke all on function public.internal_requirement_manually_closed(uuid) from public;
revoke all on function public.internal_requirement_manually_closed(uuid) from anon;
revoke all on function public.internal_requirement_manually_closed(uuid) from authenticated;
revoke all on function public.internal_requirement_manually_closed(uuid) from service_role;

create function public.applicant_manually_closed_requirement_ids(p_applicant_id uuid)
returns table (requirement_id uuid)
language sql
security definer
set search_path = ''
stable
as $$
  select req.id
  from public.applicant_document_requirements req
  where req.applicant_id = p_applicant_id
    and public.internal_requirement_manually_closed(req.id);
$$;

revoke all on function public.applicant_manually_closed_requirement_ids(uuid) from public;
revoke all on function public.applicant_manually_closed_requirement_ids(uuid) from anon;
revoke all on function public.applicant_manually_closed_requirement_ids(uuid) from authenticated;
grant execute on function public.applicant_manually_closed_requirement_ids(uuid) to service_role;

-- outcome: 'completed' | 'already_completed'. P0002 = not found (also another
-- branch), P0003 = not an outstanding Nachreichung.
create function public.office_complete_document_requirement(
  p_applicant_id uuid,
  p_requirement_id uuid,
  p_office_user_id uuid,
  p_office_branch public.branch_enum
)
returns table (outcome text)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_current public.document_status_enum;
begin
  if p_applicant_id is null or p_requirement_id is null or p_office_user_id is null or p_office_branch is null then
    raise exception 'applicant, requirement, office user and office branch are required' using errcode = 'P0004';
  end if;

  if not exists (
    select 1 from public.office_users u where u.id = p_office_user_id and u.branch = p_office_branch
  ) then
    raise exception 'applicant not found' using errcode = 'P0002';
  end if;

  -- Serializes concurrent completions of the same requirement.
  perform 1
  from public.applicant_document_requirements r
  join public.applicants a on a.id = r.applicant_id
  join public.applicant_profiles p on p.applicant_id = a.id
  where r.id = p_requirement_id
    and r.applicant_id = p_applicant_id
    and p.branch = p_office_branch
  for update of r;

  if not found then
    raise exception 'document requirement not found' using errcode = 'P0002';
  end if;

  if public.internal_requirement_manually_closed(p_requirement_id) then
    outcome := 'already_completed';
    return next;
    return;
  end if;

  if not exists (select 1 from public.applicants a where a.id = p_applicant_id and a.status = 'submitted')
     or not public.applicant_has_open_document_request(p_applicant_id, p_requirement_id) then
    raise exception 'requirement is not an outstanding Nachreichung' using errcode = 'P0003';
  end if;

  select d.status into v_current
  from public.applicant_documents d
  where d.requirement_id = p_requirement_id
    and d.status in ('uploaded', 'rejected', 'verified')
  order by d.uploaded_at desc, d.created_at desc
  limit 1;

  -- A supplied document awaiting review is "Nachgereicht", not outstanding.
  if v_current = 'uploaded' then
    raise exception 'requirement is not an outstanding Nachreichung' using errcode = 'P0003';
  end if;

  insert into public.applicant_document_requirement_completions (requirement_id, applicant_id, completed_by)
  values (p_requirement_id, p_applicant_id, p_office_user_id);

  outcome := 'completed';
  return next;
end;
$$;

revoke all on function public.office_complete_document_requirement(uuid, uuid, uuid, public.branch_enum) from public;
revoke all on function public.office_complete_document_requirement(uuid, uuid, uuid, public.branch_enum) from anon;
revoke all on function public.office_complete_document_requirement(uuid, uuid, uuid, public.branch_enum) from authenticated;
grant execute on function public.office_complete_document_requirement(uuid, uuid, uuid, public.branch_enum) to service_role;

-- ---------------------------------------------------------------------
-- Live definitions with ONE added condition each
-- ---------------------------------------------------------------------
create or replace function public.applicant_has_open_document_request(
  p_applicant_id uuid,
  p_requirement_id uuid
)
returns boolean
language sql
security definer
set search_path = ''
stable
as $$
  select not public.internal_requirement_manually_closed(p_requirement_id) and exists (
    select 1
    from public.applicant_document_reminders r
    join public.applicant_document_requirements req
      on req.id = p_requirement_id
     and req.applicant_id = p_applicant_id
    where r.applicant_id = p_applicant_id
      and (
        r.reminder_type = 'office_missing_documents_request'
        or (r.reminder_type = 'automatic_reminder' and r.status = 'sent')
      )
      and req.document_type = any(r.missing_document_types)
  )
  and not exists (
    select 1
    from public.applicant_documents d
    where d.requirement_id = p_requirement_id
      and d.status = 'verified'
        and not public.internal_document_lohn_rejected(d.id) -- Lohn-rejected version does not close the request
  );
$$;

create or replace function public.applicant_open_document_request_requirement_ids(
  p_applicant_id uuid
)
returns table (
  requirement_id uuid
)
language sql
security definer
set search_path = ''
stable
as $$
  select req.id as requirement_id
  from public.applicant_document_requirements req
  where req.applicant_id = p_applicant_id
    and not public.internal_requirement_manually_closed(req.id)
    and exists (
      select 1
      from public.applicant_document_reminders r
      where r.applicant_id = p_applicant_id
        and req.document_type = any(r.missing_document_types)
        and (
          r.reminder_type = 'office_missing_documents_request'
          or (
            r.reminder_type = 'automatic_reminder'
            and r.status = 'sent'
            and exists (
              select 1
              from public.applicants a
              where a.id = p_applicant_id
                and a.status = 'submitted'
            )
          )
        )
    )
    and not exists (
      select 1
      from public.applicant_documents d
      where d.requirement_id = req.id
        and d.status = 'verified'
        and not public.internal_document_lohn_rejected(d.id) -- Lohn-rejected version does not close the request
    );
$$;

create or replace function public.office_get_document_update_queue(
  p_office_branch public.branch_enum default null
)
returns table (
  applicant_id uuid,
  first_name text,
  last_name text,
  needs_review boolean,
  notification_failed boolean,
  last_activity_at timestamptz,
  documents jsonb,
  workflow_status text
)
language plpgsql
security definer
set search_path = ''
stable
as $$
begin
  if p_office_branch is null then
    raise exception 'office branch is required' using errcode = 'P0004';
  end if;

  return query
  with items as (
    select
      a.id as applicant_id,
      p.first_name,
      p.last_name,
      req.id as requirement_id,
      req.document_type,
      cur.status as cur_status,
      cur.uploaded_at as cur_uploaded_at,
      cur.rejected_at as cur_rejected_at,
      rq.created_at as request_at,
      rq.status as request_status,
      rq.last_attempt_at as request_attempt_at,
      pred.rejected_at as pred_rejected_at,
      public.internal_requirement_manually_closed(req.id) as manually_closed
    from public.applicants a
    join public.applicant_profiles p on p.applicant_id = a.id
    join public.applicant_document_requirements req on req.applicant_id = a.id
    left join lateral (
      select
        case when d.status = 'verified' and ck.decision = 'rejected' then 'rejected'::public.document_status_enum
             else d.status end as status,
        d.uploaded_at,
        case when d.status = 'verified' and ck.decision = 'rejected' then ck.checked_at
             else d.rejected_at end as rejected_at
      from public.applicant_documents d
      left join public.lohn_document_checks ck on ck.applicant_document_id = d.id
      where d.requirement_id = req.id
        and d.status in ('uploaded', 'rejected', 'verified')
      order by d.uploaded_at desc, d.created_at desc
      limit 1
    ) cur on true
    left join lateral (
      select r.created_at, r.status, r.last_attempt_at
      from public.applicant_document_reminders r
      where r.applicant_id = a.id
        and r.reminder_type = 'office_missing_documents_request'
        and req.document_type = any(r.missing_document_types)
      order by r.created_at desc
      limit 1
    ) rq on true
    left join lateral (
      select max(d.rejected_at) as rejected_at
      from public.applicant_documents d
      where d.requirement_id = req.id
        and d.status = 'superseded'
        and d.rejected_at is not null
    ) pred on true
    where a.status = 'submitted'
      and p.branch = p_office_branch
      and not public.is_retired_document_type(req.document_type)
      and cur.status is distinct from 'verified'
  ),
  classified as (
    select
      i.*,
      case
        when i.cur_status = 'rejected' then 'waiting'
        when i.cur_status is null and i.request_at is not null then 'waiting'
        when i.cur_status = 'uploaded'
             and (i.request_at < i.cur_uploaded_at or i.pred_rejected_at is not null)
          then 'submitted'
        else null
      end as state
    from items i
  ),
  listed as (
    select
      c.*,
      (c.state = 'waiting'
        and (c.request_status = 'failed'
             or (c.request_status = 'claimed'
                 and c.request_attempt_at < now() - interval '30 minutes'))) as failed,
      case
        when c.state = 'submitted' then c.cur_uploaded_at
        else greatest(c.cur_rejected_at, c.request_at)
      end as since
    from classified c
    where c.state is not null
      -- Office closed this Nachreichung by hand: it is no longer outstanding.
      and not (c.state = 'waiting' and c.manually_closed)
  ),
  agg as (
    select
      l.applicant_id,
      l.first_name,
      l.last_name,
      bool_or(l.state = 'submitted') as needs_review,
      bool_or(l.failed) as notification_failed,
      max(l.since) as last_activity_at,
      jsonb_agg(
        jsonb_build_object(
          'requirement_id', l.requirement_id,
          'document_type', l.document_type,
          'state', l.state,
          'notification_failed', l.failed,
          'since', l.since
        )
        order by (l.state = 'submitted') desc, l.since desc nulls last, l.document_type
      ) as documents
    from listed l
    group by l.applicant_id, l.first_name, l.last_name
  ),
  manual as (
    select a.id as applicant_id, p.first_name, p.last_name,
           w.status::text as status, w.updated_at
    from public.applicants a
    join public.applicant_profiles p on p.applicant_id = a.id
    join public.applicant_office_workflow w on w.applicant_id = a.id
    where a.status = 'submitted'
      and p.branch = p_office_branch
      and w.status in ('missing_info_requested', 'supplied')
  )
  select
    coalesce(g.applicant_id, m.applicant_id),
    coalesce(g.first_name, m.first_name),
    coalesce(g.last_name, m.last_name),
    coalesce(g.needs_review, false) or coalesce(m.status = 'supplied', false),
    coalesce(g.notification_failed, false),
    greatest(g.last_activity_at, m.updated_at),
    coalesce(g.documents, '[]'::jsonb),
    m.status
  from agg g
  full join manual m on m.applicant_id = g.applicant_id
  order by coalesce(g.needs_review, false) or coalesce(m.status = 'supplied', false) desc,
           coalesce(g.notification_failed, false) desc,
           greatest(g.last_activity_at, m.updated_at) desc nulls last,
           coalesce(g.applicant_id, m.applicant_id);
end;
$$;

CREATE OR REPLACE FUNCTION public.claim_automatic_document_reminder(p_applicant_id uuid, p_category text, p_recipient_email text, p_missing_document_types text[])
 RETURNS TABLE(reminder_id uuid)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_trimmed_email text;
  v_new_id uuid;
begin
  if p_category not in ('standard', 'infection_protection') then
    raise exception 'invalid reminder category'
      using errcode = 'P0004';
  end if;

  v_trimmed_email := lower(btrim(p_recipient_email));
  if v_trimmed_email is null or v_trimmed_email = '' then
    raise exception 'recipient email is required'
      using errcode = 'P0004';
  end if;

  if p_missing_document_types is null or array_length(p_missing_document_types, 1) is null then
    raise exception 'missing document types are required'
      using errcode = 'P0004';
  end if;

  if not exists (select 1 from public.applicants where id = p_applicant_id) then
    raise exception 'applicant not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  -- Serialize against office_suppress_applicant_onboarding, which holds
  -- FOR UPDATE on this applicants row: KEY SHARE waits for an in-flight
  -- suppression to commit and does not block ordinary applicant updates.
  -- The check below is a separate statement, so it sees that commit.
  perform 1 from public.applicants where id = p_applicant_id for key share;

  if exists (
    select 1 from public.applicant_onboarding_suppressions sup where sup.applicant_id = p_applicant_id
  ) then
    return;
  end if;

  -- Office closed one of these documents by hand (Erledigt) after the caller
  -- computed its list: claim nothing. The next run recomputes without it, so
  -- no reminder is ever recorded or sent for a closed requirement.
  if exists (
    select 1
    from public.applicant_document_requirements req
    where req.applicant_id = p_applicant_id
      and req.document_type = any(p_missing_document_types)
      and public.internal_requirement_manually_closed(req.id)
  ) then
    return;
  end if;

  -- Reap scoped to this exact category — a stale 'standard' claim is
  -- never reaped (or prevented from reaping) by an 'infection_protection'
  -- claim attempt for the same applicant, and vice versa.
  update public.applicant_document_reminders
  set status = 'failed'
  where applicant_id = p_applicant_id
    and reminder_type = 'automatic_reminder'
    and reminder_category = p_category
    and status = 'claimed'
    and created_at < now() - public.automatic_reminder_claim_staleness_threshold();

  begin
    insert into public.applicant_document_reminders (
      applicant_id, sent_by, reminder_type, reminder_category, status, recipient_email, missing_document_types
    )
    values (
      p_applicant_id, null, 'automatic_reminder', p_category, 'claimed', v_trimmed_email, p_missing_document_types
    )
    returning id into v_new_id;
  exception
    when unique_violation then
      return;
  end;

  reminder_id := v_new_id;
  return next;
end;
$function$;
