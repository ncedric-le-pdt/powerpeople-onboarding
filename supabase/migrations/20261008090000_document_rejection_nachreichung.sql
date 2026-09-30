-- Office document rejection opens Nachreichung for that document and
-- notifies the applicant (one Office click instead of two).
--
-- Before this migration a rejection only flipped the document to
-- 'rejected' (office_reject_applicant_document); the applicant saw the
-- reason only if they happened to open the portal, and a *submitted*
-- applicant could not replace the file until Office separately sent a
-- "Nachreichung anfordern" request. This migration folds the two steps
-- together by reusing the #61 mechanism instead of duplicating it:
--
--   * "access open"   = an applicant_document_reminders row of type
--     'office_missing_documents_request' naming the document type
--     (applicant_has_open_document_request / _requirement_ids read
--     exactly that; both are unchanged by this migration);
--   * "secure link"   = the existing single-live-token reminder recovery
--     token (create_applicant_reminder_recovery_token), minted by the
--     application layer, unchanged;
--   * "audit"         = the same reminder row, shown in the existing
--     Kommunikationsverlauf.
--
-- What is new is only the atomic pairing and its idempotency:
--
--   1) applicant_document_reminders.rejected_document_id — links the
--      reminder row to the exact document *version* whose rejection
--      caused it (documents are versioned by row: a replacement is a new
--      applicant_documents row). A partial unique index on it makes
--      "one notification per rejected document version" a database
--      guarantee, so no retry, double click or replayed server action can
--      create a second row / second link.
--   2) applicant_document_reminders.last_attempt_at — start of the
--      current send attempt; lets a crashed attempt (row stuck in
--      'claimed') be detected as stale and re-claimed, without touching
--      created_at (the audit timestamp).
--   3) office_reject_document_and_request_replacement — rejects the
--      document AND records the reminder row (status 'claimed') in ONE
--      transaction. Rejection and opened access therefore commit or roll
--      back together; the email is deliberately NOT part of it (it is an
--      external side effect). A repeated call for an already rejected
--      document is a replay, not an error: it returns the existing
--      notification and only asks the caller to send if that earlier
--      attempt failed or went stale.
--   4) office_retry_document_rejection_notification — explicit Office
--      retry for a notification that failed or went stale.
--   5) finalize_document_rejection_notification — claimed -> sent/failed,
--      recording the recovery token on success.
--   6) office_list_unsent_rejection_notifications — which currently
--      rejected documents still owe the applicant an email.
--
-- Nothing here touches the applicant workflow (office_workflow_status),
-- the Zvoove export RPCs, the automatic reminder job, or the recovery
-- token functions. office_reject_applicant_document remains as-is (it
-- rejects without notifying) and is no longer called by the application.

-- ---------------------------------------------------------------------
-- 1) + 2) columns, index
-- ---------------------------------------------------------------------
alter table public.applicant_document_reminders
  add column rejected_document_id uuid
    references public.applicant_documents (id) on delete set null,
  add column last_attempt_at timestamptz not null default now();

alter table public.applicant_document_reminders
  add constraint applicant_document_reminders_rejected_document_is_manual
    check (rejected_document_id is null or reminder_type = 'office_missing_documents_request');

create unique index applicant_document_reminders_one_per_rejected_document
  on public.applicant_document_reminders (rejected_document_id)
  where rejected_document_id is not null;

grant select (rejected_document_id, last_attempt_at)
on public.applicant_document_reminders to service_role;

