-- Automatic missing-document reminders, schedule v2.
--
-- OLD schedule (schedule_version 1): 'standard' at 48 h after first_activity_at (in-progress
-- and recently submitted applicants, every required document except the Infektionsschutz
-- document) and 'infection_protection' at 7 days after first_activity_at, both independent,
-- combined into one email when both came due in the same run.
--
-- NEW schedule (schedule_version 2), exactly two steps, anchored on facts:
--   Reminder 1 (category 'standard')            submitted_at + 1 day. One email listing ALL still
--                                               missing required documents (the Infektionsschutz
--                                               document included, manually requested or not).
--   Reminder 2 (category 'infection_protection') sent_at of the SUCCESSFUL Reminder 1 + 5 days.
--                                               One final email about the Infektionsschutz document
--                                               only. Never sent when it is complete or when
--                                               Reminder 1 was never sent.
-- Nothing follows Reminder 2. The existing partial unique index
-- (applicant_id, reminder_category) where reminder_type = 'automatic_reminder' and
-- status <> 'failed' is unchanged: it is the idempotency guarantee (at most one claimed/sent
-- row per applicant and step, ever). A 'failed' row frees its slot, which is the retry path.
--
-- Historical applicants (safe migration policy):
--   * Every existing row keeps schedule_version 1 and keeps blocking its category through the
--     unchanged unique index, so nobody who already got a reminder gets a second one.
--   * automatic_reminder_schedule.v2_effective_from is set to 5 days before the moment this migration runs.
--     Reminder 1 is only due for applicants whose submitted_at is at or after it, so recent
--     submitters (last 5 days) are covered; everyone who submitted earlier is on the old regime and
--     receives no reminder from the new schedule, so deploying cannot send a burst of old emails.
--   * Reminder 2 requires a Reminder 1 row with schedule_version 2 and status 'sent', so an
--     applicant who got an old-schedule 'standard' reminder never enters the new sequence.
--   * Applicants who are not yet submitted are no longer reminded automatically (the new
--     schedule is anchored on the submission).
-- Retry window: a step that failed (or was never attempted) stays eligible for 14 days after it
-- first became due, then lapses silently.
--
-- Reminder 1 / 2 listings are computed by the application from the live requirements at send
-- time (Nicht erforderlich and Erledigt documents are left out, see the reminder service);
-- claim_automatic_document_reminder additionally refuses when one of the claimed documents was
-- closed by hand after the list was computed.

alter table public.applicant_document_reminders
  add column schedule_version smallint not null default 1 check (schedule_version in (1, 2));

comment on column public.applicant_document_reminders.schedule_version is
  '1 = old 48h/7d automatic schedule (historical rows), 2 = submission+1d / first reminder+5d schedule.';

create table public.automatic_reminder_schedule (
  singleton boolean primary key default true check (singleton),
  v2_effective_from timestamptz not null default now()
);

-- Recent submitters are covered: the cut-over lies 5 days before the migration, so applicants who submitted in the
-- last 5 days (and have not already had a reminder of the category) enter the schedule.
insert into public.automatic_reminder_schedule (v2_effective_from) values (now() - interval '5 days');

alter table public.automatic_reminder_schedule enable row level security;
revoke all on table public.automatic_reminder_schedule from public, anon, authenticated, service_role;
grant select on public.automatic_reminder_schedule to service_role;

-- p_effective_from is only for tests of the cut-over policy; the scheduled job never passes it, so the
-- stored automatic_reminder_schedule.v2_effective_from applies. The signature changes (a parameter is
-- added), so the old function is dropped first and its grants are restated.
revoke all on function public.internal_list_automatic_reminder_candidates(text) from public, anon, authenticated, service_role;
drop function public.internal_list_automatic_reminder_candidates(text);

create function public.internal_list_automatic_reminder_candidates(
  p_category text,
  p_effective_from timestamptz default null
)
 returns table(applicant_id uuid, email text, current_status current_status_enum, is_eu_citizen boolean)
 language plpgsql
 stable security definer
 set search_path to ''
as $function$
declare
  v_effective_from timestamptz;
begin
  if p_category not in ('standard', 'infection_protection') then
    raise exception 'invalid reminder category'
      using errcode = 'P0004';
  end if;

  select coalesce(p_effective_from, s.v2_effective_from) into v_effective_from from public.automatic_reminder_schedule s;

  if p_category = 'standard' then
    -- Reminder 1: one day after the applicant's actual submission.
    return query
    select
      a.id as applicant_id,
      a.email,
      p.current_status,
      p.is_eu_citizen
    from public.applicants a
    join public.applicant_profiles p on p.applicant_id = a.id
    where a.status = 'submitted'
      and a.submitted_at is not null
      and a.submitted_at >= v_effective_from
      and a.submitted_at <= now() - interval '1 day'
      and a.submitted_at >= now() - interval '15 days'
      and not exists (
        select 1 from (select s0.applicant_id from public.applicant_onboarding_suppressions s0 union all select o0.applicant_id from public.applicant_operational_outcomes o0 union all select ar0.applicant_id from public.applicant_archives ar0) sup where sup.applicant_id = a.id
      )
      and not exists (
        select 1
        from public.applicant_document_reminders r
        where r.applicant_id = a.id
          and r.reminder_type = 'automatic_reminder'
          and r.reminder_category = 'standard'
          and r.status in ('claimed', 'sent')
      );
  else
    -- Reminder 2: five days after the SUCCESSFUL Reminder 1 of the new schedule.
    return query
    select
      a.id as applicant_id,
      a.email,
      p.current_status,
      p.is_eu_citizen
    from public.applicants a
    join public.applicant_profiles p on p.applicant_id = a.id
    join public.applicant_document_reminders first_r
      on first_r.applicant_id = a.id
     and first_r.reminder_type = 'automatic_reminder'
     and first_r.reminder_category = 'standard'
     and first_r.status = 'sent'
     and first_r.schedule_version = 2
    where a.status = 'submitted'
      and first_r.sent_at is not null
      and first_r.sent_at <= now() - interval '5 days'
      and first_r.sent_at >= now() - interval '19 days'
      and not exists (
        select 1 from (select s0.applicant_id from public.applicant_onboarding_suppressions s0 union all select o0.applicant_id from public.applicant_operational_outcomes o0 union all select ar0.applicant_id from public.applicant_archives ar0) sup where sup.applicant_id = a.id
      )
      and not exists (
        select 1
        from public.applicant_document_reminders r
        where r.applicant_id = a.id
          and r.reminder_type = 'automatic_reminder'
          and r.reminder_category = 'infection_protection'
          and r.status in ('claimed', 'sent')
      );
  end if;
end;
$function$;

revoke all on function public.internal_list_automatic_reminder_candidates(text, timestamptz) from public, anon, authenticated;
grant execute on function public.internal_list_automatic_reminder_candidates(text, timestamptz) to service_role;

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
