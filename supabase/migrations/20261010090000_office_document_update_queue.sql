-- Office dashboard "Aktualisierung": work queue of applicants whose
-- documents need Nachreichung attention.
--
-- Why the card was empty: it summed the workflow statuses
-- missing_info_requested + supplied, but #61 (Nachreichung requests) and
-- #69 (reject + request replacement) deliberately never touch
-- applicant_office_workflow — an applicant stays e.g. 'exported' while a
-- document is re-requested. Nothing ever wrote those two statuses.
--
-- This migration adds NO table, column or status. The queue is derived,
-- read-only, from rows #61/#69 already persist:
--
--   per document requirement (one row per applicant_document_requirements):
--     current = the requirement's newest document that is not superseded /
--               pending_upload (uploaded | rejected | verified)
--     request = the newest 'office_missing_documents_request' reminder
--               naming the requirement's document_type (#61 manual request
--               and #69 rejection notification are the same row type)
--
--     verified current document           -> closed, never listed
--     current 'rejected'                  -> 'waiting'   (Nachreichung offen)
--     no current doc, a request exists    -> 'waiting'
--     current 'uploaded' AND (a request was created before that upload
--          OR a superseded predecessor carries rejected_at)
--                                         -> 'submitted' (Nachgereicht)
--     anything else (normal first upload) -> not listed
--
--   notification_failed: the requirement is 'waiting' and its newest
--   request row is 'failed', or 'claimed' longer than the 30 minute
--   staleness threshold #69 uses (same predicate as
--   office_list_unsent_rejection_notifications).
--
-- One output row per applicant with a jsonb array of the affected
-- documents, so an applicant is never duplicated. Applicants Office put
-- into the manual workflow status missing_info_requested / supplied
-- (workflow card, a pre-existing feature) are included too, with an empty
-- document list and workflow_status set, so that feature stays visible. Not filtered by
-- applicant_office_workflow.status. Restricted to applicants.status =
-- 'submitted' like every other dashboard section, and to the caller's
-- branch (p_office_branch is required, supplied by the server from the
-- Office session). Retired document types are ignored.

create function public.office_get_document_update_queue(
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
      req.document_type,
      cur.status as cur_status,
      cur.uploaded_at as cur_uploaded_at,
      cur.rejected_at as cur_rejected_at,
      rq.created_at as request_at,
      rq.status as request_status,
      rq.last_attempt_at as request_attempt_at,
      pred.rejected_at as pred_rejected_at
    from public.applicants a
    join public.applicant_profiles p on p.applicant_id = a.id
    join public.applicant_document_requirements req on req.applicant_id = a.id
    left join lateral (
      select d.status, d.uploaded_at, d.rejected_at
      from public.applicant_documents d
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

revoke all on function public.office_get_document_update_queue(public.branch_enum) from public;
revoke all on function public.office_get_document_update_queue(public.branch_enum) from anon;
revoke all on function public.office_get_document_update_queue(public.branch_enum) from authenticated;
grant execute on function public.office_get_document_update_queue(public.branch_enum) to service_role;
