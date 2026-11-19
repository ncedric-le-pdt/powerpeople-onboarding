-- Belehrungen reminders and annual renewal (BEL-P6). Shipped fully gated OFF.
--
-- A durable job (app/api/internal/belehrungen/run, systemd timer) needs
-- two things the manual flow (B2) has no path for: it has no Office user,
-- and it has to decide what is due. This migration adds
--   * policy settings (all pending business approval; conservative)
--   * internal_belehrung_job_due(): the single definition of "due"
--   * belehrung_job_list_due / belehrung_job_claim_send /
--     belehrung_job_finalize_send: the job's claim -> send -> finalize
--     path. It reuses B2's tables and helpers and keeps every B2
--     guarantee: one claimed send per invitation, request-key
--     idempotency, stale claims expire to 'unknown' and are never
--     retried, cooldown, hourly limit, live_sending_enabled gate (P0005).
--     Sends are recorded with initiated_by = NULL (system).
-- Nothing here changes an existing function or row. Nothing is enabled:
-- both automation flags default to false and have no write grant.

alter table public.belehrung_settings
  add column automatic_reminders_enabled boolean not null default false,
  add column reminder_first_after_days integer not null default 3
    check (reminder_first_after_days between 1 and 90),
  add column reminder_second_after_days integer not null default 7
    check (reminder_second_after_days between 1 and 90),
  -- 0 disables the second/first reminder; never more than the two offsets.
  add column max_reminders integer not null default 2
    check (max_reminders between 0 and 2),
  -- The next cycle's invitation goes out this many days before due.
  add column renewal_lead_days integer not null default 30
    check (renewal_lead_days between 1 and 120),
  add column automatic_renewal_enabled boolean not null default false,
  add constraint belehrung_settings_reminder_offsets_ordered
    check (reminder_second_after_days > reminder_first_after_days),
  -- The renewal interval (12 months) is a business decision: automation
  -- cannot be switched on until someone has recorded that review.
  add constraint belehrung_settings_renewal_requires_review
    check (not automatic_renewal_enabled or renewal_interval_reviewed_at is not null);

-- ---------------------------------------------------------------------
-- Due work. Pure read; every flag is evaluated here, so listing and
-- claiming can never disagree.
--   reminder  a SENT invitation whose cycle is still untouched
--             ('invited'), the current cycle of a confirmed-export,
--             unarchived employee, whose next reminder offset (counted
--             from the first accepted send) has passed. Every earlier
--             reminder send counts toward max_reminders whatever its
--             outcome, so a failed or unknown one is never retried.
--             sequence = number of the reminder (1 or 2).
--   renewal   the current cycle is 'submitted' and its next_renewal_due_on
--             (the earlier of the two stage dates) is within the lead
--             time. ref_id = the submitted cycle; sequence = new cycle
--             number. Only while the interval is reviewed.
-- ---------------------------------------------------------------------
create function public.internal_belehrung_job_due()
returns table (kind text, applicant_id uuid, ref_id uuid, sequence integer)
language sql
stable
security definer
set search_path = ''
as $$
  with st as (select * from public.belehrung_settings),
  cur as (
    select distinct on (c.applicant_id) c.*
    from public.belehrung_cycles c
    order by c.applicant_id, c.cycle_number desc
  ),
  eligible as (
    select cur.*
    from cur
    join public.applicants a on a.id = cur.applicant_id and a.status <> 'archived'
    where exists (
      select 1 from public.applicant_zvoove_export_attempts att
      where att.applicant_id = cur.applicant_id
        and att.scope = 'full'
        and att.status in ('success', 'already_current', 'partial_success')
        and att.resolved_at is not null
    )
  )
  select 'reminder'::text, e.applicant_id, i.id, (u.used + 1)::integer
  from eligible e
  cross join st
  join public.belehrung_invitations i on i.cycle_id = e.id and i.status = 'sent'
  cross join lateral (
    select count(*)::integer as used
    from public.belehrung_invitation_sends s
    where s.invitation_id = i.id and s.kind = 'reminder'
  ) u
  where st.automatic_reminders_enabled
    and e.status = 'invited'
    and u.used < st.max_reminders
    and i.sent_at + make_interval(days => case u.used
          when 0 then st.reminder_first_after_days
          else st.reminder_second_after_days end) <= now()
  union all
  select 'renewal'::text, e.applicant_id, e.id, e.cycle_number + 1
  from eligible e
  cross join st
  where st.automatic_renewal_enabled
    and st.renewal_interval_reviewed_at is not null
    and e.status = 'submitted'
    and e.next_renewal_due_on - st.renewal_lead_days <= (now() at time zone 'Europe/Berlin')::date;
