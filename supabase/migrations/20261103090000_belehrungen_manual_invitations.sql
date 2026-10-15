-- Belehrungen manual invitations (B2).
--
-- Office staff manually invite exported employees to their Belehrungen:
-- single and bulk invitation, resend, reminder and invitation-email
-- correction, with a durable history. Purely additive on top of
-- 20261102090000_belehrungen_module_foundation.sql (B1); no B1 row is
-- changed. Depends on: belehrung_cycles, belehrung_invitations,
-- belehrung_settings, internal_belehrung_confirmed_exports, office_users.
--
-- Not in this migration, on purpose:
--   * No automatic trigger of any kind. belehrung_settings.
--     automatic_invitations_enabled stays false and nothing here can
--     change it (no write grant, no function writes it).
--   * No employee-facing flow (B3). The only consumer of a token is
--     belehrung_validate_invitation_token, which answers valid / expired
--     / invalid and nothing else.
--   * No applicant or Zvoove record is written. A corrected invitation
--     email lives in its own table; applicants.email is never touched.
--
-- Live sending is gated in the database as well as in the application:
-- every claim of a real send requires belehrung_settings.
-- live_sending_enabled, which is false, has no write grant and is only
-- meant to be flipped by the (future, explicitly approved) B3 rollout.
--
-- Model
--   belehrung_invitations (B1) one row per live invitation of a cycle.
--       pending  claimed, no provider acceptance confirmed yet
--       sent     provider accepted the email (=> cycle 'invited', i.e.
--                Geschickt)
--       failed   the initial send was confirmed failed (frees the cycle
--                for a new invitation)
--       revoked  (new) withdrawn by an email correction (frees the cycle)
--   belehrung_invitation_sends one row per email attempt (initial,
--       resend, reminder); claimed -> sent | failed | unknown. 'unknown'
--       is an uncertain delivery outcome (timeout, provider 5xx, process
--       died): never retried automatically and never counted as sent.
--   belehrung_invitation_tokens one row per minted link; only the SHA-256
--       hash is stored. prepared (in an email being sent) -> active
--       (provider accepted) -> superseded (a newer accepted send) or
--       revoked (failed send / email correction). At most one active
--       token per invitation (partial unique index), so a resend keeps
--       the old link usable until the replacement is accepted and then
--       swaps in a single transaction.
--   belehrung_invitation_emails the Office-corrected invitation address
--       per employee (who/when), separate from the original email.
--   belehrung_invitation_events append-only history. No token, no email
--       address, no free text.

-- ---------------------------------------------------------------------
-- 1) Settings: database-level live-sending gate (false, no write grant)
-- ---------------------------------------------------------------------
alter table public.belehrung_settings
  add column live_sending_enabled boolean not null default false;

-- ---------------------------------------------------------------------
-- 2) belehrung_invitations: 'revoked' status
-- ---------------------------------------------------------------------
alter table public.belehrung_invitations
  drop constraint belehrung_invitations_status_check;
alter table public.belehrung_invitations
  add constraint belehrung_invitations_status_check
    check (status in ('pending', 'sent', 'failed', 'revoked'));

alter table public.belehrung_invitations
  drop constraint belehrung_invitations_status_consistency;
alter table public.belehrung_invitations
  add constraint belehrung_invitations_status_consistency check (
    (status = 'sent' and sent_at is not null)
    or (status in ('pending', 'failed') and sent_at is null)
    or status = 'revoked'
  );

alter table public.belehrung_invitations
  add column revoked_at timestamptz;

-- ---------------------------------------------------------------------
-- 3) belehrung_invitation_emails
-- ---------------------------------------------------------------------
create function public.internal_belehrung_email_is_valid(p_email text)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select p_email is not null
    and length(p_email) between 3 and 254
    and p_email ~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$';
$$;

revoke all on function public.internal_belehrung_email_is_valid(text) from public;
revoke all on function public.internal_belehrung_email_is_valid(text) from anon;
revoke all on function public.internal_belehrung_email_is_valid(text) from authenticated;
revoke all on function public.internal_belehrung_email_is_valid(text) from service_role;

