-- NOTIF-01: internal email to the applicant's Niederlassung when Lohn rejects a document.
--
-- One row per rejected document version (UNIQUE applicant_document_id). A document version can be
-- rejected only once; a rejection after a new upload is a new document and therefore a new row.
--
-- Creation: an AFTER trigger on lohn_document_checks, so the row commits or rolls back together with the
-- rejection itself. No rejection function is replaced. Rows are created only while the switch is on;
-- there is no backfill, now or when the switch is turned on later.
--
-- Immutable content: the facts of the email (branch, names, document, reason, time) are copied at the
-- moment of rejection. The finished message (sender, recipient, subject, body) is frozen immediately
-- before the first provider call and every later attempt sends exactly that. Neither can be changed;
-- they can only be erased.
--
-- State machine
--   pending ──claim──> sending ──begin_send (marker + frozen payload)──> provider
--     ^                   ├─ settle 'accepted' ──> sent        (content erased)
--     │                   ├─ settle 'rejected' ──> pending (backoff) | failed after 5 attempts
--     │                   ├─ settle 'unknown'  ──> unknown
--     │                   └─ settle 'blocked'  ──> blocked     (no recipient / content cannot be built)
--   sending, stale (30 min): marker absent  -> pending/failed  (provably nothing was sent)
--                            marker present -> unknown
--   NO function reachable by the application ever moves a row out of 'unknown', except recording a late
--   provider acceptance by the worker that sent it. Manual reconciliation is a database-owner function
--   that demands an explicit duplicate-delivery acknowledgement before anything can be sent again.
--
-- Retention: content is erased when a row becomes 'sent' or 'closed', and in any case 90 days after the
-- rejection. What remains is audit metadata: ids, branch, states, times, the branch mailbox, the provider
-- message id and a payload hash. Rows disappear with their applicant or document.
--
-- Security: RLS on, no policy, no table privilege for any API role (service_role included). The
-- application works only through the functions below.
--
-- Apply in one transaction: psql -1 -v ON_ERROR_STOP=1. Safe to apply before the new application build.

create table public.lohn_rejection_notification_settings (
  singleton boolean primary key default true check (singleton),
  enabled boolean not null default false,
  updated_at timestamptz not null default now()
);

insert into public.lohn_rejection_notification_settings (singleton, enabled) values (true, false);

create table public.lohn_rejection_notifications (
  id uuid primary key default gen_random_uuid(),
  applicant_document_id uuid not null unique
    references public.applicant_documents (id) on delete cascade,
  applicant_id uuid not null references public.applicants (id) on delete cascade,
  -- Facts at the moment of rejection. branch is null only if the applicant had none.
  branch public.branch_enum,
  rejected_by uuid references auth.users (id) on delete set null,
  rejected_at timestamptz not null,
  applicant_first_name text,
  applicant_last_name text,
  document_type text,
  document_side text,
  rejection_reason text,
  rejected_by_name text,
  -- Delivery.
  status text not null default 'pending'
    check (status in ('pending', 'sending', 'sent', 'failed', 'unknown', 'blocked', 'closed')),
  attempts integer not null default 0 check (attempts >= 0),
  next_attempt_at timestamptz not null default now(),
  claim_token uuid,
  claimed_at timestamptz,
  send_started_at timestamptz,
  last_error_code text check (last_error_code is null or char_length(last_error_code) between 1 and 60),
  -- Frozen message. generation changes only when a never-accepted message is rebuilt by an operator.
  payload jsonb,
  payload_sha256 text check (payload_sha256 is null or payload_sha256 ~ '^[0-9a-f]{64}$'),
  generation integer not null default 1 check (generation >= 1),
  recipient_email text,
  provider_message_id text check (provider_message_id is null or char_length(provider_message_id) <= 200),
  sent_at timestamptz,
  content_erased_at timestamptz,
  resolution text check (resolution in ('confirmed_delivered', 'resend_requested', 'closed_without_send')),
  resolved_at timestamptz,
  resolved_by text check (resolved_by is null or char_length(resolved_by) between 1 and 100),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint lohn_rejection_notifications_sending_has_claim
    check (status <> 'sending' or (claim_token is not null and claimed_at is not null)),
  constraint lohn_rejection_notifications_sent_has_time
    check ((status = 'sent') = (sent_at is not null)),
  constraint lohn_rejection_notifications_payload_object
    check (payload is null or jsonb_typeof(payload) = 'object')
);

