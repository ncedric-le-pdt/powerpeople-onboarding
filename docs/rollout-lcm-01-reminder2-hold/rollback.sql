-- Rollback of 20261130000000_reminder2_archive_hold.sql: the bodies of 20261125090000 (auto-archive due list)
-- and 20261128100000 (automatic reminder claim) again, and the hold function is dropped. No data is changed.
--
-- READ FIRST, effect on applicants the hold is protecting at that moment:
--   * every one of them whose five days have passed is archived by the next archive run (03:30);
--   * Reminder 2 is then not sent to them (archived applicants are not reminder candidates);
--   * a failed Reminder 2 is retried every 15 minutes again.
-- Applicants archived or reminded meanwhile stay as they are. Run block 3 of verify.sql first to see who is held.
-- Apply: psql -v ON_ERROR_STOP=1 (the script carries its own transaction). Do not run during the 03:30 run.
begin;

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
  order by x.completed_at, a.id;
$$;

revoke all on function public.internal_applicants_due_for_auto_archive(timestamptz, integer, uuid[]) from public, anon, authenticated, service_role;

create or replace function public.claim_automatic_document_reminder(p_applicant_id uuid, p_category text, p_recipient_email text, p_missing_document_types text[])
 returns table(reminder_id uuid)
 language plpgsql
 security definer
 set search_path to ''
as $function$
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
    select 1 from (select s0.applicant_id from public.applicant_onboarding_suppressions s0 union all select o0.applicant_id from public.applicant_operational_outcomes o0 union all select ar0.applicant_id from public.applicant_archives ar0) sup where sup.applicant_id = p_applicant_id
  ) then
    return;
  end if;

  -- Reminder 2 needs the successful Reminder 1 of the new schedule as its anchor.
  if p_category = 'infection_protection' and not exists (
    select 1
    from public.applicant_document_reminders f
    where f.applicant_id = p_applicant_id
      and f.reminder_type = 'automatic_reminder'
      and f.reminder_category = 'standard'
      and f.status = 'sent'
      and f.schedule_version = 2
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

  -- Reap scoped to this exact category: a stale claim of one step never
  -- affects the other step.
  update public.applicant_document_reminders
  set status = 'failed'
  where applicant_id = p_applicant_id
    and reminder_type = 'automatic_reminder'
    and reminder_category = p_category
    and status = 'claimed'
    and created_at < now() - public.automatic_reminder_claim_staleness_threshold();

  begin
    insert into public.applicant_document_reminders (
      applicant_id, sent_by, reminder_type, reminder_category, status, recipient_email, missing_document_types, schedule_version
    )
    values (
      p_applicant_id, null, 'automatic_reminder', p_category, 'claimed', v_trimmed_email, p_missing_document_types, 2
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

revoke all on function public.claim_automatic_document_reminder(uuid, text, text, text[]) from public, anon, authenticated;
grant execute on function public.claim_automatic_document_reminder(uuid, text, text, text[]) to service_role;

drop function public.internal_applicant_reminder2_hold_until(uuid);

commit;