create table public.belehrung_invitation_emails (
  applicant_id uuid primary key
    references public.applicants (id) on delete restrict,
  email text not null
    check (email = lower(btrim(email)) and public.internal_belehrung_email_is_valid(email)),
  changed_by uuid
    references auth.users (id) on delete set null,
  changed_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------
-- 4) belehrung_invitation_sends
-- ---------------------------------------------------------------------
create table public.belehrung_invitation_sends (
  id uuid primary key default gen_random_uuid(),
  invitation_id uuid not null
    references public.belehrung_invitations (id) on delete cascade,
  kind text not null
    check (kind in ('initial', 'resend', 'reminder')),
  status text not null default 'claimed'
    check (status in ('claimed', 'sent', 'failed', 'unknown')),
  -- Client request key: the same logical submit (double click, retry)
  -- can create at most one send.
  request_key text
    check (request_key is null or length(btrim(request_key)) between 1 and 200),
  initiated_by uuid
    references auth.users (id) on delete set null,
  provider_message_id text,
  error_code text,
  created_at timestamptz not null default now(),
  finalized_at timestamptz,
  constraint belehrung_invitation_sends_finalized_consistency check (
    (status = 'claimed' and finalized_at is null)
    or (status <> 'claimed' and finalized_at is not null)
  )
);

create unique index belehrung_invitation_sends_request_key_key
  on public.belehrung_invitation_sends (request_key)
  where request_key is not null;

-- One send in flight per invitation, enforced by the database.
create unique index belehrung_invitation_sends_one_claimed
  on public.belehrung_invitation_sends (invitation_id)
  where status = 'claimed';

create index idx_belehrung_invitation_sends_invitation
  on public.belehrung_invitation_sends (invitation_id, created_at desc);

create index idx_belehrung_invitation_sends_actor
  on public.belehrung_invitation_sends (initiated_by, created_at desc);

-- ---------------------------------------------------------------------
-- 5) belehrung_invitation_tokens
-- ---------------------------------------------------------------------
create table public.belehrung_invitation_tokens (
  id uuid primary key default gen_random_uuid(),
  invitation_id uuid not null
    references public.belehrung_invitations (id) on delete cascade,
  send_id uuid not null unique
    references public.belehrung_invitation_sends (id) on delete cascade,
  -- SHA-256 hex of the raw token. The raw token exists only in the
  -- request that mints it and in the email.
  token_hash text not null unique
    check (token_hash ~ '^[0-9a-f]{64}$'),
  state text not null default 'prepared'
    check (state in ('prepared', 'active', 'superseded', 'revoked')),
  expires_at timestamptz not null,
  created_at timestamptz not null default now(),
  activated_at timestamptz,
  ended_at timestamptz,
  constraint belehrung_invitation_tokens_state_consistency check (
    (state = 'prepared' and activated_at is null and ended_at is null)
    or (state = 'active' and activated_at is not null and ended_at is null)
    or (state in ('superseded', 'revoked') and ended_at is not null)
  )
);

create unique index belehrung_invitation_tokens_one_active
  on public.belehrung_invitation_tokens (invitation_id)
  where state = 'active';

create index idx_belehrung_invitation_tokens_invitation
  on public.belehrung_invitation_tokens (invitation_id);

-- ---------------------------------------------------------------------
-- 6) belehrung_invitation_events
-- ---------------------------------------------------------------------
create table public.belehrung_invitation_events (
  id uuid primary key default gen_random_uuid(),
  applicant_id uuid not null
    references public.applicants (id) on delete restrict,
  cycle_id uuid
    references public.belehrung_cycles (id) on delete set null,
  invitation_id uuid
    references public.belehrung_invitations (id) on delete set null,
  send_id uuid
    references public.belehrung_invitation_sends (id) on delete set null,
  event_type text not null
    check (event_type in (
      'invitation_prepared', 'invitation_sent', 'resend_sent', 'reminder_sent',
      'email_corrected', 'delivery_failed', 'delivery_unknown', 'invitation_revoked'
    )),
  mode text not null
    check (mode in ('preview', 'live')),
  -- Office user responsible (null for a system action such as expiring a
  -- stale claim).
  actor_id uuid
    references auth.users (id) on delete set null,
  error_code text,
  -- clock_timestamp(), not now(): events written in one transaction (a
  -- correction and its revocation) must keep their order in the history.
  created_at timestamptz not null default clock_timestamp()
);

create index idx_belehrung_invitation_events_applicant
  on public.belehrung_invitation_events (applicant_id, created_at desc);

