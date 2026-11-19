-- Belehrungen P7: Office resolution of invitation sends in the 'unknown'
-- state (timeout, provider 5xx, response lost, claim expired).
--
-- An 'unknown' send is never retried automatically and never counts as
-- sent. This migration gives Office an explicit, audited way out: after
-- checking the provider/mailbox, a user states that the email WAS
-- delivered or was NOT delivered. Nothing is sent, no lock is touched.
--
--   delivered      same effect as a confirmed provider acceptance: the
--                  prepared link becomes active (older links superseded),
--                  a pending invitation becomes 'sent', the cycle
--                  'invited' (Geschickt). If an email correction already
--                  revoked that link, the send is recorded as delivered
--                  but the link stays dead (result 'link_revoked').
--   not_delivered  same effect as a confirmed failure: the prepared link
--                  is revoked; a failed INITIAL send marks the invitation
--                  'failed' (frees the cycle for a new invitation).
--
-- Audit: the send keeps who/when (resolved_by/resolved_at) and a
-- belehrung_invitation_events row is written (no email, no token, no
-- free text). Only the existing tables are touched.

alter table public.belehrung_invitation_sends
  add column resolved_by uuid references auth.users (id) on delete set null,
  add column resolved_at timestamptz;

alter table public.belehrung_invitation_events
  drop constraint belehrung_invitation_events_event_type_check;
alter table public.belehrung_invitation_events
  add constraint belehrung_invitation_events_event_type_check
    check (event_type in (
      'invitation_prepared', 'invitation_sent', 'resend_sent', 'reminder_sent',
      'email_corrected', 'delivery_failed', 'delivery_unknown', 'invitation_revoked',
      'unknown_resolved_delivered', 'unknown_resolved_not_delivered'
    ));