create index idx_lohn_rejection_notifications_status
  on public.lohn_rejection_notifications (status, next_attempt_at);
create index idx_lohn_rejection_notifications_applicant
  on public.lohn_rejection_notifications (applicant_id);

create trigger set_lohn_rejection_notifications_updated_at
  before update on public.lohn_rejection_notifications
  for each row execute function public.set_updated_at();

alter table public.lohn_rejection_notification_settings enable row level security;
alter table public.lohn_rejection_notifications enable row level security;
revoke all on table public.lohn_rejection_notification_settings from public, anon, authenticated, service_role;
revoke all on table public.lohn_rejection_notifications from public, anon, authenticated, service_role;

-- ---------------------------------------------------------------------
-- Immutability: facts and the frozen message can only be erased. The one exception is an operator
-- rebuilding a message that was provably never accepted (generation + 1).
-- ---------------------------------------------------------------------
create function public.trg_lohn_rejection_notification_immutable()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.applicant_document_id is distinct from old.applicant_document_id
     or new.applicant_id is distinct from old.applicant_id
     or new.branch is distinct from old.branch
     or new.rejected_at is distinct from old.rejected_at
     or (new.rejected_by is distinct from old.rejected_by and new.rejected_by is not null)
     or (new.applicant_first_name is distinct from old.applicant_first_name and new.applicant_first_name is not null)
     or (new.applicant_last_name is distinct from old.applicant_last_name and new.applicant_last_name is not null)
     or (new.document_type is distinct from old.document_type and new.document_type is not null)
     or (new.document_side is distinct from old.document_side and new.document_side is not null)
     or (new.rejection_reason is distinct from old.rejection_reason and new.rejection_reason is not null)
     or (new.rejected_by_name is distinct from old.rejected_by_name and new.rejected_by_name is not null) then
    raise exception 'notification facts are immutable' using errcode = 'P0003';
  end if;

  if new.generation = old.generation then
    if old.payload is not null and new.payload is not null and new.payload is distinct from old.payload then
      raise exception 'notification payload is immutable' using errcode = 'P0003';
    end if;
    if old.recipient_email is not null and new.recipient_email is distinct from old.recipient_email then
      raise exception 'notification recipient is immutable' using errcode = 'P0003';
    end if;
  elsif old.status not in ('failed', 'blocked') or new.generation <> old.generation + 1 then
    raise exception 'notification payload is immutable' using errcode = 'P0003';
  end if;

  return new;
end;
$$;

create trigger lohn_rejection_notifications_immutable
  before update on public.lohn_rejection_notifications
  for each row execute function public.trg_lohn_rejection_notification_immutable();

-- ---------------------------------------------------------------------
-- Creation, inside the rejection's own transaction.
-- ---------------------------------------------------------------------
create function public.trg_lohn_rejection_notification_enqueue()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.decision <> 'rejected'
     or (tg_op = 'UPDATE' and old.decision is not distinct from new.decision) then
    return null;
  end if;

  insert into public.lohn_rejection_notifications (
    applicant_document_id, applicant_id, branch, rejected_by, rejected_at,
    applicant_first_name, applicant_last_name, document_type, document_side,
    rejection_reason, rejected_by_name
  )
  select d.id, d.applicant_id, p.branch, new.checked_by, new.checked_at,
         p.first_name, p.last_name, d.document_type, d.side,
         new.rejection_reason, u.full_name
  from public.applicant_documents d
  left join public.applicant_profiles p on p.applicant_id = d.applicant_id
  left join public.lohn_users u on u.id = new.checked_by
  where d.id = new.applicant_document_id
    and exists (select 1 from public.lohn_rejection_notification_settings s where s.enabled)
  on conflict (applicant_document_id) do nothing;

  return null;
end;
$$;

create trigger lohn_rejection_notification_enqueue
  after insert or update of decision on public.lohn_document_checks
  for each row execute function public.trg_lohn_rejection_notification_enqueue();