-- ---------------------------------------------------------------------
-- 7) Privileges: RLS on, no policy, SELECT only for service_role.
--    Every write belongs to a SECURITY DEFINER function below.
-- ---------------------------------------------------------------------
do $$
declare
  t text;
begin
  foreach t in array array[
    'belehrung_invitation_emails', 'belehrung_invitation_sends',
    'belehrung_invitation_tokens', 'belehrung_invitation_events'
  ] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on table public.%I from public', t);
    execute format('revoke all on table public.%I from anon', t);
    execute format('revoke all on table public.%I from authenticated', t);
    execute format('revoke all on table public.%I from service_role', t);
  end loop;
end $$;

-- Tokens are never readable through the API, not even by service_role.
grant select on public.belehrung_invitation_emails to service_role;
grant select on public.belehrung_invitation_sends to service_role;
grant select on public.belehrung_invitation_events to service_role;

-- ---------------------------------------------------------------------
-- 8) Internal helpers (executable by no role, only by the definers below)
-- ---------------------------------------------------------------------
create function public.internal_belehrung_assert_office_scope(
  p_applicant_id uuid,
  p_office_user_id uuid,
  p_office_branch public.branch_enum
)
returns void
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if p_applicant_id is null or p_office_user_id is null or p_office_branch is null then
    raise exception 'applicant, office user and office branch are required' using errcode = 'P0004';
  end if;

  -- Unknown user, wrong branch, unknown applicant, other branch's
  -- applicant and a non-exported applicant are all the same P0002.
  if not exists (
    select 1 from public.office_users u
    where u.id = p_office_user_id and u.branch = p_office_branch
  ) or not exists (
    select 1 from public.internal_belehrung_confirmed_exports(p_office_branch) e
    where e.applicant_id = p_applicant_id
  ) then
    raise exception 'belehrung employee not found' using errcode = 'P0002';
  end if;
end;
$$;

revoke all on function public.internal_belehrung_assert_office_scope(uuid, uuid, public.branch_enum) from public;
revoke all on function public.internal_belehrung_assert_office_scope(uuid, uuid, public.branch_enum) from anon;
revoke all on function public.internal_belehrung_assert_office_scope(uuid, uuid, public.branch_enum) from authenticated;
revoke all on function public.internal_belehrung_assert_office_scope(uuid, uuid, public.branch_enum) from service_role;

-- Eligibility of one send kind for one applicant. Does not lock; callers
-- that write hold the applicant row lock.
--   ok | not_eligible | already_invited | not_invited | missing_email | invalid_email
-- initial   needs no live (pending/sent) invitation
-- resend    needs a live invitation (pending: unconfirmed delivery; sent)
-- reminder  needs a SENT invitation
-- not_eligible: the employee's current cycle is already started/submitted
-- (B3 territory; B2 never invites into it).
create function public.internal_belehrung_send_check(
  p_applicant_id uuid,
  p_kind text
)
returns table (
  outcome text,
  recipient_email text,
  cycle_id uuid,
  cycle_status text,
  invitation_id uuid,
  invitation_status text
)
language plpgsql
stable
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_cycle_id uuid;
  v_cycle_status text;
  v_inv_id uuid;
  v_inv_status text;
  v_email text;
begin
  select c.id, c.status into v_cycle_id, v_cycle_status
  from public.belehrung_cycles c
  where c.applicant_id = p_applicant_id
  order by c.cycle_number desc
  limit 1;

  if v_cycle_id is not null then
    select i.id, i.status into v_inv_id, v_inv_status
    from public.belehrung_invitations i
    where i.cycle_id = v_cycle_id and i.status in ('pending', 'sent');
  end if;

  select coalesce(
           (select e.email from public.belehrung_invitation_emails e where e.applicant_id = p_applicant_id),
           lower(btrim(a.email)))
  into v_email
  from public.applicants a
  where a.id = p_applicant_id;

  cycle_id := v_cycle_id;
  cycle_status := v_cycle_status;
  invitation_id := v_inv_id;
  invitation_status := v_inv_status;
  recipient_email := v_email;

  if v_cycle_status in ('in_progress', 'submitted') then
    outcome := 'not_eligible';
  elsif p_kind = 'initial' and v_inv_id is not null then
    outcome := 'already_invited';
  elsif p_kind = 'resend' and v_inv_id is null then
    outcome := 'not_invited';
  elsif p_kind = 'reminder' and v_inv_status is distinct from 'sent' then
    outcome := 'not_invited';
  elsif v_email is null or btrim(v_email) = '' then
    outcome := 'missing_email';
  elsif not public.internal_belehrung_email_is_valid(v_email) then
    outcome := 'invalid_email';
  else
    outcome := 'ok';
  end if;

  return next;
