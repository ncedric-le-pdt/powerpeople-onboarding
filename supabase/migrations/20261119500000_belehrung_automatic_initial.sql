-- BEL-P8: automatic first invitation for NEW applicants, a protected go-live cutoff, and the historical paper marker.
--
-- Business rule. Applicants exported BEFORE the digital Belehrungen go-live already signed the paper Belehrungen.
-- They are never invited automatically. Applicants whose FIRST qualifying export happens at or after the cutoff
-- (belehrung_settings.automatic_enabled_at, the approved go-live timestamp) are invited automatically, once the
-- automatic flag is switched on by the database owner (separate production authorization; nothing here enables it).
--
-- Classification (historical vs new) uses the EARLIEST qualifying full export, including partial_success, so a
-- historical applicant can never become new through a later re-export. Eligibility for an AUTOMATIC invitation is
-- stricter: a new applicant, a successful full export (success / already_current: a partial_success alone never
-- triggers sending), a verified zvoove link (Personalnummer and resolved resource id), an unarchived applicant,
-- a usable email, and no cycle or only an unfinished first cycle without a live invitation.
--
-- Failure handling. Missing / invalid email, no verified link and a partial-only export are PERMANENT for the
-- scheduler: the applicant is simply not due (nothing is retried every run) and appears in the Office exception list
-- with a reason code; fixing the cause (email, link, export) makes the applicant due again by itself. A confirmed
-- failed send is retried at most 3 times with a growing wait (15 minutes, 1 hour, 4 hours) and is then an Office
-- exception (send_failed_exhausted). An UNKNOWN provider outcome leaves a live (pending) invitation, which blocks
-- every further automatic send until Office resolves it through the existing recovery.
--
-- Reuses the existing claim, finalize, request-key idempotency, one-claimed-send, cooldown, hourly limit and
-- live_sending_enabled gate. No data is written by this migration and no flag is changed.

-- ---------------------------------------------------------------------
-- 1) Audit column: a manual first invitation sent to a historical applicant with explicit confirmation.
-- ---------------------------------------------------------------------
alter table public.belehrung_invitations
  add column historical_confirmed boolean not null default false;

-- ---------------------------------------------------------------------
-- 2) The go-live cutoff is protected: set once, never moved or cleared, never backdated, and the automatic flag
--    can only be switched on once the cutoff has been reached. (Updates are database-owner only already.)
-- ---------------------------------------------------------------------
create function public.guard_belehrung_automatic_cutoff()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if old.automatic_enabled_at is not null
     and new.automatic_enabled_at is distinct from old.automatic_enabled_at then
    raise exception 'the go-live cutoff is immutable once set' using errcode = 'P0006';
  end if;

  if old.automatic_enabled_at is null
     and new.automatic_enabled_at is not null
     and new.automatic_enabled_at < now() - interval '5 minutes' then
    raise exception 'the go-live cutoff cannot be set in the past' using errcode = 'P0006';
  end if;

  if new.automatic_invitations_enabled
     and not old.automatic_invitations_enabled
     and (new.automatic_enabled_at is null or new.automatic_enabled_at > now()) then
    raise exception 'automatic invitations can only be enabled once the go-live cutoff has been reached'
      using errcode = 'P0006';
  end if;

  return new;
end;
$$;

revoke all on function public.guard_belehrung_automatic_cutoff() from public, anon, authenticated, service_role;

create trigger belehrung_automatic_cutoff_guard
  before update on public.belehrung_settings
  for each row execute function public.guard_belehrung_automatic_cutoff();

-- ---------------------------------------------------------------------
-- 3) Classification. No cutoff means nobody is "new" yet: everybody is historical (fail closed).
-- ---------------------------------------------------------------------
create function public.internal_belehrung_is_historical(p_first_export timestamptz)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(
    (select s.automatic_enabled_at is null or p_first_export < s.automatic_enabled_at
       from public.belehrung_settings s),
    true);
$$;

revoke all on function public.internal_belehrung_is_historical(timestamptz) from public, anon, authenticated, service_role;