$$;

revoke all on function public.internal_belehrung_job_due() from public;
revoke all on function public.internal_belehrung_job_due() from anon;
revoke all on function public.internal_belehrung_job_due() from authenticated;
revoke all on function public.internal_belehrung_job_due() from service_role;

create function public.belehrung_job_list_due(p_limit integer)
returns table (kind text, applicant_id uuid, ref_id uuid, sequence integer)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if p_limit is null or p_limit < 1 or p_limit > 500 then
    raise exception 'invalid limit' using errcode = 'P0004';
  end if;
  return query
  select d.kind, d.applicant_id, d.ref_id, d.sequence
  from public.internal_belehrung_job_due() d
  order by d.kind, d.applicant_id
  limit p_limit;
end;
$$;

revoke all on function public.belehrung_job_list_due(integer) from public;
revoke all on function public.belehrung_job_list_due(integer) from anon;
revoke all on function public.belehrung_job_list_due(integer) from authenticated;
grant execute on function public.belehrung_job_list_due(integer) to service_role;

-- ---------------------------------------------------------------------
-- Claim (step 1 of 3). p_kind 'reminder' (p_ref_id = invitation) or
-- 'renewal' (p_ref_id = the submitted cycle; creates the next cycle, its
-- 'automatic' invitation and the initial send in one transaction).
-- outcome: claimed | not_due | duplicate_request | in_flight |
--          rate_limited | cooldown | missing_email | invalid_email
-- ---------------------------------------------------------------------
create function public.belehrung_job_claim_send(
  p_kind text,
  p_ref_id uuid,
  p_token_hash text,
  p_expires_at timestamptz,
  p_request_key text,
  p_cooldown_seconds integer,
  p_hourly_limit integer
)
returns table (
  outcome text,
  send_id uuid,
  recipient_email text,
  first_name text,
  expires_at timestamptz,
  retry_after_seconds integer
)
language plpgsql
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_applicant_id uuid;
  v_prev_number integer;
  v_cycle_id uuid;
  v_invitation_id uuid;
  v_send_id uuid;
  v_email text;
  v_existing_send uuid;
  v_last timestamptz;
  v_remaining numeric;
  v_send_kind text;