end;
$$;

revoke all on function public.internal_belehrung_send_check(uuid, text) from public;
revoke all on function public.internal_belehrung_send_check(uuid, text) from anon;
revoke all on function public.internal_belehrung_send_check(uuid, text) from authenticated;
revoke all on function public.internal_belehrung_send_check(uuid, text) from service_role;

-- A claim whose process died never finalizes. After 10 minutes it is an
-- UNKNOWN outcome (the email may have gone out), never 'failed' and never
-- retried automatically. Its token stays 'prepared', i.e. unusable.
create function public.internal_belehrung_expire_stale_sends(p_applicant_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  r record;
begin
  for r in
    update public.belehrung_invitation_sends s
    set status = 'unknown', error_code = 'claim_expired', finalized_at = now()
    from public.belehrung_invitations i
    join public.belehrung_cycles c on c.id = i.cycle_id
    where s.invitation_id = i.id
      and c.applicant_id = p_applicant_id
      and s.status = 'claimed'
      and s.created_at < now() - interval '10 minutes'
    returning s.id as send_id, s.invitation_id, i.cycle_id, s.initiated_by
  loop
    insert into public.belehrung_invitation_events (
      applicant_id, cycle_id, invitation_id, send_id, event_type, mode, actor_id, error_code
    )
    values (p_applicant_id, r.cycle_id, r.invitation_id, r.send_id, 'delivery_unknown', 'live', null, 'claim_expired');
  end loop;
end;
$$;

revoke all on function public.internal_belehrung_expire_stale_sends(uuid) from public;
revoke all on function public.internal_belehrung_expire_stale_sends(uuid) from anon;
revoke all on function public.internal_belehrung_expire_stale_sends(uuid) from authenticated;
revoke all on function public.internal_belehrung_expire_stale_sends(uuid) from service_role;

-- ---------------------------------------------------------------------
-- 9) office_get_belehrung_invitation_targets — review step of a single or
--    bulk invitation. Read-only. Applicants that are unknown, another
--    branch's or not exported are simply absent from the result.
-- ---------------------------------------------------------------------
create function public.office_get_belehrung_invitation_targets(
  p_applicant_ids uuid[],
  p_office_user_id uuid,
  p_office_branch public.branch_enum
)
returns table (
  applicant_id uuid,
  first_name text,
  last_name text,
  personalnummer text,
  recipient_email text,
  email_overridden boolean,
  eligibility text
)
language plpgsql
stable
security definer
set search_path = ''
as $$
#variable_conflict use_column
begin
  if p_applicant_ids is null or p_office_user_id is null or p_office_branch is null
     or coalesce(array_length(p_applicant_ids, 1), 0) not between 1 and 100 then
    raise exception 'between 1 and 100 applicants, office user and branch are required' using errcode = 'P0004';
  end if;

  if not exists (
    select 1 from public.office_users u where u.id = p_office_user_id and u.branch = p_office_branch
  ) then
    raise exception 'belehrung employee not found' using errcode = 'P0002';
  end if;

  return query
  select e.applicant_id, p.first_name, p.last_name, e.personalnummer,
         chk.recipient_email,
         exists (select 1 from public.belehrung_invitation_emails o where o.applicant_id = e.applicant_id),
         chk.outcome
  from public.internal_belehrung_confirmed_exports(p_office_branch) e
  join public.applicant_profiles p on p.applicant_id = e.applicant_id
  cross join lateral public.internal_belehrung_send_check(e.applicant_id, 'initial') chk
  where e.applicant_id = any (p_applicant_ids)
  order by p.last_name, p.first_name, e.applicant_id;
end;
$$;

revoke all on function public.office_get_belehrung_invitation_targets(uuid[], uuid, public.branch_enum) from public;
revoke all on function public.office_get_belehrung_invitation_targets(uuid[], uuid, public.branch_enum) from anon;
revoke all on function public.office_get_belehrung_invitation_targets(uuid[], uuid, public.branch_enum) from authenticated;
grant execute on function public.office_get_belehrung_invitation_targets(uuid[], uuid, public.branch_enum) to service_role;