-- ---------------------------------------------------------------------
-- office_resolve_belehrung_unknown_send
--   Result: delivered | not_delivered | link_revoked | not_unknown
--   (already resolved, not 'unknown', or not this employee's send).
--   Unknown user / applicant / other branch / not exported: P0002.
-- ---------------------------------------------------------------------
create function public.office_resolve_belehrung_unknown_send(
  p_applicant_id uuid,
  p_send_id uuid,
  p_resolution text,
  p_office_user_id uuid,
  p_office_branch public.branch_enum
)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_invitation_id uuid;
  v_cycle_id uuid;
  v_kind text;
  v_token_state text;
  v_result text;
begin
  if p_send_id is null or p_resolution is null or p_resolution not in ('delivered', 'not_delivered') then
    raise exception 'invalid resolution input' using errcode = 'P0004';
  end if;

  perform public.internal_belehrung_assert_office_scope(p_applicant_id, p_office_user_id, p_office_branch);

  -- Applicant lock first (same order as claim/finalize), then the send.
  perform 1 from public.applicants a where a.id = p_applicant_id for update;

  select s.invitation_id, s.kind, i.cycle_id into v_invitation_id, v_kind, v_cycle_id
  from public.belehrung_invitation_sends s
  join public.belehrung_invitations i on i.id = s.invitation_id
  join public.belehrung_cycles c on c.id = i.cycle_id
  where s.id = p_send_id and s.status = 'unknown' and c.applicant_id = p_applicant_id
  for update of s;

  if not found then
    return 'not_unknown';
  end if;

  select t.state into v_token_state
  from public.belehrung_invitation_tokens t where t.send_id = p_send_id for update;

  if p_resolution = 'delivered' then
    update public.belehrung_invitation_sends s
    set status = 'sent', error_code = null, resolved_by = p_office_user_id, resolved_at = now()
    where s.id = p_send_id;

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
      where c.id = v_cycle_id and c.status = 'pending'
        and exists (select 1 from public.belehrung_invitations i where i.id = v_invitation_id and i.status = 'sent');

      v_result := 'delivered';
    else
      v_result := 'link_revoked';
    end if;
  else
    update public.belehrung_invitation_sends s
    set status = 'failed', error_code = 'resolved_not_delivered',
        resolved_by = p_office_user_id, resolved_at = now()
    where s.id = p_send_id;

    update public.belehrung_invitation_tokens t
    set state = 'revoked', ended_at = now()
    where t.send_id = p_send_id and t.state = 'prepared';

    if v_kind = 'initial' then
      update public.belehrung_invitations i
      set status = 'failed', error_code = 'resolved_not_delivered'
      where i.id = v_invitation_id and i.status = 'pending';
    end if;

    v_result := 'not_delivered';
  end if;

  insert into public.belehrung_invitation_events (
    applicant_id, cycle_id, invitation_id, send_id, event_type, mode, actor_id, error_code
  )
  values (
    p_applicant_id, v_cycle_id, v_invitation_id, p_send_id,
    case p_resolution when 'delivered' then 'unknown_resolved_delivered' else 'unknown_resolved_not_delivered' end,
    'live', p_office_user_id, null
  );

  return v_result;
end;
$$;

revoke all on function public.office_resolve_belehrung_unknown_send(uuid, uuid, text, uuid, public.branch_enum) from public;
revoke all on function public.office_resolve_belehrung_unknown_send(uuid, uuid, text, uuid, public.branch_enum) from anon;
revoke all on function public.office_resolve_belehrung_unknown_send(uuid, uuid, text, uuid, public.branch_enum) from authenticated;
grant execute on function public.office_resolve_belehrung_unknown_send(uuid, uuid, text, uuid, public.branch_enum) to service_role;

-- ---------------------------------------------------------------------
-- State RPC: additionally list the employee's unresolved 'unknown' sends
-- (id, kind, time only: no token, no email, no provider id).
-- Body otherwise identical to 20261103090000.
-- ---------------------------------------------------------------------
create or replace function public.office_get_belehrung_invitation_state(
  p_applicant_id uuid,
  p_office_branch public.branch_enum
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_cycle_status text;
  v_inv_status text;
  v_inv_sent_at timestamptz;
  v_original text;
  v_override record;
  v_in_flight boolean;
  v_unknown jsonb;
  v_events jsonb;
begin
  if p_applicant_id is null or p_office_branch is null then
    raise exception 'applicant and office branch are required' using errcode = 'P0004';
  end if;

  if not exists (
    select 1 from public.internal_belehrung_confirmed_exports(p_office_branch) e
    where e.applicant_id = p_applicant_id
  ) then
    raise exception 'belehrung employee not found' using errcode = 'P0002';
  end if;

  select c.status into v_cycle_status
  from public.belehrung_cycles c
  where c.applicant_id = p_applicant_id
  order by c.cycle_number desc limit 1;

  select i.status, i.sent_at into v_inv_status, v_inv_sent_at
  from public.belehrung_invitations i
  join public.belehrung_cycles c on c.id = i.cycle_id
  where c.applicant_id = p_applicant_id and i.status in ('pending', 'sent');

  select lower(btrim(a.email)) into v_original from public.applicants a where a.id = p_applicant_id;

  select o.email, o.changed_at, u.full_name into v_override
  from public.belehrung_invitation_emails o
  left join public.office_users u on u.id = o.changed_by
  where o.applicant_id = p_applicant_id;

  select exists (
    select 1 from public.belehrung_invitation_sends s
    join public.belehrung_invitations i on i.id = s.invitation_id
    join public.belehrung_cycles c on c.id = i.cycle_id
    where c.applicant_id = p_applicant_id and s.status = 'claimed' and s.created_at >= now() - interval '10 minutes'
  ) into v_in_flight;

  select coalesce(jsonb_agg(
    jsonb_build_object('send_id', x.id, 'kind', x.kind, 'at', x.finalized_at)
    order by x.finalized_at desc, x.id), '[]'::jsonb)
  into v_unknown
  from (
    select s.id, s.kind, s.finalized_at
    from public.belehrung_invitation_sends s
    join public.belehrung_invitations i on i.id = s.invitation_id
    join public.belehrung_cycles c on c.id = i.cycle_id
    where c.applicant_id = p_applicant_id and s.status = 'unknown'
    order by s.finalized_at desc, s.id
    limit 20
  ) x;

  select coalesce(jsonb_agg(
    jsonb_build_object(
      'event_type', ev.event_type,
      'mode', ev.mode,
      'created_at', ev.created_at,
      'actor_name', u.full_name,
      'error_code', ev.error_code
    ) order by ev.created_at desc, ev.id), '[]'::jsonb)
  into v_events
  from (
    select * from public.belehrung_invitation_events e
    where e.applicant_id = p_applicant_id
    order by e.created_at desc, e.id
    limit 100
  ) ev
  left join public.office_users u on u.id = ev.actor_id;

  return jsonb_build_object(
    'cycle_status', v_cycle_status,
    'invitation_status', v_inv_status,
    'invited_at', v_inv_sent_at,
    'original_email', v_original,
    'invitation_email', coalesce(v_override.email, v_original),
    'email_overridden', v_override.email is not null,
    'email_changed_at', v_override.changed_at,
    'email_changed_by_name', v_override.full_name,
    'send_in_flight', v_in_flight,
    'unknown_sends', v_unknown,
    'events', v_events
  );
end;
$$;