begin
  if p_kind is null or p_kind not in ('reminder', 'renewal')
     or p_ref_id is null
     or p_token_hash is null or p_token_hash !~ '^[0-9a-f]{64}$'
     or p_expires_at is null or p_expires_at <= now()
     or p_request_key is null or length(btrim(p_request_key)) not between 1 and 200
     or p_cooldown_seconds is null or p_cooldown_seconds < 0
     or p_hourly_limit is null or p_hourly_limit < 1 then
    raise exception 'invalid claim input' using errcode = 'P0004';
  end if;

  if not (select s.live_sending_enabled from public.belehrung_settings s) then
    raise exception 'live sending is not enabled' using errcode = 'P0005';
  end if;

  if p_kind = 'reminder' then
    select c.applicant_id into v_applicant_id
    from public.belehrung_invitations i
    join public.belehrung_cycles c on c.id = i.cycle_id
    where i.id = p_ref_id;
  else
    select c.applicant_id, c.cycle_number into v_applicant_id, v_prev_number
    from public.belehrung_cycles c where c.id = p_ref_id;
  end if;
  if v_applicant_id is null then
    raise exception 'belehrung job target not found' using errcode = 'P0002';
  end if;

  -- Same serialization point as the manual claim and finalize.
  perform 1 from public.applicants a where a.id = v_applicant_id for update;

  select s.id into v_existing_send
  from public.belehrung_invitation_sends s where s.request_key = p_request_key;
  if v_existing_send is not null then
    outcome := 'duplicate_request';
    send_id := v_existing_send;
    return next;
    return;
  end if;

  perform public.internal_belehrung_expire_stale_sends(v_applicant_id);

  if exists (
    select 1
    from public.belehrung_invitation_sends s
    join public.belehrung_invitations i on i.id = s.invitation_id
    join public.belehrung_cycles c on c.id = i.cycle_id
    where c.applicant_id = v_applicant_id and s.status = 'claimed'
  ) then
    outcome := 'in_flight';
    return next;
    return;
  end if;

  -- Re-evaluated under the applicant lock: flags, offsets and state may
  -- have changed since the list was read.
  if not exists (
    select 1 from public.internal_belehrung_job_due() d
    where d.kind = p_kind and d.ref_id = p_ref_id
  ) then
    outcome := 'not_due';
    return next;
    return;
  end if;

  -- System sends are the ones without an initiator.
  if (select count(*) from public.belehrung_invitation_sends s
      where s.initiated_by is null and s.created_at > now() - interval '1 hour') >= p_hourly_limit then
    outcome := 'rate_limited';
    return next;
    return;
  end if;

  select coalesce(
           (select e.email from public.belehrung_invitation_emails e where e.applicant_id = v_applicant_id),
           lower(btrim(a.email)))
  into v_email
  from public.applicants a where a.id = v_applicant_id;

  if v_email is null or btrim(v_email) = '' then
    outcome := 'missing_email';
    return next;
    return;
  end if;
  if not public.internal_belehrung_email_is_valid(v_email) then
    outcome := 'invalid_email';
    return next;
    return;
  end if;

  if p_kind = 'reminder' then
    v_invitation_id := p_ref_id;
    v_send_kind := 'reminder';

    if p_cooldown_seconds > 0 then
      select max(s.finalized_at) into v_last
      from public.belehrung_invitation_sends s
      where s.invitation_id = v_invitation_id and s.status in ('sent', 'unknown');
      if v_last is not null and v_last + make_interval(secs => p_cooldown_seconds) > now() then
        v_remaining := extract(epoch from (v_last + make_interval(secs => p_cooldown_seconds) - now()));
        outcome := 'cooldown';
        retry_after_seconds := greatest(1, ceil(v_remaining))::integer;
        return next;
        return;
      end if;
    end if;
  else
    v_send_kind := 'initial';
    -- The B1 trigger re-checks the confirmed export.
    insert into public.belehrung_cycles (applicant_id, cycle_number, origin, status, period_start, created_by)
    values (v_applicant_id, v_prev_number + 1, 'annual', 'pending',
            (now() at time zone 'Europe/Berlin')::date, null)
    returning id into v_cycle_id;

    insert into public.belehrung_invitations (cycle_id, status, trigger, idempotency_key)
    values (v_cycle_id, 'pending', 'automatic', 'belehrung-renewal:' || p_ref_id::text)
    returning id into v_invitation_id;
  end if;

  insert into public.belehrung_invitation_sends (invitation_id, kind, status, request_key, initiated_by)
  values (v_invitation_id, v_send_kind, 'claimed', p_request_key, null)
  returning id into v_send_id;

  insert into public.belehrung_invitation_tokens (invitation_id, send_id, token_hash, expires_at)
  values (v_invitation_id, v_send_id, p_token_hash, p_expires_at);

  outcome := 'claimed';
  send_id := v_send_id;
  recipient_email := v_email;
  select p.first_name into first_name from public.applicant_profiles p where p.applicant_id = v_applicant_id;
  expires_at := p_expires_at;
  return next;
end;
$$;

revoke all on function public.belehrung_job_claim_send(text, uuid, text, timestamptz, text, integer, integer) from public;
revoke all on function public.belehrung_job_claim_send(text, uuid, text, timestamptz, text, integer, integer) from anon;
revoke all on function public.belehrung_job_claim_send(text, uuid, text, timestamptz, text, integer, integer) from authenticated;
grant execute on function public.belehrung_job_claim_send(text, uuid, text, timestamptz, text, integer, integer) to service_role;