-- ---------------------------------------------------------------------
-- 4) New applicants who still need their first invitation, with the reason they are or are not due.
--    reason: due | retry_wait | no_verified_link | partial_export_only | missing_email | invalid_email
--            | send_failed_exhausted
--    Only applicants whose first qualifying export is at or after the cutoff are ever returned.
-- ---------------------------------------------------------------------
create function public.internal_belehrung_auto_initial_candidates()
returns table (
  applicant_id uuid,
  branch public.branch_enum,
  first_export_at timestamptz,
  reason text,
  failed_attempts integer
)
language sql
stable
security definer
set search_path = ''
as $$
  with st as (select * from public.belehrung_settings),
  ex as (
    select att.applicant_id,
           min(att.resolved_at) as first_export_at,
           bool_or(att.status in ('success', 'already_current')) as has_success
    from public.applicant_zvoove_export_attempts att
    where att.scope = 'full'
      and att.status in ('success', 'already_current', 'partial_success')
      and att.resolved_at is not null
    group by att.applicant_id
  ),
  cand as (
    select a.id as applicant_id, p.branch, ex.first_export_at, ex.has_success,
           (l.id is not null
            and btrim(l.personalnummer) <> ''
            and l.zvoove_resource_id is not null
            and btrim(l.zvoove_resource_id) <> '') as link_verified,
           coalesce(
             (select o.email from public.belehrung_invitation_emails o where o.applicant_id = a.id),
             lower(btrim(a.email))) as email
    from ex
    cross join st
    join public.applicants a on a.id = ex.applicant_id and a.status <> 'archived'
    join public.applicant_profiles p on p.applicant_id = a.id
    left join public.zvoove_links l on l.applicant_id = a.id
    where st.automatic_enabled_at is not null
      and ex.first_export_at >= st.automatic_enabled_at
  ),
  cyc as (
    select distinct on (c.applicant_id) c.*
    from public.belehrung_cycles c
    order by c.applicant_id, c.cycle_number desc
  ),
  state as (
    select cand.*,
           (select count(*)::integer
              from public.belehrung_invitations i
             where i.cycle_id = cyc.id and i.trigger = 'automatic' and i.status = 'failed') as failed_attempts,
           (select max(s.finalized_at)
              from public.belehrung_invitation_sends s
              join public.belehrung_invitations i on i.id = s.invitation_id
             where i.cycle_id = cyc.id and i.trigger = 'automatic' and s.status = 'failed') as last_failed_at
    from cand
    left join cyc on cyc.applicant_id = cand.applicant_id
    where cyc.id is null
       or (cyc.cycle_number = 1
           and cyc.origin = 'initial'
           and cyc.status = 'pending'
           and not exists (
             select 1 from public.belehrung_invitations i
             where i.cycle_id = cyc.id and i.status in ('pending', 'sent')))
  )
  select s.applicant_id, s.branch, s.first_export_at,
         case
           when not s.link_verified then 'no_verified_link'
           when not s.has_success then 'partial_export_only'
           when s.email is null or btrim(s.email) = '' then 'missing_email'
           when not public.internal_belehrung_email_is_valid(s.email) then 'invalid_email'
           when s.failed_attempts >= 3 then 'send_failed_exhausted'
           when s.failed_attempts > 0
                and s.last_failed_at + make_interval(mins => 15 * (4 ^ (s.failed_attempts - 1))::integer) > now()
             then 'retry_wait'
           else 'due'
         end,
         s.failed_attempts
  from state s;
$$;

revoke all on function public.internal_belehrung_auto_initial_candidates() from public, anon, authenticated, service_role;

-- ---------------------------------------------------------------------
-- 5) Jobs: the 'initial' kind (job_due and claim). Everything else of both functions is unchanged.
-- ---------------------------------------------------------------------
create or replace function public.internal_belehrung_job_due()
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
    and e.next_renewal_due_on - st.renewal_lead_days <= (now() at time zone 'Europe/Berlin')::date
  union all
  -- BEL-P8: the first invitation of a NEW applicant (first qualifying export at or after the go-live cutoff).
  -- ref_id = the applicant, sequence = the attempt number. A historical applicant can never appear here.
  select 'initial'::text, c.applicant_id, c.applicant_id, c.failed_attempts + 1
  from public.internal_belehrung_auto_initial_candidates() c
  cross join st
  where st.automatic_invitations_enabled
    and c.reason = 'due';
$$;