-- ---------------------------------------------------------------------
-- Content erasure, used by every path that ends a row's need for content.
-- ---------------------------------------------------------------------
create function public.internal_lohn_rejection_notification_erase(p_id uuid)
returns void
language sql
security definer
set search_path = ''
as $$
  update public.lohn_rejection_notifications
  set applicant_first_name = null, applicant_last_name = null, document_type = null, document_side = null,
      rejection_reason = null, rejected_by_name = null, payload = null,
      content_erased_at = coalesce(content_erased_at, now())
  where id = p_id;
$$;

-- ---------------------------------------------------------------------
-- maintain: reap stale claims, apply retention, report what needs a person.
-- Never sends and never moves anything out of 'unknown'. Runs whether or not the switch is on.
-- ---------------------------------------------------------------------
create function public.lohn_rejection_notification_maintain()
returns table (
  reaped_unknown integer,
  expired integer,
  unknown_count integer,
  failed_count integer,
  blocked_count integer
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id uuid;
begin
  with stale as (
    select n.id from public.lohn_rejection_notifications n
    where n.status = 'sending' and n.claimed_at < now() - interval '30 minutes'
    for update skip locked
  ), reaped as (
    update public.lohn_rejection_notifications n
    set status = case
          when n.send_started_at is not null then 'unknown'
          when n.attempts >= 5 then 'failed'
          else 'pending'
        end,
        last_error_code = 'STALE_CLAIM',
        -- An 'unknown' row keeps its claim token so a late acceptance can still be recorded.
        claim_token = case when n.send_started_at is not null then n.claim_token end,
        claimed_at = case when n.send_started_at is not null then n.claimed_at end
    from stale
    where n.id = stale.id
    returning n.status
  )
  select count(*) filter (where r.status = 'unknown') into reaped_unknown from reaped r;

  expired := 0;
  for v_id in
    select n.id from public.lohn_rejection_notifications n
    where n.content_erased_at is null and n.status <> 'sending'
      and n.rejected_at < now() - interval '90 days'
    for update skip locked
  loop
    -- A message that was never sent can no longer be sent. 'unknown' stays 'unknown'.
    update public.lohn_rejection_notifications n
    set status = 'failed', last_error_code = 'EXPIRED'
    where n.id = v_id and n.status = 'pending';
    perform public.internal_lohn_rejection_notification_erase(v_id);
    expired := expired + 1;
  end loop;

  select count(*) filter (where n.status = 'unknown'),
         count(*) filter (where n.status = 'failed'),
         count(*) filter (where n.status = 'blocked')
    into unknown_count, failed_count, blocked_count
  from public.lohn_rejection_notifications n;

  return next;
end;
$$;

-- ---------------------------------------------------------------------
-- claim: at most one due row, optionally for one document. Nothing while the switch is off.
-- ---------------------------------------------------------------------
create function public.lohn_rejection_notification_claim(p_applicant_document_id uuid default null)
returns table (
  notification_id uuid,
  claim_token uuid,
  generation integer,
  applicant_id uuid,
  branch text,
  applicant_first_name text,
  applicant_last_name text,
  document_type text,
  document_side text,
  rejection_reason text,
  rejected_by_name text,
  rejected_at timestamptz,
  payload jsonb
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id uuid;
begin
  if not exists (select 1 from public.lohn_rejection_notification_settings s where s.enabled) then
    return;
  end if;

  select n.id into v_id
  from public.lohn_rejection_notifications n
  where n.status = 'pending'
    and n.next_attempt_at <= now()
    and n.content_erased_at is null
    and (p_applicant_document_id is null or n.applicant_document_id = p_applicant_document_id)
  order by n.next_attempt_at, n.id
  limit 1
  for update skip locked;

  if v_id is null then
    return;
  end if;

  return query
  update public.lohn_rejection_notifications n
  set status = 'sending', claim_token = gen_random_uuid(), claimed_at = now(),
      send_started_at = null, attempts = n.attempts + 1
  where n.id = v_id
  returning n.id, n.claim_token, n.generation, n.applicant_id, n.branch::text,
            n.applicant_first_name, n.applicant_last_name, n.document_type, n.document_side,
            n.rejection_reason, n.rejected_by_name, n.rejected_at, n.payload;
end;
$$;

-- ---------------------------------------------------------------------
-- begin_send: the fence before the provider call. Freezes the message on first use, sets the send
-- marker and returns the message that must be sent. Null = do not send (claim lost or switch off).
-- ---------------------------------------------------------------------
create function public.lohn_rejection_notification_begin_send(
  p_notification_id uuid,
  p_claim_token uuid,
  p_payload jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_stored jsonb;
  v_final jsonb;
begin
  if not exists (select 1 from public.lohn_rejection_notification_settings s where s.enabled) then
    -- Switched off between claim and send: give the row back, nothing was sent.
    update public.lohn_rejection_notifications n
    set status = 'pending', claim_token = null, claimed_at = null, attempts = greatest(n.attempts - 1, 0)
    where n.id = p_notification_id and n.status = 'sending' and n.claim_token = p_claim_token
      and n.send_started_at is null;
    return null;
  end if;

  select n.payload into v_stored
  from public.lohn_rejection_notifications n
  where n.id = p_notification_id and n.status = 'sending' and n.claim_token = p_claim_token
    and n.send_started_at is null and n.content_erased_at is null
  for update;

  if not found then
    return null;
  end if;

  v_final := coalesce(v_stored, p_payload);
  if v_final is null
     or coalesce(v_final ->> 'to', '') = ''
     or coalesce(v_final ->> 'from', '') = ''
     or coalesce(v_final ->> 'subject', '') = ''
     or coalesce(v_final ->> 'html', '') = ''
     or coalesce(v_final ->> 'text', '') = '' then
    raise exception 'incomplete notification payload' using errcode = 'P0004';
  end if;

  update public.lohn_rejection_notifications n
  set payload = v_final,
      payload_sha256 = encode(sha256(convert_to(v_final::text, 'UTF8')), 'hex'),
      recipient_email = v_final ->> 'to',
      send_started_at = now()
  where n.id = p_notification_id;

  return v_final;
end;
$$;

-- ---------------------------------------------------------------------
-- settle: record the outcome of the attempt owned by p_claim_token. False = nothing changed.
-- ---------------------------------------------------------------------
create function public.lohn_rejection_notification_settle(
  p_notification_id uuid,
  p_claim_token uuid,
  p_outcome text,
  p_error_code text default null,
  p_provider_message_id text default null
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_status text;
  v_attempts integer;
  v_started timestamptz;
begin
  if p_outcome is null or p_outcome not in ('accepted', 'rejected', 'unknown', 'blocked') then
    raise exception 'invalid outcome' using errcode = 'P0004';
  end if;

  select n.status, n.attempts, n.send_started_at into v_status, v_attempts, v_started
  from public.lohn_rejection_notifications n
  where n.id = p_notification_id and n.claim_token = p_claim_token
  for update;

  if not found then
    return false;
  end if;

  if p_outcome = 'accepted' then
    if v_status not in ('sending', 'unknown') or v_started is null then
      return false;
    end if;
    update public.lohn_rejection_notifications n
    set status = 'sent', sent_at = now(), provider_message_id = left(p_provider_message_id, 200),
        last_error_code = null, claim_token = null, claimed_at = null
    where n.id = p_notification_id;
    perform public.internal_lohn_rejection_notification_erase(p_notification_id);
    return true;
  end if;

  if v_status <> 'sending' then
    return false;
  end if;

  update public.lohn_rejection_notifications n
  set status = case
        when p_outcome = 'unknown' then 'unknown'
        when p_outcome = 'blocked' then 'blocked'
        when v_attempts >= 5 then 'failed'
        else 'pending'
      end,
      next_attempt_at = case
        when p_outcome = 'rejected' then now() + case v_attempts
          when 1 then interval '15 minutes'
          when 2 then interval '1 hour'
          when 3 then interval '4 hours'
          else interval '12 hours'
        end
        else n.next_attempt_at
      end,
      last_error_code = left(coalesce(nullif(p_error_code, ''), 'UNSPECIFIED'), 60),
      claim_token = case when p_outcome = 'unknown' then n.claim_token end,
      claimed_at = case when p_outcome = 'unknown' then n.claimed_at end,
      send_started_at = case when p_outcome = 'unknown' then n.send_started_at end
  where n.id = p_notification_id;

  return true;
end;
$$;

-- ---------------------------------------------------------------------
-- Manual reconciliation. Database owner only: no API role can execute it.
--   'delivered'  an 'unknown' send was confirmed at the provider or in the mailbox -> sent.
--   'resend'     unknown: requires p_acknowledge_duplicate_risk => true, because the first attempt may
--                have arrived. The same frozen message is queued again.
--                failed / blocked: never accepted, so the message is rebuilt from the facts.
--   'close'      give up without sending -> closed, content erased.
-- ---------------------------------------------------------------------
create function public.internal_lohn_rejection_notification_resolve(
  p_notification_id uuid,
  p_action text,
  p_operator text,
  p_acknowledge_duplicate_risk boolean default false
)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_status text;
  v_erased timestamptz;
begin
  if p_action is null or p_action not in ('delivered', 'resend', 'close')
     or p_operator is null or btrim(p_operator) = '' then
    raise exception 'invalid resolution input' using errcode = 'P0004';
  end if;

  select n.status, n.content_erased_at into v_status, v_erased
  from public.lohn_rejection_notifications n
  where n.id = p_notification_id
  for update;

  if not found then
    raise exception 'notification not found' using errcode = 'P0002';
  end if;

  if v_status not in ('unknown', 'failed', 'blocked') or (p_action = 'delivered' and v_status <> 'unknown') then
    raise exception 'notification is not in a resolvable state' using errcode = 'P0003';
  end if;

  if p_action = 'resend' then
    if v_erased is not null then
      raise exception 'notification content has been erased; it cannot be sent' using errcode = 'P0003';
    end if;
    if v_status = 'unknown' and p_acknowledge_duplicate_risk is not true then
      raise exception 'the earlier attempt may have been delivered; set p_acknowledge_duplicate_risk to resend'
        using errcode = 'P0004';
    end if;
    update public.lohn_rejection_notifications n
    set status = 'pending', attempts = 0, next_attempt_at = now(), last_error_code = null,
        claim_token = null, claimed_at = null, send_started_at = null,
        generation = case when v_status = 'unknown' then n.generation else n.generation + 1 end,
        payload = case when v_status = 'unknown' then n.payload end,
        payload_sha256 = case when v_status = 'unknown' then n.payload_sha256 end,
        recipient_email = case when v_status = 'unknown' then n.recipient_email end,
        resolution = 'resend_requested', resolved_at = now(), resolved_by = btrim(p_operator)
    where n.id = p_notification_id;
    return 'pending';
  end if;

  update public.lohn_rejection_notifications n
  set status = case when p_action = 'delivered' then 'sent' else 'closed' end,
      sent_at = case when p_action = 'delivered' then coalesce(n.send_started_at, now()) end,
      claim_token = null, claimed_at = null,
      resolution = case when p_action = 'delivered' then 'confirmed_delivered' else 'closed_without_send' end,
      resolved_at = now(), resolved_by = btrim(p_operator)
  where n.id = p_notification_id;
  perform public.internal_lohn_rejection_notification_erase(p_notification_id);
  return case when p_action = 'delivered' then 'sent' else 'closed' end;
end;
$$;

-- ---------------------------------------------------------------------
-- Privileges: nothing by default; the application gets exactly four functions.
-- ---------------------------------------------------------------------
revoke all on function public.trg_lohn_rejection_notification_immutable() from public, anon, authenticated, service_role;
revoke all on function public.trg_lohn_rejection_notification_enqueue() from public, anon, authenticated, service_role;
revoke all on function public.internal_lohn_rejection_notification_erase(uuid) from public, anon, authenticated, service_role;
revoke all on function public.internal_lohn_rejection_notification_resolve(uuid, text, text, boolean) from public, anon, authenticated, service_role;
revoke all on function public.lohn_rejection_notification_maintain() from public, anon, authenticated, service_role;
revoke all on function public.lohn_rejection_notification_claim(uuid) from public, anon, authenticated, service_role;
revoke all on function public.lohn_rejection_notification_begin_send(uuid, uuid, jsonb) from public, anon, authenticated, service_role;
revoke all on function public.lohn_rejection_notification_settle(uuid, uuid, text, text, text) from public, anon, authenticated, service_role;
grant execute on function public.lohn_rejection_notification_maintain() to service_role;
grant execute on function public.lohn_rejection_notification_claim(uuid) to service_role;
grant execute on function public.lohn_rejection_notification_begin_send(uuid, uuid, jsonb) to service_role;
grant execute on function public.lohn_rejection_notification_settle(uuid, uuid, text, text, text) to service_role;
