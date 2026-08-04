-- Applicant recovery-token database foundation (Ticket 5.10.1).
--
-- Lets an applicant who lost their resume link re-establish the normal
-- HttpOnly onboarding session via a short-lived, single-use, emailed
-- magic link. This migration only adds the storage + two RPCs; email
-- sending, the Server Action layer, and UI are explicitly out of scope
-- (see Ticket 5.10 preparation report).
--
-- Design decisions carried over from that report:
--   - the raw token is never stored — only its SHA-256 hash, generated
--     application-side with the same primitives already used for the
--     primary resume token (lib/applicants/tokens.ts);
--   - tokens expire 30 minutes after creation and are single-use;
--   - only one unconsumed token may exist per applicant at a time —
--     requesting a new one immediately consumes any prior unconsumed
--     token for that applicant;
--   - eligibility covers all four applicant_status_enum values
--     (in_progress, submitted, completed, archived) — recovery never
--     changes status or current_step, so granting a submitted applicant
--     a fresh session does not reopen editing (the existing
--     assert_applicant_in_progress lock and Review/Documents read-only
--     rendering are both independent of how the session was
--     established);
--   - consumption rotates the applicant's normal resume_token_id/
--     resume_token_hash, exactly mirroring what create_applicant_session
--     already establishes at /start — no new session concept, no
--     changes to session-verification.ts's query shape.

create table public.applicant_recovery_tokens (
  id uuid primary key default gen_random_uuid(),
  applicant_id uuid not null
    references public.applicants (id) on delete cascade,
  token_hash text not null unique,
  expires_at timestamptz not null,
  consumed_at timestamptz,
  created_at timestamptz not null default now(),
  constraint applicant_recovery_tokens_expires_after_created
    check (expires_at > created_at)
);

create index idx_applicant_recovery_tokens_applicant_id
  on public.applicant_recovery_tokens (applicant_id);

create index idx_applicant_recovery_tokens_expires_at
  on public.applicant_recovery_tokens (expires_at);

-- Supports both the "invalidate this applicant's prior unconsumed
-- token" step in create_applicant_recovery_token and any future
-- "does an active token already exist" cooldown check, without
-- scanning already-consumed history.
create index idx_applicant_recovery_tokens_active
  on public.applicant_recovery_tokens (applicant_id)
  where consumed_at is null;

alter table public.applicant_recovery_tokens enable row level security;