-- ---------------------------------------------------------------------
-- 10) office_record_belehrung_invitation_preview — PREVIEW mode. Checks
--     eligibility exactly like a real claim and records an
--     'invitation_prepared' event (mode 'preview'). It creates no cycle,
--     invitation, send or token, so nothing can become usable and the
--     employee never moves to Geschickt.
-- ---------------------------------------------------------------------
create function public.office_record_belehrung_invitation_preview(
  p_applicant_id uuid,
  p_office_user_id uuid,
  p_office_branch public.branch_enum,
  p_kind text
)
returns table (
  outcome text,
  recipient_email text,
  first_name text
)
language plpgsql
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_chk record;
begin
  if p_kind is null or p_kind not in ('initial', 'resend', 'reminder') then
    raise exception 'invalid kind' using errcode = 'P0004';
  end if;

  perform public.internal_belehrung_assert_office_scope(p_applicant_id, p_office_user_id, p_office_branch);

  perform 1 from public.applicants a where a.id = p_applicant_id for update;
  perform public.internal_belehrung_expire_stale_sends(p_applicant_id);

  select * into v_chk from public.internal_belehrung_send_check(p_applicant_id, p_kind);

  outcome := v_chk.outcome;
  recipient_email := v_chk.recipient_email;
  select p.first_name into first_name from public.applicant_profiles p where p.applicant_id = p_applicant_id;

  if v_chk.outcome = 'ok' then
    insert into public.belehrung_invitation_events (
      applicant_id, cycle_id, invitation_id, event_type, mode, actor_id
    )
    values (p_applicant_id, v_chk.cycle_id, v_chk.invitation_id, 'invitation_prepared', 'preview', p_office_user_id);
  end if;

  return next;
end;
$$;

revoke all on function public.office_record_belehrung_invitation_preview(uuid, uuid, public.branch_enum, text) from public;
revoke all on function public.office_record_belehrung_invitation_preview(uuid, uuid, public.branch_enum, text) from anon;
revoke all on function public.office_record_belehrung_invitation_preview(uuid, uuid, public.branch_enum, text) from authenticated;
grant execute on function public.office_record_belehrung_invitation_preview(uuid, uuid, public.branch_enum, text) to service_role;