-- ---------------------------------------------------------------------
-- Finalize (step 3 of 3): the transitions of office_finalize_belehrung_send
-- for a send without an initiator. Result: recorded | revoked | not_claimed.
-- ---------------------------------------------------------------------
create function public.belehrung_job_finalize_send(
  p_send_id uuid,
  p_outcome text,
  p_provider_message_id text,
  p_error_code text
)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_applicant_id uuid;
  v_invitation_id uuid;
  v_cycle_id uuid;
  v_kind text;
  v_token_state text;
  v_event text;
  v_result text := 'recorded';
begin
  if p_send_id is null or p_outcome not in ('sent', 'failed', 'unknown') then
    raise exception 'invalid finalize input' using errcode = 'P0004';
  end if;

  -- Applicant lock first (same order as the claim), then the send row.
  select c.applicant_id into v_applicant_id
  from public.belehrung_invitation_sends s
  join public.belehrung_invitations i on i.id = s.invitation_id
  join public.belehrung_cycles c on c.id = i.cycle_id
  where s.id = p_send_id;

  if v_applicant_id is null then
    return 'not_claimed';
  end if;

  perform 1 from public.applicants a where a.id = v_applicant_id for update;

  select s.invitation_id, s.kind, i.cycle_id into v_invitation_id, v_kind, v_cycle_id
  from public.belehrung_invitation_sends s
  join public.belehrung_invitations i on i.id = s.invitation_id
  where s.id = p_send_id and s.status = 'claimed' and s.initiated_by is null
  for update of s;

  if not found then
    return 'not_claimed';
  end if;

  update public.belehrung_invitation_sends s
  set status = p_outcome,
      provider_message_id = case when p_outcome = 'sent' then left(p_provider_message_id, 200) end,
      error_code = case when p_outcome = 'sent' then null else left(coalesce(p_error_code, 'unspecified'), 100) end,
      finalized_at = now()
  where s.id = p_send_id;

  select t.state into v_token_state
  from public.belehrung_invitation_tokens t where t.send_id = p_send_id for update;

  if p_outcome = 'sent' then
    v_event := case v_kind
      when 'initial' then 'invitation_sent'
      when 'resend' then 'resend_sent'
      else 'reminder_sent' end;

    if v_token_state = 'prepared' then
      update public.belehrung_invitation_tokens t
      set state = 'superseded', ended_at = now()
      where t.invitation_id = v_invitation_id and t.send_id <> p_send_id and t.state in ('active', 'prepared');

      update public.belehrung_invitation_tokens t
      set state = 'active', activated_at = now()
      where t.send_id = p_send_id;

      update public.belehrung_invitations i
      set status = 'sent', sent_at = now()
      where i.id = v_invitation_id and i.status = 'pending';

      update public.belehrung_cycles c
      set status = 'invited'
      where c.id = v_cycle_id and c.status = 'pending';
    else
      v_result := 'revoked';
    end if;
  elsif p_outcome = 'failed' then
    v_event := 'delivery_failed';

    update public.belehrung_invitation_tokens t
    set state = 'revoked', ended_at = now()
    where t.send_id = p_send_id and t.state = 'prepared';

    if v_kind = 'initial' then
      update public.belehrung_invitations i
      set status = 'failed', error_code = left(coalesce(p_error_code, 'unspecified'), 100)
      where i.id = v_invitation_id and i.status = 'pending';
    end if;
  else
    v_event := 'delivery_unknown';
  end if;

  insert into public.belehrung_invitation_events (
    applicant_id, cycle_id, invitation_id, send_id, event_type, mode, actor_id, error_code
  )
  values (
    v_applicant_id, v_cycle_id, v_invitation_id, p_send_id, v_event, 'live', null,
    case when p_outcome = 'sent' then null else left(coalesce(p_error_code, 'unspecified'), 100) end
  );

  return v_result;
end;
$$;

revoke all on function public.belehrung_job_finalize_send(uuid, text, text, text) from public;
revoke all on function public.belehrung_job_finalize_send(uuid, text, text, text) from anon;
revoke all on function public.belehrung_job_finalize_send(uuid, text, text, text) from authenticated;
grant execute on function public.belehrung_job_finalize_send(uuid, text, text, text) to service_role;
