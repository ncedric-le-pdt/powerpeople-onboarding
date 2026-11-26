-- LCM-01 standalone correction: protect an outstanding Reminder 2 from premature automatic archiving.
--
-- Problem: automatic archiving becomes eligible 5 days after the last qualifying activity, Reminder 2 is due
-- 5 days after Reminder 1 (about 6 days after submission). An exported, quiet applicant was archived before
-- Reminder 2 could be sent.
--
-- Change (nothing else):
--   1. internal_applicant_reminder2_hold_until (new): the end of a bounded, computed hold. Null = no hold.
--        Reminder 2 not sent (no row or only failed rows)  Reminder 1 sent_at + 7 days
--        Reminder 2 claimed (sending or unresolved)        claim + 3 days
--        Reminder 2 sent                                   sent_at + 3 days
--        every case                                        never later than submitted_at + 21 days
--      Only for a submitted applicant with a sent schedule-2 Reminder 1, a still outstanding Infektionsschutz
--      requirement, no suppression or outcome and no explicit restore since Reminder 1.
--   2. internal_applicants_due_for_auto_archive: one added condition (the hold has ended). The inactivity
--      threshold, export currency, partial-export block and archive step are unchanged. Manual archiving does
--      not use this function.
--   3. claim_automatic_document_reminder: a new Reminder 2 attempt waits 12 hours after a failed one to the
--      same address. Unresolved ('claimed') handling is unchanged. Temporary measure until the full retry
--      architecture of LCM-01.
--
-- No table, column, row, setting or signature changes. Independent of the ADM-01 migration 20261129090000
-- (disjoint objects), so the two give the same result in either order.
-- Apply in one transaction: psql -1 -v ON_ERROR_STOP=1.
-- Preflight, rollback and verification: docs/rollout-lcm-01-reminder2-hold/.

create function public.internal_applicant_reminder2_hold_until(p_applicant_id uuid)
returns timestamptz
language sql
stable
security definer
set search_path = ''
as $$
  select least(
           a.submitted_at + interval '21 days',
           case
             when r2.id is null then r1.sent_at + interval '7 days'
             when r2.status = 'claimed' then r2.created_at + interval '3 days'
             else r2.sent_at + interval '3 days'
           end)
  from public.applicants a
  join public.applicant_document_reminders r1
    on r1.applicant_id = a.id and r1.reminder_type = 'automatic_reminder' and r1.reminder_category = 'standard'
   and r1.status = 'sent' and r1.schedule_version = 2
  left join public.applicant_document_reminders r2
    on r2.applicant_id = a.id and r2.reminder_type = 'automatic_reminder' and r2.reminder_category = 'infection_protection'
   and r2.status <> 'failed'
  where a.id = p_applicant_id
    and a.status = 'submitted'
    and (r2.id is null or r2.schedule_version = 2)
    and not exists (select 1 from public.applicant_onboarding_suppressions s where s.applicant_id = a.id)
    and not exists (select 1 from public.applicant_operational_outcomes o where o.applicant_id = a.id)
    and not exists (select 1 from public.applicant_archive_events e
                     where e.applicant_id = a.id and e.event_type = 'restored' and e.created_at > r1.created_at)
    and exists (
      select 1 from public.applicant_document_requirements q
      where q.applicant_id = a.id and q.document_type = 'infection_protection_instruction'
        and not exists (select 1 from public.applicant_documents d
                         where d.requirement_id = q.id and d.status in ('uploaded', 'verified'))
        and not exists (select 1 from public.applicant_document_requirement_waivers w where w.requirement_id = q.id)
        and not public.internal_requirement_manually_closed(q.id)
    );
$$;

revoke all on function public.internal_applicant_reminder2_hold_until(uuid) from public, anon, authenticated, service_role;

-- Body of 20261125090000 plus the last condition.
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

-- Body of 20261128100000 plus the 12 hour block.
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

  -- After a failed Reminder 2 attempt to this address, wait 12 hours.
  if p_category = 'infection_protection' and exists (
    select 1
    from public.applicant_document_reminders f
    where f.applicant_id = p_applicant_id
      and f.reminder_type = 'automatic_reminder'
      and f.reminder_category = 'infection_protection'
      and f.status = 'failed'
      and f.schedule_version = 2
      and f.recipient_email = v_trimmed_email
      and f.created_at > now() - interval '12 hours'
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