-- ---------------------------------------------------------------------
-- internal_reclaim_rejection_notification
-- ---------------------------------------------------------------------
-- Shared by the replay path of the reject RPC and the explicit retry RPC.
-- Locks the notification row, then re-claims it only when the previous
-- attempt failed or went stale (a 'claimed' row older than the same 30
-- minute threshold the automatic reminders use). A fresh 'claimed' row is
-- an attempt still in flight; a 'sent' row is done — neither is re-sent.
-- Zero rows = no notification exists for this document.
create function public.internal_reclaim_rejection_notification(p_document_id uuid)
returns table (
  reminder_id uuid,
  recipient_email text,
  should_notify boolean
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id uuid;
  v_status text;
  v_email text;
  v_last_attempt timestamptz;
  v_claim boolean;
begin
  select r.id, r.status, r.recipient_email, r.last_attempt_at
    into v_id, v_status, v_email, v_last_attempt
  from public.applicant_document_reminders r
  where r.rejected_document_id = p_document_id
  for update;

  if not found then
    return;
  end if;

  v_claim := v_status = 'failed'
    or (v_status = 'claimed' and v_last_attempt < now() - interval '30 minutes');

  if v_claim then
    update public.applicant_document_reminders
    set status = 'claimed', last_attempt_at = now(), sent_at = null
    where id = v_id;
  end if;

  reminder_id := v_id;
  recipient_email := v_email;
  should_notify := v_claim;
  return next;
end;
$$;

revoke all on function public.internal_reclaim_rejection_notification(uuid) from public;
revoke all on function public.internal_reclaim_rejection_notification(uuid) from anon;
revoke all on function public.internal_reclaim_rejection_notification(uuid) from authenticated;
revoke all on function public.internal_reclaim_rejection_notification(uuid) from service_role;

-- ---------------------------------------------------------------------
-- 3) office_reject_document_and_request_replacement
-- ---------------------------------------------------------------------
create function public.office_reject_document_and_request_replacement(
  p_applicant_id uuid,
  p_document_id uuid,
  p_office_user_id uuid,
  p_rejection_reason text,
  p_office_branch public.branch_enum default null
)
returns table (
  reminder_id uuid,
  recipient_email text,
  document_type text,
  rejection_reason text,
  should_notify boolean
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_status public.document_status_enum;
  v_document_type text;
  v_stored_reason text;
  v_trimmed_reason text;
  v_applicant_status public.applicant_status_enum;
  v_applicant_email text;
  v_new_id uuid;
  v_claim record;
begin
  if p_office_branch is null then
    raise exception 'office branch is required' using errcode = 'P0004';
  end if;

  -- Row lock: a concurrent call for the same document waits here and then
  -- sees this call's committed result (status 'rejected') as a replay.
  select d.status, d.document_type, d.rejection_reason
    into v_status, v_document_type, v_stored_reason
  from public.applicant_documents d
  join public.applicant_profiles p on p.applicant_id = d.applicant_id
  where d.id = p_document_id
    and d.applicant_id = p_applicant_id
    and p.branch = p_office_branch
  for update of d;

  if not found then
    raise exception 'document not found for %', p_document_id
      using errcode = 'P0002';
  end if;

  if v_status = 'rejected' then
    -- Replay of a rejection that already carries a notification (browser
    -- retry, double click, server-action retry). A rejection that predates
    -- this feature has no notification row and stays a stale-state error.
    select c.reminder_id, c.recipient_email, c.should_notify
      into v_claim
    from public.internal_reclaim_rejection_notification(p_document_id) c;

    if v_claim.reminder_id is null then
      raise exception 'document is not in a reviewable state'
        using errcode = 'P0003';
    end if;

    reminder_id := v_claim.reminder_id;
    recipient_email := v_claim.recipient_email;
    document_type := v_document_type;
    rejection_reason := v_stored_reason;
    should_notify := v_claim.should_notify;
    return next;
    return;
  end if;

  if v_status <> 'uploaded' then
    raise exception 'document is not in a reviewable state'
      using errcode = 'P0003';
  end if;

  v_trimmed_reason := btrim(p_rejection_reason);
  if v_trimmed_reason is null or v_trimmed_reason = '' then
    raise exception 'rejection reason is required'
      using errcode = 'P0004';
  end if;

  if char_length(v_trimmed_reason) > 1000 then
    raise exception 'rejection reason is too long'
      using errcode = 'P0004';
  end if;

  update public.applicant_documents
  set
    status = 'rejected',
    rejected_at = now(),
    rejection_reason = v_trimmed_reason,
    rejected_by = p_office_user_id
  where id = p_document_id;

  document_type := v_document_type;
  rejection_reason := v_trimmed_reason;

  select a.status, lower(btrim(a.email))
    into v_applicant_status, v_applicant_email
  from public.applicants a
  where a.id = p_applicant_id;

  -- Only an applicant who can still act on the request is notified and
  -- granted access (completed/archived applicants cannot upload; the
  -- rejection itself stands either way).
  if v_applicant_status in ('in_progress', 'submitted')
     and v_applicant_email is not null and v_applicant_email <> '' then
    insert into public.applicant_document_reminders (
      applicant_id, sent_by, reminder_type, status, recipient_email,
      missing_document_types, rejected_document_id
    )
    values (
      p_applicant_id, p_office_user_id, 'office_missing_documents_request', 'claimed',
      v_applicant_email, array[v_document_type], p_document_id
    )
    returning id into v_new_id;

    reminder_id := v_new_id;
    recipient_email := v_applicant_email;
    should_notify := true;
  else
    reminder_id := null;
    recipient_email := null;
    should_notify := false;
  end if;

  return next;
end;
$$;

revoke all on function public.office_reject_document_and_request_replacement(uuid, uuid, uuid, text, public.branch_enum) from public;
revoke all on function public.office_reject_document_and_request_replacement(uuid, uuid, uuid, text, public.branch_enum) from anon;
revoke all on function public.office_reject_document_and_request_replacement(uuid, uuid, uuid, text, public.branch_enum) from authenticated;
grant execute on function public.office_reject_document_and_request_replacement(uuid, uuid, uuid, text, public.branch_enum) to service_role;

-- ---------------------------------------------------------------------
-- 4) office_retry_document_rejection_notification
-- ---------------------------------------------------------------------
create function public.office_retry_document_rejection_notification(
  p_applicant_id uuid,
  p_document_id uuid,
  p_office_branch public.branch_enum default null
)
returns table (
  reminder_id uuid,
  recipient_email text,
  document_type text,
  rejection_reason text,
  should_notify boolean
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_status public.document_status_enum;
  v_document_type text;
  v_stored_reason text;
  v_claim record;
begin
  if p_office_branch is null then
    raise exception 'office branch is required' using errcode = 'P0004';
  end if;

  select d.status, d.document_type, d.rejection_reason
    into v_status, v_document_type, v_stored_reason
  from public.applicant_documents d
  join public.applicant_profiles p on p.applicant_id = d.applicant_id
  where d.id = p_document_id
    and d.applicant_id = p_applicant_id
    and p.branch = p_office_branch
  for update of d;

  if not found then
    raise exception 'document not found for %', p_document_id
      using errcode = 'P0002';
  end if;

  -- A document that was replaced or verified meanwhile no longer needs
  -- its rejection email.
  if v_status <> 'rejected' then
    raise exception 'document is not in a reviewable state'
      using errcode = 'P0003';
  end if;

  select c.reminder_id, c.recipient_email, c.should_notify
    into v_claim
  from public.internal_reclaim_rejection_notification(p_document_id) c;

  if v_claim.reminder_id is null then
    raise exception 'document is not in a reviewable state'
      using errcode = 'P0003';
  end if;

  reminder_id := v_claim.reminder_id;
  recipient_email := v_claim.recipient_email;
  document_type := v_document_type;
  rejection_reason := v_stored_reason;
  should_notify := v_claim.should_notify;
  return next;
end;
$$;

revoke all on function public.office_retry_document_rejection_notification(uuid, uuid, public.branch_enum) from public;
revoke all on function public.office_retry_document_rejection_notification(uuid, uuid, public.branch_enum) from anon;
revoke all on function public.office_retry_document_rejection_notification(uuid, uuid, public.branch_enum) from authenticated;
grant execute on function public.office_retry_document_rejection_notification(uuid, uuid, public.branch_enum) to service_role;

-- ---------------------------------------------------------------------
-- 5) finalize_document_rejection_notification
-- ---------------------------------------------------------------------
-- Only ever transitions FROM 'claimed' and only rows created for a
-- rejection: finalizing twice (or finalizing a foreign reminder) raises
-- P0002, same contract as finalize_automatic_document_reminder.
create function public.finalize_document_rejection_notification(
  p_reminder_id uuid,
  p_status text,
  p_recovery_token_id uuid
)
returns table (
  reminder_id uuid
)
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_status not in ('sent', 'failed') then
    raise exception 'invalid finalize status'
      using errcode = 'P0004';
  end if;

  update public.applicant_document_reminders
  set
    status = p_status,
    sent_at = case when p_status = 'sent' then now() else null end,
    recovery_token_id = coalesce(p_recovery_token_id, recovery_token_id)
  where id = p_reminder_id
    and rejected_document_id is not null
    and status = 'claimed';

  if not found then
    raise exception 'notification claim not found or already finalized'
      using errcode = 'P0002';
  end if;

  reminder_id := p_reminder_id;
  return next;