-- No anon/authenticated policies — this table is never queried directly
-- by a client role. token_hash is deliberately excluded from every
-- grant below: nothing outside the two SECURITY DEFINER RPCs (which run
-- with the function owner's privileges regardless of caller grants)
-- ever needs to read a stored hash directly. Only the non-sensitive
-- lifecycle metadata a future server-side service might reasonably read
-- directly (e.g. "does an active token already exist") is granted.
grant select (
  id,
  applicant_id,
  expires_at,
  consumed_at,
  created_at
)
on public.applicant_recovery_tokens
to service_role;

-- ---------------------------------------------------------------------
-- create_applicant_recovery_token
-- ---------------------------------------------------------------------
-- Called only after the server has already generated the raw token and
-- hashed it — this function never sees or produces a raw token. Resolves
-- the applicant by normalized email but never returns email, phone, or
-- any resume-token data; the caller must remain able to show the exact
-- same neutral response regardless of whether the email matched an
-- applicant, so both "no such email" and "found but somehow ineligible"
-- return the identical one-row shape (eligible = false, both ids null)
-- rather than a raised error or a variable row count that would let a
-- careless caller branch differently.
create function public.create_applicant_recovery_token(
  p_normalized_email text,
  p_token_hash text,
  p_expires_at timestamptz
)
returns table (
  recovery_token_id uuid,
  applicant_id uuid,
  eligible boolean
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_applicant_id uuid;
  v_status public.applicant_status_enum;
  v_new_token_id uuid;
begin
  if p_token_hash is null or btrim(p_token_hash) = '' then
    raise exception 'invalid token hash'
      using errcode = 'P0004';
  end if;

  if p_expires_at <= now() then
    raise exception 'invalid expiry'
      using errcode = 'P0004';
  end if;

  -- 30-minute confirmed lifetime, plus a small clock-tolerance margin
  -- for the gap between the application computing p_expires_at and this
  -- statement's now() — never a business-logic knob, purely defensive.
  if p_expires_at > now() + interval '31 minutes' then
    raise exception 'invalid expiry'
      using errcode = 'P0004';
  end if;

  select a.id, a.status into v_applicant_id, v_status
  from public.applicants a
  where lower(btrim(a.email)) = lower(btrim(p_normalized_email));

  -- Every current applicant_status_enum value is eligible today; this
  -- stays an explicit allowlist (not simply "found") so a future status
  -- value is never silently eligible without a deliberate code change.
  if not found or v_status not in ('in_progress', 'submitted', 'completed', 'archived') then
    recovery_token_id := null;
    applicant_id := null;
    eligible := false;
    return next;
    return;
  end if;

  update public.applicant_recovery_tokens
  set consumed_at = now()
  where applicant_recovery_tokens.applicant_id = v_applicant_id
    and applicant_recovery_tokens.consumed_at is null;

  insert into public.applicant_recovery_tokens (
    applicant_id, token_hash, expires_at
  )
  values (
    v_applicant_id, p_token_hash, p_expires_at
  )
  returning id into v_new_token_id;

  recovery_token_id := v_new_token_id;
  applicant_id := v_applicant_id;
  eligible := true;
  return next;
end;
$$;

revoke all on function public.create_applicant_recovery_token(text, text, timestamptz) from public;
revoke all on function public.create_applicant_recovery_token(text, text, timestamptz) from anon;
revoke all on function public.create_applicant_recovery_token(text, text, timestamptz) from authenticated;
grant execute on function public.create_applicant_recovery_token(text, text, timestamptz) to service_role;

-- ---------------------------------------------------------------------
-- consume_applicant_recovery_token
-- ---------------------------------------------------------------------
-- Atomically consumes a valid token and rotates the applicant's normal
-- resume session in the same call — the caller then sets the ordinary
-- pp_onboarding_v1 HttpOnly cookie exactly as /start already does, with
-- no new session concept. Never touches status, current_step,
-- submitted_at, completed_at, profile data, or document data — only
-- resume_token_id/resume_token_hash/last_activity_at, which is the same
-- set of columns create_applicant_session already writes.
create function public.consume_applicant_recovery_token(
  p_token_hash text,
  p_new_resume_token_id uuid,
  p_new_resume_token_hash text
)
returns table (
  resume_token_id uuid,
  status public.applicant_status_enum,
  current_step integer
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_applicant_id uuid;
begin
  if p_token_hash is null or btrim(p_token_hash) = '' then
    raise exception 'invalid token hash'
      using errcode = 'P0004';
  end if;

  if p_new_resume_token_id is null then
    raise exception 'invalid resume token id'
      using errcode = 'P0004';
  end if;

  if p_new_resume_token_hash is null or btrim(p_new_resume_token_hash) = '' then
    raise exception 'invalid resume token hash'
      using errcode = 'P0004';
  end if;

  -- Atomic, race-safe single use: consumed_at is null and expires_at >
  -- now() are checked and written by this one guarded UPDATE. Postgres
  -- takes the row lock for the duration of this statement, so a second
  -- concurrent call for the same token_hash either waits and then
  -- matches zero rows (the first call already set consumed_at), or
  -- matches zero rows immediately if it arrives after commit — there is
  -- no separate SELECT-then-UPDATE window for two calls to both observe
  -- "unconsumed" and both proceed.
  update public.applicant_recovery_tokens
  set consumed_at = now()
  where applicant_recovery_tokens.token_hash = p_token_hash
    and applicant_recovery_tokens.consumed_at is null
    and applicant_recovery_tokens.expires_at > now()
  returning applicant_recovery_tokens.applicant_id into v_applicant_id;

  if not found then
    raise exception 'recovery token not found or expired'
      using errcode = 'P0002';
  end if;

  update public.applicants
  set
    resume_token_id = p_new_resume_token_id,
    resume_token_hash = p_new_resume_token_hash,
    last_activity_at = now()
  where public.applicants.id = v_applicant_id
  returning
    public.applicants.resume_token_id,
    public.applicants.status,
    public.applicants.current_step
  into resume_token_id, status, current_step;

  if not found then
    raise exception 'applicant not found for %', v_applicant_id
      using errcode = 'P0002';
  end if;

  return next;
end;
$$;

revoke all on function public.consume_applicant_recovery_token(text, uuid, text) from public;
revoke all on function public.consume_applicant_recovery_token(text, uuid, text) from anon;
revoke all on function public.consume_applicant_recovery_token(text, uuid, text) from authenticated;
grant execute on function public.consume_applicant_recovery_token(text, uuid, text) to service_role;