-- ---------------------------------------------------------------------
-- 11) office_claim_belehrung_invitation — LIVE mode, step 1 of 3
--     (claim -> send -> finalize). One transaction, serialized per
--     applicant by the applicant row lock.
--
-- outcome (every non-'claimed' outcome wrote nothing, except that stale
-- claims of this applicant are first expired to 'unknown'):
--   claimed            send_id/recipient_email/first_name/expires_at set
--   duplicate_request  this request_key was already used (send_id = that send)
--   in_flight          a send for this employee is still being delivered
--   rate_limited       p_hourly_limit sends by this Office user in the last hour
--   not_eligible | already_invited | not_invited | missing_email | invalid_email
--   cooldown           a resend/reminder was accepted (or its outcome is
--                      unknown) less than p_cooldown_seconds ago;
--                      retry_after_seconds says how long to wait. Failed
--                      deliveries never start a cooldown.
-- Raised: P0004 invalid input; P0005 live sending not enabled; P0002
-- unknown user / applicant / other branch / not exported.
-- ---------------------------------------------------------------------
create function public.office_claim_belehrung_invitation(
  p_applicant_id uuid,
  p_office_user_id uuid,
  p_office_branch public.branch_enum,
  p_kind text,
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
  v_chk record;
  v_existing_applicant uuid;
  v_existing_send uuid;
  v_cycle_id uuid;
  v_invitation_id uuid;
  v_send_id uuid;
  v_last timestamptz;
  v_remaining numeric;
begin
  if p_kind is null or p_kind not in ('initial', 'resend', 'reminder')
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

  perform public.internal_belehrung_assert_office_scope(p_applicant_id, p_office_user_id, p_office_branch);

  -- Serializes every concurrent request for this employee.
  perform 1 from public.applicants a where a.id = p_applicant_id for update;

  select s.id, c.applicant_id into v_existing_send, v_existing_applicant
  from public.belehrung_invitation_sends s
  join public.belehrung_invitations i on i.id = s.invitation_id
  join public.belehrung_cycles c on c.id = i.cycle_id
  where s.request_key = p_request_key;

  if v_existing_send is not null then
    if v_existing_applicant <> p_applicant_id then
      raise exception 'request key belongs to another employee' using errcode = 'P0004';
    end if;
    outcome := 'duplicate_request';
    send_id := v_existing_send;
    return next;
    return;
  end if;

  perform public.internal_belehrung_expire_stale_sends(p_applicant_id);

  if exists (
    select 1
    from public.belehrung_invitation_sends s
    join public.belehrung_invitations i on i.id = s.invitation_id
    join public.belehrung_cycles c on c.id = i.cycle_id
    where c.applicant_id = p_applicant_id and s.status = 'claimed'
  ) then
    outcome := 'in_flight';
    return next;
    return;
  end if;

  if (select count(*) from public.belehrung_invitation_sends s
      where s.initiated_by = p_office_user_id and s.created_at > now() - interval '1 hour') >= p_hourly_limit then
    outcome := 'rate_limited';
    return next;
    return;
  end if;

  select * into v_chk from public.internal_belehrung_send_check(p_applicant_id, p_kind);
  if v_chk.outcome <> 'ok' then
    outcome := v_chk.outcome;
    return next;
    return;
  end if;

  -- Cooldown between accepted (or possibly accepted) sends of the same
  -- live invitation. The initial send has no live invitation yet.
  if v_chk.invitation_id is not null and p_cooldown_seconds > 0 then
    select max(s.finalized_at) into v_last
    from public.belehrung_invitation_sends s
    where s.invitation_id = v_chk.invitation_id and s.status in ('sent', 'unknown');

    if v_last is not null and v_last + make_interval(secs => p_cooldown_seconds) > now() then
      v_remaining := extract(epoch from (v_last + make_interval(secs => p_cooldown_seconds) - now()));
      outcome := 'cooldown';
      retry_after_seconds := greatest(1, ceil(v_remaining))::integer;
      return next;
      return;
    end if;
  end if;

  if p_kind = 'initial' then
    v_cycle_id := v_chk.cycle_id;
    if v_cycle_id is null then
      -- Created only here, for an employee with a confirmed export (the
      -- B1 trigger re-checks that). Never created by a preview.
      insert into public.belehrung_cycles (applicant_id, cycle_number, origin, status, period_start, created_by)
      values (p_applicant_id, 1, 'initial', 'pending', current_date, p_office_user_id)
      returning id into v_cycle_id;
    end if;

    insert into public.belehrung_invitations (cycle_id, status, trigger, initiated_by)
    values (v_cycle_id, 'pending', 'manual', p_office_user_id)
    returning id into v_invitation_id;
  else
    v_cycle_id := v_chk.cycle_id;
    v_invitation_id := v_chk.invitation_id;
  end if;

  insert into public.belehrung_invitation_sends (invitation_id, kind, status, request_key, initiated_by)
  values (v_invitation_id, p_kind, 'claimed', p_request_key, p_office_user_id)
  returning id into v_send_id;

  insert into public.belehrung_invitation_tokens (invitation_id, send_id, token_hash, expires_at)
  values (v_invitation_id, v_send_id, p_token_hash, p_expires_at);

  outcome := 'claimed';
  send_id := v_send_id;
  recipient_email := v_chk.recipient_email;
  select p.first_name into first_name from public.applicant_profiles p where p.applicant_id = p_applicant_id;
  expires_at := p_expires_at;
  return next;
end;
$$;

revoke all on function public.office_claim_belehrung_invitation(uuid, uuid, public.branch_enum, text, text, timestamptz, text, integer, integer) from public;
revoke all on function public.office_claim_belehrung_invitation(uuid, uuid, public.branch_enum, text, text, timestamptz, text, integer, integer) from anon;
revoke all on function public.office_claim_belehrung_invitation(uuid, uuid, public.branch_enum, text, text, timestamptz, text, integer, integer) from authenticated;
grant execute on function public.office_claim_belehrung_invitation(uuid, uuid, public.branch_enum, text, text, timestamptz, text, integer, integer) to service_role;

-- ---------------------------------------------------------------------
-- 12) office_finalize_belehrung_send — step 3 of 3.
--     p_outcome:
--       sent     the provider ACCEPTED the email (confirmed). Activates
--                the new link, supersedes every older one, and only now
--                moves a pending invitation to 'sent' and the cycle to
--                'invited' (Geschickt).
--       failed   confirmed failure (the provider rejected it). The new
--                link is revoked; the previous link is untouched. A failed
--                INITIAL send marks the invitation 'failed'.
--       unknown  uncertain (timeout, provider 5xx, response lost). Nothing
--                is activated, nothing becomes Geschickt, no retry.
--     Result: recorded | revoked (accepted, but an email correction had
--     already revoked this link: the link stays dead) | not_claimed
--     (already finalized, expired or not this user's send).
-- ---------------------------------------------------------------------
create function public.office_finalize_belehrung_send(
  p_send_id uuid,
  p_office_user_id uuid,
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
  if p_send_id is null or p_office_user_id is null or p_outcome not in ('sent', 'failed', 'unknown') then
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
  where s.id = p_send_id and s.status = 'claimed' and s.initiated_by = p_office_user_id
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
    v_applicant_id, v_cycle_id, v_invitation_id, p_send_id, v_event, 'live', p_office_user_id,
    case when p_outcome = 'sent' then null else left(coalesce(p_error_code, 'unspecified'), 100) end
  );

  return v_result;
end;
$$;

revoke all on function public.office_finalize_belehrung_send(uuid, uuid, text, text, text) from public;
revoke all on function public.office_finalize_belehrung_send(uuid, uuid, text, text, text) from anon;
revoke all on function public.office_finalize_belehrung_send(uuid, uuid, text, text, text) from authenticated;
grant execute on function public.office_finalize_belehrung_send(uuid, uuid, text, text, text) to service_role;

-- ---------------------------------------------------------------------
-- 13) office_correct_belehrung_email — correct the INVITATION address.
--     Only belehrung_invitation_emails is written; applicants.email and
--     every Zvoove record stay as they are.
--
--     Revocation (explicit): the old address may be wrong or belong to a
--     third party, so every unconsumed link of the employee's live
--     invitation (active AND prepared) is revoked immediately and the
--     invitation becomes 'revoked'. An 'invited' cycle goes back to
--     'pending' (Exportiert): nobody holds a valid invitation for the
--     corrected address yet, so Geschickt would be wrong. Office then
--     sends a fresh initial invitation. Preview mode does not apply:
--     the correction itself is a plain data fix and needs no email.
--     Refused while a send is in flight.
--
--     outcome: corrected | unchanged | in_flight | invalid_email
-- ---------------------------------------------------------------------
create function public.office_correct_belehrung_email(
  p_applicant_id uuid,
  p_new_email text,
  p_office_user_id uuid,
  p_office_branch public.branch_enum,
  p_mode text
)
returns table (
  outcome text,
  invitation_revoked boolean
)
language plpgsql
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_email text := lower(btrim(coalesce(p_new_email, '')));
  v_current text;
  v_cycle_id uuid;
  v_cycle_status text;
  v_inv_id uuid;