create or replace function public.belehrung_job_claim_send(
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
  v_attempt integer;
begin
  if p_kind is null or p_kind not in ('reminder', 'renewal', 'initial')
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

  if p_kind = 'initial' then
    select a.id into v_applicant_id from public.applicants a where a.id = p_ref_id;
  elsif p_kind = 'reminder' then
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
  elsif p_kind = 'initial' then
    v_send_kind := 'initial';
    -- First invitation of a new applicant. After a confirmed failed attempt the cycle exists already and is reused.
    select c.id into v_cycle_id
    from public.belehrung_cycles c where c.applicant_id = v_applicant_id and c.cycle_number = 1;
    if v_cycle_id is null then
      -- The B1 trigger re-checks the confirmed export.
      insert into public.belehrung_cycles (applicant_id, cycle_number, origin, status, period_start, created_by)
      values (v_applicant_id, 1, 'initial', 'pending', (now() at time zone 'Europe/Berlin')::date, null)
      returning id into v_cycle_id;
    end if;

    select count(*) + 1 into v_attempt
    from public.belehrung_invitations i
    where i.cycle_id = v_cycle_id and i.trigger = 'automatic' and i.status = 'failed';

    insert into public.belehrung_invitations (cycle_id, status, trigger, idempotency_key)
    values (v_cycle_id, 'pending', 'automatic', 'belehrung-initial:' || v_applicant_id::text || ':' || v_attempt::text)
    returning id into v_invitation_id;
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

-- ---------------------------------------------------------------------
-- 6) Manual claim: explicit confirmation for a historical applicant. The old signature is replaced.
-- ---------------------------------------------------------------------
drop function public.office_claim_belehrung_invitation(uuid, uuid, public.branch_enum, text, text, timestamptz, text, integer, integer);

create function public.office_claim_belehrung_invitation(
  p_applicant_id uuid,
  p_office_user_id uuid,
  p_office_branch public.branch_enum,
  p_kind text,
  p_token_hash text,
  p_expires_at timestamptz,
  p_request_key text,
  p_cooldown_seconds integer,
  p_hourly_limit integer,
  p_historical_confirmed boolean default false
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
  v_historical boolean;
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

  -- BEL-P8: an applicant whose first qualifying export predates the go-live cutoff already signed the paper
  -- Belehrung. A first (digital) invitation then needs the explicit confirmation of the caller; a repeat of an
  -- existing invitation (resend, reminder) does not, the first invitation was confirmed already.
  if p_kind = 'initial' then
    select public.internal_belehrung_is_historical(e.exported_at) into v_historical
    from public.internal_belehrung_confirmed_exports(p_office_branch) e
    where e.applicant_id = p_applicant_id;
    v_historical := coalesce(v_historical, true);
    if v_historical and not coalesce(p_historical_confirmed, false) then
      outcome := 'historical_unconfirmed';
      return next;
      return;
    end if;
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

    insert into public.belehrung_invitations (cycle_id, status, trigger, initiated_by, historical_confirmed)
    values (v_cycle_id, 'pending', 'manual', p_office_user_id, v_historical and p_historical_confirmed)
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

revoke all on function public.office_claim_belehrung_invitation(uuid, uuid, public.branch_enum, text, text, timestamptz, text, integer, integer, boolean) from public, anon, authenticated;
grant execute on function public.office_claim_belehrung_invitation(uuid, uuid, public.branch_enum, text, text, timestamptz, text, integer, integer, boolean) to service_role;

-- ---------------------------------------------------------------------
-- 7) Office read models: the historical marker.
-- ---------------------------------------------------------------------
drop function public.office_get_belehrung_invitation_targets(uuid[], uuid, public.branch_enum);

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
  eligibility text,
  is_historical boolean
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
         chk.outcome,
         public.internal_belehrung_is_historical(e.exported_at)
  from public.internal_belehrung_confirmed_exports(p_office_branch) e
  join public.applicant_profiles p on p.applicant_id = e.applicant_id
  cross join lateral public.internal_belehrung_send_check(e.applicant_id, 'initial') chk
  where e.applicant_id = any (p_applicant_ids)
  order by p.last_name, p.first_name, e.applicant_id;
end;
$$;

revoke all on function public.office_get_belehrung_invitation_targets(uuid[], uuid, public.branch_enum) from public, anon, authenticated;
grant execute on function public.office_get_belehrung_invitation_targets(uuid[], uuid, public.branch_enum) to service_role;