end;
$$;

revoke all on function public.finalize_document_rejection_notification(uuid, text, uuid) from public;
revoke all on function public.finalize_document_rejection_notification(uuid, text, uuid) from anon;
revoke all on function public.finalize_document_rejection_notification(uuid, text, uuid) from authenticated;
grant execute on function public.finalize_document_rejection_notification(uuid, text, uuid) to service_role;

-- ---------------------------------------------------------------------
-- 6) office_list_unsent_rejection_notifications
-- ---------------------------------------------------------------------
-- Currently rejected documents whose notification failed or went stale.
-- A 'claimed' row younger than the staleness threshold is an attempt in
-- flight and deliberately not listed.
create function public.office_list_unsent_rejection_notifications(
  p_applicant_id uuid,
  p_office_branch public.branch_enum default null
)
returns table (
  document_id uuid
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

  if not exists (
    select 1
    from public.applicants a
    join public.applicant_profiles p on p.applicant_id = a.id
    where a.id = p_applicant_id
      and p.branch = p_office_branch
  ) then
    raise exception 'applicant not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  return query
  select r.rejected_document_id
  from public.applicant_document_reminders r
  join public.applicant_documents d on d.id = r.rejected_document_id
  where r.applicant_id = p_applicant_id
    and d.status = 'rejected'
    and (
      r.status = 'failed'
      or (r.status = 'claimed' and r.last_attempt_at < now() - interval '30 minutes')
    );
end;
$$;

revoke all on function public.office_list_unsent_rejection_notifications(uuid, public.branch_enum) from public;
revoke all on function public.office_list_unsent_rejection_notifications(uuid, public.branch_enum) from anon;
revoke all on function public.office_list_unsent_rejection_notifications(uuid, public.branch_enum) from authenticated;
grant execute on function public.office_list_unsent_rejection_notifications(uuid, public.branch_enum) to service_role;