begin
  if p_mode is null or p_mode not in ('preview', 'live') then
    raise exception 'invalid mode' using errcode = 'P0004';
  end if;

  perform public.internal_belehrung_assert_office_scope(p_applicant_id, p_office_user_id, p_office_branch);

  invitation_revoked := false;

  if not public.internal_belehrung_email_is_valid(v_email) then
    outcome := 'invalid_email';
    return next;
    return;
  end if;

  perform 1 from public.applicants a where a.id = p_applicant_id for update;
  perform public.internal_belehrung_expire_stale_sends(p_applicant_id);

  if exists (
    select 1
    from public.belehrung_invitation_sends s
    join public.belehrung_invitations i on i.id = s.invitation_id
    join public.belehrung_cycles c on c.id = i.cycle_id
    where c.applicant_id = p_applicant_id and s.status = 'claimed'
  ) then
    outcome := 'in_flight';
    return next;
    return;
  end if;

  select coalesce(
           (select e.email from public.belehrung_invitation_emails e where e.applicant_id = p_applicant_id),
           lower(btrim(a.email)))
  into v_current
  from public.applicants a where a.id = p_applicant_id;

  if v_current is not distinct from v_email then
    outcome := 'unchanged';
    return next;
    return;
  end if;

  insert into public.belehrung_invitation_emails (applicant_id, email, changed_by, changed_at)
  values (p_applicant_id, v_email, p_office_user_id, now())
  on conflict (applicant_id) do update
    set email = excluded.email, changed_by = excluded.changed_by, changed_at = excluded.changed_at;

  select c.id, c.status into v_cycle_id, v_cycle_status
  from public.belehrung_cycles c
  where c.applicant_id = p_applicant_id
  order by c.cycle_number desc
  limit 1;

  if v_cycle_id is not null then
    select i.id into v_inv_id
    from public.belehrung_invitations i
    where i.cycle_id = v_cycle_id and i.status in ('pending', 'sent');
  end if;

  if v_inv_id is not null then
    update public.belehrung_invitation_tokens t
    set state = 'revoked', ended_at = now()
    where t.invitation_id = v_inv_id and t.state in ('active', 'prepared');

    update public.belehrung_invitations i
    set status = 'revoked', revoked_at = now()
    where i.id = v_inv_id;

    update public.belehrung_cycles c
    set status = 'pending'
    where c.id = v_cycle_id and c.status = 'invited';

    invitation_revoked := true;
  end if;

  insert into public.belehrung_invitation_events (applicant_id, cycle_id, invitation_id, event_type, mode, actor_id)
  values (p_applicant_id, v_cycle_id, v_inv_id, 'email_corrected', p_mode, p_office_user_id);

  if invitation_revoked then
    insert into public.belehrung_invitation_events (applicant_id, cycle_id, invitation_id, event_type, mode, actor_id)
    values (p_applicant_id, v_cycle_id, v_inv_id, 'invitation_revoked', p_mode, p_office_user_id);
  end if;

  outcome := 'corrected';
  return next;