create or replace function public.office_list_belehrungen(
  p_view text,
  p_page integer default 1,
  p_page_size integer default 25,
  p_office_branch public.branch_enum default null
)
returns table (
  items jsonb,
  total_count bigint
)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_offset integer;
begin
  if p_office_branch is null then
    raise exception 'office branch is required' using errcode = 'P0004';
  end if;

  if p_view is null or p_view not in ('exportiert', 'geschickt', 'noch_offen', 'abgegeben') then
    raise exception 'invalid view' using errcode = 'P0004';
  end if;

  if p_page is null or p_page < 1 then
    raise exception 'page must be >= 1' using errcode = 'P0004';
  end if;

  if p_page_size is null or p_page_size < 1 or p_page_size > 100 then
    raise exception 'page_size must be between 1 and 100' using errcode = 'P0004';
  end if;

  v_offset := (p_page - 1) * p_page_size;

  return query
  with filtered as (
    select
      e.applicant_id,
      e.personalnummer,
      e.exported_at,
      cc.status as cycle_status,
      cc.invited_at,
      cc.folgebelehrung_completed_at,
      cc.sicherheitsbelehrung_completed_at,
      cc.submitted_at,
      cc.next_renewal_due_on,
      p.first_name,
      p.last_name
    from public.internal_belehrung_confirmed_exports(p_office_branch) e
    join public.applicant_profiles p on p.applicant_id = e.applicant_id
    left join public.internal_belehrung_current_cycles() cc
      on cc.applicant_id = e.applicant_id
    where p_view = 'exportiert'
       or (p_view = 'geschickt' and cc.status = 'invited')
       or (p_view = 'noch_offen' and cc.status = 'in_progress')
       or (p_view = 'abgegeben' and cc.status = 'submitted')
  ),
  paged as (
    select f.*
    from filtered f
    order by f.exported_at desc, f.applicant_id
    limit p_page_size
    offset v_offset
  )
  select
    coalesce(
      (select jsonb_agg(
        jsonb_build_object(
          'applicant_id', pg.applicant_id,
          'first_name', pg.first_name,
          'last_name', pg.last_name,
          'personalnummer', pg.personalnummer,
          'exported_at', pg.exported_at,
          'is_historical', public.internal_belehrung_is_historical(pg.exported_at),
          'cycle_status', pg.cycle_status,
          'invited_at', pg.invited_at,
          'folgebelehrung_completed_at', pg.folgebelehrung_completed_at,
          'sicherheitsbelehrung_completed_at', pg.sicherheitsbelehrung_completed_at,
          'submitted_at', pg.submitted_at,
          'next_renewal_due_on', pg.next_renewal_due_on
        )
        order by pg.exported_at desc, pg.applicant_id
      ) from paged pg),
      '[]'::jsonb
    ),
    (select count(*) from filtered);
end;
$$;

-- ---------------------------------------------------------------------
-- 8) Office exception list: new applicants the automatic first invitation cannot (or can no longer) handle, with
--    a closed reason code. Read-only; branch-scoped like every other Office function here.
-- ---------------------------------------------------------------------
create function public.office_list_belehrung_automatic_exceptions(
  p_office_user_id uuid,
  p_office_branch public.branch_enum
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if p_office_user_id is null or p_office_branch is null then
    raise exception 'office user and office branch are required' using errcode = 'P0004';
  end if;
  if not exists (
    select 1 from public.office_users u where u.id = p_office_user_id and u.branch = p_office_branch
  ) then
    raise exception 'belehrung employee not found' using errcode = 'P0002';
  end if;

  return coalesce((
    select jsonb_agg(x.item order by x.first_export_at, x.applicant_id)
    from (
      select c.applicant_id, c.first_export_at,
             jsonb_build_object(
               'applicant_id', c.applicant_id,
               'first_name', p.first_name,
               'last_name', p.last_name,
               'reason', c.reason,
               'failed_attempts', c.failed_attempts,
               'first_export_at', c.first_export_at
             ) as item
      from public.internal_belehrung_auto_initial_candidates() c
      join public.applicant_profiles p on p.applicant_id = c.applicant_id
      where c.branch = p_office_branch
        and c.reason in ('no_verified_link', 'partial_export_only', 'missing_email', 'invalid_email', 'send_failed_exhausted')
      order by c.first_export_at, c.applicant_id
      limit 200
    ) x
  ), '[]'::jsonb);
end;
$$;

revoke all on function public.office_list_belehrung_automatic_exceptions(uuid, public.branch_enum) from public, anon, authenticated;
grant execute on function public.office_list_belehrung_automatic_exceptions(uuid, public.branch_enum) to service_role;