end;
$$;

revoke all on function public.office_correct_belehrung_email(uuid, text, uuid, public.branch_enum, text) from public;
revoke all on function public.office_correct_belehrung_email(uuid, text, uuid, public.branch_enum, text) from anon;
revoke all on function public.office_correct_belehrung_email(uuid, text, uuid, public.branch_enum, text) from authenticated;
grant execute on function public.office_correct_belehrung_email(uuid, text, uuid, public.branch_enum, text) to service_role;

-- ---------------------------------------------------------------------
-- 14) office_get_belehrung_invitation_state — detail page data.
--     No token, no hash, no provider id. Branch-scoped like the B1
--     detail RPC (same P0002 for unknown / other branch / not exported).
-- ---------------------------------------------------------------------
create function public.office_get_belehrung_invitation_state(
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
  v_last_unconfirmed boolean;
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
    'events', v_events
  );
end;
$$;

revoke all on function public.office_get_belehrung_invitation_state(uuid, public.branch_enum) from public;
revoke all on function public.office_get_belehrung_invitation_state(uuid, public.branch_enum) from anon;
revoke all on function public.office_get_belehrung_invitation_state(uuid, public.branch_enum) from authenticated;
grant execute on function public.office_get_belehrung_invitation_state(uuid, public.branch_enum) to service_role;

-- ---------------------------------------------------------------------
-- 15) belehrung_validate_invitation_token — the only reader of tokens.
--     Takes the SHA-256 hash (hashing happens server-side in the app),
--     answers 'valid' | 'expired' | 'invalid' and nothing about the
--     employee. Revoked, superseded, prepared (never accepted) and
--     unknown links are all 'invalid'.
-- ---------------------------------------------------------------------
create function public.belehrung_validate_invitation_token(p_token_hash text)
returns text
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_expires timestamptz;
  v_inv_status text;
  v_cycle_status text;
begin
  if p_token_hash is null or p_token_hash !~ '^[0-9a-f]{64}$' then
    return 'invalid';
  end if;

  select t.expires_at, i.status, c.status into v_expires, v_inv_status, v_cycle_status
  from public.belehrung_invitation_tokens t
  join public.belehrung_invitations i on i.id = t.invitation_id
  join public.belehrung_cycles c on c.id = i.cycle_id
  where t.token_hash = p_token_hash and t.state = 'active';

  if not found or v_inv_status <> 'sent' or v_cycle_status = 'submitted' then
    return 'invalid';
  end if;

  if v_expires <= now() then
    return 'expired';
  end if;

  return 'valid';
end;
$$;

revoke all on function public.belehrung_validate_invitation_token(text) from public;
revoke all on function public.belehrung_validate_invitation_token(text) from anon;
revoke all on function public.belehrung_validate_invitation_token(text) from authenticated;
grant execute on function public.belehrung_validate_invitation_token(text) to service_role;
