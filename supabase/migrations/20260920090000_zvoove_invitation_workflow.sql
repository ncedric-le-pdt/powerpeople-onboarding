-- Zvoove integration — automatic onboarding invitation (Ticket T6).
--
-- Extends a successful T5 import (zvoove_inbound_candidates.status =
-- 'imported', applicant_id set) through to the first genuinely usable
-- invitation email, closing the gap the T5 placeholder resume token
-- deliberately left open (see resume-token-placeholder.ts's own header
-- comment, which already named this exact mechanism as T6's job).
--
-- T5 is completely untouched by this migration — no column, RPC, or
-- grant on zvoove_inbound_candidates or zvoove_inbound_import_candidate
-- changes. Eligibility is derived exclusively from T5's own explicit,
-- atomically-written workflow state (status='imported' and
-- applicant_id is not null are set together, in the same UPDATE, inside
-- the same transaction that creates the applicant — see
-- zvoove_inbound_import_candidate's step E) — never from inferring
-- anything about applicants.resume_token_id/resume_token_hash.
--
-- Two correctness properties drove the table/RPC shape below, both
-- resolved during architecture review before this migration was
-- written:
--
--   1. Reconciliation (section 1) must be safe to run any number of
--      times, from any process, with no transactional coupling to T5's
--      already-shipped import transaction. A single idempotent
--      INSERT ... ON CONFLICT DO NOTHING achieves this: eligibility is
--      recomputed fresh from two already-durable tables every time, so
--      a crash before/during/after this statement can never lose an
--      applicant's eligibility for invitation — the next run simply
--      finds it again.
--
--   2. The Resend idempotency key used for the eventual email send must
--      never be reused across two attempts whose payload (the emailed
--      recovery URL) differs — reusing a stable, applicant-scoped key
--      across attempts that mint different tokens is exactly the latent
--      bug found (but explicitly NOT fixed, per this ticket's scope) in
--      the existing document-reminder workflow. This is why invitation
--      lifecycle (one row per imported candidate) and invitation
--      attempts (one permanent row per actual send attempt) are two
--      separate tables, not one: the attempt's own id is both a
--      permanent, pre-network-call identity to use as the idempotency
--      key, and the anchor for that attempt's own dedicated recovery
--      token. create_zvoove_invitation_attempt below deliberately does
--      NOT invalidate a prior unconsumed invitation token when minting a
--      new one (unlike create_applicant_recovery_token and
--      create_applicant_reminder_recovery_token, both intentionally
--      unchanged by this migration) — an earlier attempt's email may
--      already have been delivered before a crash prevented this
--      process from recording that outcome, and a later retry must
--      never invalidate a link the applicant may already have received
--      and could still use. The accepted residual: in that narrow crash
--      window, the applicant may rarely receive an extra, independently
--      valid invitation email — never an invalid/broken one.
--
-- Revision (pre-commit review correction, before this migration was
-- ever pushed — edited in place rather than appended as a second
-- migration, since nothing here has shipped yet, same convention
-- 20260826090000_document_reminder_workflow.sql already established for
-- its own pre-push corrections): three corrections —
--   (a) the stale-attempt reap in create_zvoove_invitation_attempt
--       (section 7) now sets 'abandoned', not 'failed' — 'failed' means
--       a confirmed negative outcome (a real provider/send error via
--       finalize_zvoove_invitation_attempt); a reap fires on elapsed
--       time alone, with zero information about whether the email was
--       actually delivered, so labeling it 'failed' overstated
--       certainty in exactly the wrong direction. 'abandoned' means
--       "ownership was lost before any outcome was confirmed" — the
--       attempt is no longer active (freeing the partial unique index
--       below, identically to 'failed'), but nothing about its own
--       recovery token is implied to be invalid.
--   (b) requeue_blocked_zvoove_invitations() (bulk, every blocked_data
--       row) is replaced by requeue_blocked_zvoove_invitation(p_invitation_id)
--       (section 11) — blocked_data is a per-applicant data problem
--       (unlike T4's office_unmapped/personalnummer_unresolved, which
--       are genuinely systemic and where T4's own bulk-by-status
--       zvoove_inbound_requeue_blocked precedent is correct), so fixing
--       one applicant's email must never also requeue every other
--       still-genuinely-broken blocked applicant.
--   (c) zvoove_invitation_recipient (section 6) no longer accepts a
--       free-standing p_applicant_id — that let any caller resolve any
--       applicant's email/first name by id, proving nothing about an
--       actual claimed invitation. It now takes
--       (p_invitation_id, p_claim_token) and derives applicant_id
--       itself only after verifying the invitation is currently
--       claimed with that exact token — the same fencing check every
--       other mutation in this file already requires.
--
-- Sections:
--   1) applicant_invitations (new table) — one lifecycle row per
--      imported inbound candidate. pending -> claimed -> sent
--      (terminal), or claimed -> failed (retryable), or claimed ->
--      blocked_data (explicit-requeue-only, a data problem, never
--      auto-retried).
--   2) applicant_invitation_attempts (new table) — append-only-in-spirit
--      (each row is mutated at most once, by its own finalize/reap
--      call), one row per distinct send attempt. Its id is the Resend
--      idempotency identity for that one attempt only, never reused.
--      Four statuses: pending (in flight), sent/failed (a confirmed
--      provider outcome was recorded), abandoned (ownership was lost
--      before any outcome was confirmed — see revision (a) above).
--   3) zvoove_invitation_claim_staleness_threshold — 10 minutes, the
--      same value T4 already uses for its own single-step candidate
--      claim (zvoove_inbound_candidate_claim_staleness_threshold) — a
--      claim/mint-token/create-attempt/send/finalize cycle is a
--      comparably short unit of work.
--   4) zvoove_invitation_reconcile — the idempotent handoff from T5.
--   5) claim_zvoove_invitation — CAS-fenced claim, explicit status
--      transition (pending|failed|stale-claimed -> claimed), mirroring
--      T4/T5's own fencing-token model.
--   6) zvoove_invitation_recipient — read-only; the applicant's email
--      and first name only, needed to validate deliverability and build
--      the email. Takes (p_invitation_id, p_claim_token) — never a bare
--      applicant_id (see revision (c) above) — and only resolves
--      applicant_id itself after confirming that exact invitation is
--      currently claimed with that exact token. A dedicated narrow RPC
--      (mirrors internal_list_automatic_reminder_candidates' own
--      reasoning) rather than a direct SELECT grant on
--      applicants.email, which stays ungranted to service_role exactly
--      as before this ticket.
--   7) create_zvoove_invitation_attempt — atomic, fenced: creates one
--      attempt row and one recovery-token row together, without
--      invalidating any prior unconsumed token (see point 2 above).
--      redirect_target = null: an invitation, unlike a reminder, must
--      send a first-time applicant through the normal onboarding flow
--      (current_step + 1 on consumption), never straight to Documents.
--   8) verify_zvoove_invitation_attempt_ownership — the pre-send
--      ownership check the approved architecture requires: a read-only,
--      PII-free boolean, called immediately before the external Resend
--      call, so a worker that stalled long enough for another worker to
--      reclaim the invitation discovers this and never sends. This does
--      not (and cannot) close the microscopic race between this check
--      and the network call actually leaving the process — only the
--      much larger stale-worker-wakes-up-much-later scenario, which is
--      the one this addition was approved to close.
--   9) finalize_zvoove_invitation_attempt — fenced via the invitation's
--      live claim_token; transitions attempt pending->sent|failed and
--      invitation claimed->sent|failed together, releasing the claim.
--  10) finalize_zvoove_invitation_blocked — fenced; claimed->blocked_data
--      for a data problem (invalid/missing applicant email), no attempt
--      ever created.
--  11) requeue_blocked_zvoove_invitation — explicit, single-invitation
--      requeue only (see revision (b) above) — never bulk.

-- ---------------------------------------------------------------------
-- 1) applicant_invitations
-- ---------------------------------------------------------------------
create table public.applicant_invitations (
  id uuid primary key default gen_random_uuid(),
  -- on delete cascade: zvoove_inbound_candidates.applicant_id (T5) is a
  -- plain FK with NO ACTION, so existing synthetic-test cleanup deletes
  -- candidate rows before applicant rows (see
  -- zvoove-inbound.test.ts's own established ordering) — this lifecycle
  -- row must therefore already be gone by the time its candidate row is
  -- deleted, not the other way around.
  zvoove_inbound_candidate_id uuid not null
    references public.zvoove_inbound_candidates (id) on delete cascade,
  -- on delete cascade: deleting an applicant (the existing synthetic
  -- test-cleanup path) removes this lifecycle row and, via its own FK,
  -- every attempt row too — no separate cleanup path is needed for
  -- either new table.
  applicant_id uuid not null
    references public.applicants (id) on delete cascade,
  status text not null default 'pending'
    check (status in ('pending', 'claimed', 'failed', 'blocked_data', 'sent')),
  claim_token uuid,
  claimed_at timestamptz,
  attempt_count integer not null default 0,
  last_attempted_at timestamptz,
  last_error_code text,
  sent_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint applicant_invitations_inbound_candidate_id_key unique (zvoove_inbound_candidate_id)
);

create index idx_applicant_invitations_status on public.applicant_invitations (status);

create trigger set_applicant_invitations_updated_at
  before update on public.applicant_invitations
  for each row
  execute function set_updated_at();

alter table public.applicant_invitations enable row level security;

-- No anon/authenticated policies — same posture as every other
-- Zvoove-workflow table. Nothing here is PII beyond a bare applicant_id
-- reference; email/name are never stored on this table (see section 6's
-- own header comment for why they're read through a dedicated RPC
-- instead).
grant select (
  id, zvoove_inbound_candidate_id, applicant_id, status, claim_token, claimed_at,
  attempt_count, last_attempted_at, last_error_code, sent_at, created_at, updated_at
)
on public.applicant_invitations
to service_role;

-- ---------------------------------------------------------------------
-- 2) applicant_invitation_attempts
-- ---------------------------------------------------------------------
create table public.applicant_invitation_attempts (
  id uuid primary key default gen_random_uuid(),
  invitation_id uuid not null
    references public.applicant_invitations (id) on delete cascade,
  recovery_token_id uuid
    references public.applicant_recovery_tokens (id) on delete set null,
  -- pending: in flight. sent/failed: a confirmed provider outcome was
  -- recorded via finalize_zvoove_invitation_attempt. abandoned:
  -- ownership was lost (a stale claim was reclaimed) before this
  -- attempt's outcome was ever confirmed — set only by
  -- create_zvoove_invitation_attempt's own reap step, never by
  -- finalize. An abandoned attempt's recovery_token_id is left
  -- completely untouched; that token remains independently valid and
  -- consumable until its own normal expiry/consumption regardless of
  -- this attempt's status.
  status text not null default 'pending'
    check (status in ('pending', 'sent', 'failed', 'abandoned')),
  error_code text,
  created_at timestamptz not null default now(),
  resolved_at timestamptz
);

create index idx_applicant_invitation_attempts_invitation_id
  on public.applicant_invitation_attempts (invitation_id);

-- Defense-in-depth alongside claim fencing: at most one attempt may ever
-- be 'pending' (in flight) for a given invitation at a time. Fencing
-- already prevents two different claim_token holders from both calling
-- create_zvoove_invitation_attempt successfully, but this index makes
-- the invariant a hard database guarantee regardless.
create unique index applicant_invitation_attempts_one_pending
  on public.applicant_invitation_attempts (invitation_id)
  where status = 'pending';

alter table public.applicant_invitation_attempts enable row level security;

-- recovery_token_id is a bare reference id, never the token's hash
-- (applicant_recovery_tokens.token_hash stays ungranted to service_role,
-- exactly as before this ticket) — safe to expose here.
grant select (
  id, invitation_id, recovery_token_id, status, error_code, created_at, resolved_at
)
on public.applicant_invitation_attempts
to service_role;

-- ---------------------------------------------------------------------
-- 3) zvoove_invitation_claim_staleness_threshold
-- ---------------------------------------------------------------------
create function public.zvoove_invitation_claim_staleness_threshold()
returns interval
language sql
immutable
as $$
  select interval '10 minutes';
$$;

revoke all on function public.zvoove_invitation_claim_staleness_threshold() from public;
revoke all on function public.zvoove_invitation_claim_staleness_threshold() from anon;
revoke all on function public.zvoove_invitation_claim_staleness_threshold() from authenticated;
grant execute on function public.zvoove_invitation_claim_staleness_threshold() to service_role;

-- ---------------------------------------------------------------------
-- 4) zvoove_invitation_reconcile
-- ---------------------------------------------------------------------
-- Idempotent by construction: eligibility (status='imported', applicant_id
-- not null) is recomputed fresh from zvoove_inbound_candidates on every
-- call, and ON CONFLICT DO NOTHING means a row that already has a
-- lifecycle row is silently skipped. Safe to call from any process, on
-- any schedule, any number of times, including concurrently with itself
-- — there is no window in which a crash mid-call can permanently lose an
-- applicant's eligibility, since the next call simply finds it again.
create function public.zvoove_invitation_reconcile()
returns table (id uuid)
language plpgsql
security definer
set search_path = ''
as $$
begin
  return query
  insert into public.applicant_invitations (zvoove_inbound_candidate_id, applicant_id, status)
  select zic.id, zic.applicant_id, 'pending'
  from public.zvoove_inbound_candidates zic
  where zic.status = 'imported'
    and zic.applicant_id is not null
  on conflict (zvoove_inbound_candidate_id) do nothing
  returning applicant_invitations.id;
end;
$$;

revoke all on function public.zvoove_invitation_reconcile() from public;
revoke all on function public.zvoove_invitation_reconcile() from anon;
revoke all on function public.zvoove_invitation_reconcile() from authenticated;
grant execute on function public.zvoove_invitation_reconcile() to service_role;

-- ---------------------------------------------------------------------
-- 5) claim_zvoove_invitation
-- ---------------------------------------------------------------------
-- Claimable from 'pending', 'failed', or a 'claimed' row whose claim has
-- gone stale (claimed_at older than the threshold above) — the last
-- case is what lets a genuinely stuck/crashed worker's claim be
-- reclaimed. Explicitly moves status to 'claimed' (unlike T4's
-- claim_token-only model) per this ticket's approved status vocabulary,
-- so every subsequent RPC can check status='claimed' directly rather
-- than inferring in-flight-ness from claim_token alone.
create function public.claim_zvoove_invitation(p_id uuid)
returns table (
  id uuid,
  zvoove_inbound_candidate_id uuid,
  applicant_id uuid,
  status text,
  claim_token uuid,
  claimed_at timestamptz,
  attempt_count integer,
  last_attempted_at timestamptz,
  last_error_code text,
  sent_at timestamptz,
  created_at timestamptz,
  updated_at timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
begin
  return query
  update public.applicant_invitations ai
  set status = 'claimed', claim_token = gen_random_uuid(), claimed_at = now()
  where ai.id = p_id
    and (
      ai.status in ('pending', 'failed')
      or (ai.status = 'claimed' and ai.claimed_at < now() - public.zvoove_invitation_claim_staleness_threshold())
    )
  returning ai.id, ai.zvoove_inbound_candidate_id, ai.applicant_id, ai.status, ai.claim_token, ai.claimed_at,
    ai.attempt_count, ai.last_attempted_at, ai.last_error_code, ai.sent_at, ai.created_at, ai.updated_at;
end;
$$;

revoke all on function public.claim_zvoove_invitation(uuid) from public;
revoke all on function public.claim_zvoove_invitation(uuid) from anon;
revoke all on function public.claim_zvoove_invitation(uuid) from authenticated;
grant execute on function public.claim_zvoove_invitation(uuid) to service_role;

-- ---------------------------------------------------------------------
-- 6) zvoove_invitation_recipient
-- ---------------------------------------------------------------------
-- Read-only, narrowly scoped to exactly the two fields the invitation
-- worker needs (email to validate/send to, first name for the
-- template's optional greeting) — mirrors
-- internal_list_automatic_reminder_candidates' own reasoning for
-- reading through a dedicated RPC rather than a direct column grant.
-- applicants.email/applicant_profiles.first_name remain ungranted to
-- service_role via direct SELECT, exactly as before this ticket.
--
-- Deliberately takes (p_invitation_id, p_claim_token) — never a bare
-- applicant_id. A free-standing applicant_id parameter would let any
-- service_role caller resolve any applicant's email/first name by id,
-- including an applicant with no Zvoove invitation at all, proving
-- nothing about a genuinely claimed invitation; this signature instead
-- derives applicant_id itself, and only after the same fencing check
-- every mutating RPC in this file already requires (live 'claimed' row,
-- exact claim_token match) — read access is scoped to precisely the one
-- invitation the caller currently, provably owns.
create function public.zvoove_invitation_recipient(
  p_invitation_id uuid,
  p_claim_token uuid
)
returns table (
  email text,
  first_name text
)
language plpgsql
security definer
set search_path = ''
stable
as $$
declare
  v_applicant_id uuid;
begin
  select ai.applicant_id into v_applicant_id
  from public.applicant_invitations ai
  where ai.id = p_invitation_id
    and ai.claim_token = p_claim_token
    and ai.status = 'claimed';

  if not found then
    raise exception 'claim not found or already finalized'
      using errcode = 'P0002';
  end if;

  return query
  select a.email, p.first_name
  from public.applicants a
  join public.applicant_profiles p on p.applicant_id = a.id
  where a.id = v_applicant_id;
end;
$$;

revoke all on function public.zvoove_invitation_recipient(uuid, uuid) from public;
revoke all on function public.zvoove_invitation_recipient(uuid, uuid) from anon;
revoke all on function public.zvoove_invitation_recipient(uuid, uuid) from authenticated;
grant execute on function public.zvoove_invitation_recipient(uuid, uuid) to service_role;

-- ---------------------------------------------------------------------
-- 7) create_zvoove_invitation_attempt
-- ---------------------------------------------------------------------
create function public.create_zvoove_invitation_attempt(
  p_invitation_id uuid,
  p_claim_token uuid,
  p_token_hash text,
  p_expires_at timestamptz
)
returns table (
  attempt_id uuid,
  recovery_token_id uuid
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_applicant_id uuid;
  v_attempt_id uuid;
  v_token_id uuid;
begin
  if p_token_hash is null or btrim(p_token_hash) = '' then
    raise exception 'invalid token hash'
      using errcode = 'P0004';
  end if;

  if p_expires_at <= now() then
    raise exception 'invalid expiry'
      using errcode = 'P0004';
  end if;

  -- Authoritative fencing CAS (mirrors zvoove_inbound_import_candidate's
  -- own step E): only a live 'claimed' row with this exact claim_token
  -- is touched. The written column (last_attempted_at) is otherwise
  -- harmless/informational — this UPDATE's real purpose is the row lock
  -- and WHERE match that authoritatively proves the caller still owns
  -- this invitation before anything durable is created below. If Worker
  -- B has already reclaimed (new claim_token, or status no longer
  -- 'claimed'), this matches zero rows and the whole call is rejected —
  -- nothing is created.
  update public.applicant_invitations
  set last_attempted_at = now()
  where id = p_invitation_id
    and claim_token = p_claim_token
    and status = 'claimed'
  returning applicant_id into v_applicant_id;

  if not found then
    raise exception 'claim not found or already finalized'
      using errcode = 'P0002';
  end if;

  -- Reap: a 'pending' attempt row older than the same staleness
  -- threshold used for invitation-claim reclaim is moved to 'abandoned'
  -- (the worker that created it stalled or crashed before ever calling
  -- verify_zvoove_invitation_attempt_ownership or finalizing — its
  -- outcome, including whether Resend actually delivered it, was never
  -- confirmed one way or the other). Deliberately NOT 'failed': that
  -- status is reserved for a confirmed negative outcome recorded by
  -- finalize_zvoove_invitation_attempt, and this reap has no such
  -- confirmation — only elapsed time. Without this reap, such a zombie
  -- row would permanently block every future call here via
  -- applicant_invitation_attempts_one_pending's partial unique index,
  -- once a new worker legitimately reclaims this same invitation
  -- (claim_zvoove_invitation reclaims stale invitations independently of
  -- whether their last attempt row was ever resolved). This mirrors
  -- claim_automatic_document_reminder's own reap-then-insert pattern.
  -- Never touches recovery_token_id, and never touches
  -- applicant_recovery_tokens at all — the reaped attempt's own token
  -- stays exactly as valid/consumable as it already was; only this
  -- attempt row's own bookkeeping changes.
  update public.applicant_invitation_attempts
  set status = 'abandoned', error_code = 'stale_attempt_abandoned', resolved_at = now()
  where invitation_id = p_invitation_id
    and status = 'pending'
    and created_at < now() - public.zvoove_invitation_claim_staleness_threshold();

  -- Deliberately does NOT consume/invalidate any prior unconsumed token
  -- for this applicant, unlike create_applicant_recovery_token and
  -- create_applicant_reminder_recovery_token (both untouched by this
  -- migration) — see this file's own header comment, point 2, for why.
  -- redirect_target = null: consuming an invitation token must send a
  -- first-time applicant through the normal onboarding flow
  -- (current_step + 1), never straight to Documents.
  insert into public.applicant_recovery_tokens (applicant_id, token_hash, expires_at, redirect_target)
  values (v_applicant_id, p_token_hash, p_expires_at, null)
  returning id into v_token_id;

  insert into public.applicant_invitation_attempts (invitation_id, recovery_token_id, status)
  values (p_invitation_id, v_token_id, 'pending')
  returning id into v_attempt_id;

  attempt_id := v_attempt_id;
  recovery_token_id := v_token_id;
  return next;
end;
$$;

revoke all on function public.create_zvoove_invitation_attempt(uuid, uuid, text, timestamptz) from public;
revoke all on function public.create_zvoove_invitation_attempt(uuid, uuid, text, timestamptz) from anon;
revoke all on function public.create_zvoove_invitation_attempt(uuid, uuid, text, timestamptz) from authenticated;
grant execute on function public.create_zvoove_invitation_attempt(uuid, uuid, text, timestamptz) to service_role;

-- ---------------------------------------------------------------------
-- 8) verify_zvoove_invitation_attempt_ownership
-- ---------------------------------------------------------------------
-- The required pre-send ownership check (approved during architecture
-- review), called immediately before the external Resend call — as
-- late as possible, to narrow (never fully close — see this migration's
-- own header comment) the window between this check and the network
-- request actually leaving the process. Returns a single boolean, never
-- the invitation/applicant/attempt rows themselves — nothing here can
-- leak a token, an email, or any other PII regardless of how the
-- caller uses the result.
create function public.verify_zvoove_invitation_attempt_ownership(
  p_invitation_id uuid,
  p_claim_token uuid,
  p_attempt_id uuid
)
returns table (owned boolean)
language sql
security definer
set search_path = ''
stable
as $$
  select exists (
    select 1
    from public.applicant_invitations ai
    join public.applicant_invitation_attempts att
      on att.invitation_id = ai.id
    where ai.id = p_invitation_id
      and ai.claim_token = p_claim_token
      and ai.status = 'claimed'
      and att.id = p_attempt_id
      and att.status = 'pending'
  ) as owned;
$$;

revoke all on function public.verify_zvoove_invitation_attempt_ownership(uuid, uuid, uuid) from public;
revoke all on function public.verify_zvoove_invitation_attempt_ownership(uuid, uuid, uuid) from anon;
revoke all on function public.verify_zvoove_invitation_attempt_ownership(uuid, uuid, uuid) from authenticated;
grant execute on function public.verify_zvoove_invitation_attempt_ownership(uuid, uuid, uuid) to service_role;

-- ---------------------------------------------------------------------
-- 9) finalize_zvoove_invitation_attempt
-- ---------------------------------------------------------------------
-- Fenced by the invitation's live claim_token, not merely by the
-- attempt id — a stale Worker A holding an old claim_token can never
-- finalize an attempt (its own or otherwise) once Worker B has
-- reclaimed the invitation, because the invitation UPDATE below matches
-- zero rows once claim_token no longer matches. sent is terminal: once
-- an invitation reaches 'sent', claim_zvoove_invitation's own status
-- filter (pending|failed|stale-claimed) never selects it again.
create function public.finalize_zvoove_invitation_attempt(
  p_attempt_id uuid,
  p_claim_token uuid,
  p_status text,
  p_error_code text
)
returns table (
  attempt_id uuid,
  invitation_id uuid,
  status text
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_invitation_id uuid;
begin
  if p_status not in ('sent', 'failed') then
    raise exception 'invalid finalize status: %', p_status
      using errcode = 'P0004';
  end if;

  select att.invitation_id into v_invitation_id
  from public.applicant_invitation_attempts att
  where att.id = p_attempt_id and att.status = 'pending';

  if not found then
    raise exception 'attempt not found or already finalized'
      using errcode = 'P0002';
  end if;

  -- The authoritative fencing gate: only proceeds if this exact
  -- claim_token still owns the invitation right now. Table-aliased
  -- (ai) and every WHERE/expression reference schema-qualified through
  -- it — this function's own OUT parameter is also named `status`,
  -- and an unqualified `status` in the WHERE clause is genuinely
  -- ambiguous to PL/pgSQL between that OUT parameter and the column
  -- (SQLSTATE 42702), even though the bare SET target above is not.
  update public.applicant_invitations ai
  set
    status = p_status,
    attempt_count = ai.attempt_count + 1,
    last_attempted_at = now(),
    last_error_code = p_error_code,
    sent_at = case when p_status = 'sent' then now() else ai.sent_at end,
    claim_token = null,
    claimed_at = null
  where ai.id = v_invitation_id
    and ai.claim_token = p_claim_token
    and ai.status = 'claimed';

  if not found then
    raise exception 'claim not found or already finalized'
      using errcode = 'P0002';
  end if;

  update public.applicant_invitation_attempts
  set status = p_status, error_code = p_error_code, resolved_at = now()
  where id = p_attempt_id;

  attempt_id := p_attempt_id;
  invitation_id := v_invitation_id;
  status := p_status;
  return next;
end;
$$;

revoke all on function public.finalize_zvoove_invitation_attempt(uuid, uuid, text, text) from public;
revoke all on function public.finalize_zvoove_invitation_attempt(uuid, uuid, text, text) from anon;
revoke all on function public.finalize_zvoove_invitation_attempt(uuid, uuid, text, text) from authenticated;
grant execute on function public.finalize_zvoove_invitation_attempt(uuid, uuid, text, text) to service_role;

-- ---------------------------------------------------------------------
-- 10) finalize_zvoove_invitation_blocked
-- ---------------------------------------------------------------------
-- A data problem (invalid/missing applicant email), detected after
-- claiming but before any attempt/token is ever created. Fenced exactly
-- like finalize_zvoove_invitation_attempt. blocked_data is deliberately
-- excluded from claim_zvoove_invitation's claimable statuses — it is
-- never auto-retried; only requeue_blocked_zvoove_invitation (below)
-- moves it back to 'pending'.
create function public.finalize_zvoove_invitation_blocked(
  p_invitation_id uuid,
  p_claim_token uuid,
  p_error_code text
)
returns table (id uuid)
language plpgsql
security definer
set search_path = ''
as $$
begin
  -- Table-aliased and WHERE-qualified for the same reason as
  -- finalize_zvoove_invitation_attempt above: this function's OUT
  -- parameter is named `id`, and a bare `id` in the WHERE clause is
  -- genuinely ambiguous to PL/pgSQL against the column (SQLSTATE 42702).
  update public.applicant_invitations ai
  set
    status = 'blocked_data',
    attempt_count = ai.attempt_count + 1,
    last_attempted_at = now(),
    last_error_code = p_error_code,
    claim_token = null,
    claimed_at = null
  where ai.id = p_invitation_id
    and ai.claim_token = p_claim_token
    and ai.status = 'claimed';

  if not found then
    raise exception 'claim not found or already finalized'
      using errcode = 'P0002';
  end if;

  id := p_invitation_id;
  return next;
end;
$$;

revoke all on function public.finalize_zvoove_invitation_blocked(uuid, uuid, text) from public;
revoke all on function public.finalize_zvoove_invitation_blocked(uuid, uuid, text) from anon;
revoke all on function public.finalize_zvoove_invitation_blocked(uuid, uuid, text) from authenticated;
grant execute on function public.finalize_zvoove_invitation_blocked(uuid, uuid, text) to service_role;

-- ---------------------------------------------------------------------
-- 11) requeue_blocked_zvoove_invitation
-- ---------------------------------------------------------------------
-- Targets exactly one invitation — deliberately NOT a bulk-by-status
-- requeue (unlike T4's zvoove_inbound_requeue_blocked, which is
-- correctly bulk for office_unmapped/personalnummer_unresolved because
-- those are genuinely systemic: one branch-mapping fix resolves every
-- row in that state at once). blocked_data here means one applicant's
-- own email is missing/invalid — a per-applicant data problem with no
-- bearing on any other blocked applicant. A bulk requeue would also
-- re-claim every other still-genuinely-broken blocked_data row,
-- burning a claim/attempt cycle that simply fails again for no reason.
-- Fails closed (P0002) if the target does not exist or is not currently
-- blocked_data — the same not-found/already-resolved convention every
-- other RPC in this file uses, never a silent no-op.
create function public.requeue_blocked_zvoove_invitation(
  p_invitation_id uuid
)
returns table (id uuid)
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.applicant_invitations
  set status = 'pending', claim_token = null, claimed_at = null
  where applicant_invitations.id = p_invitation_id
    and status = 'blocked_data';

  if not found then
    raise exception 'invitation not found or not blocked_data'
      using errcode = 'P0002';
  end if;

  id := p_invitation_id;
  return next;
end;
$$;

revoke all on function public.requeue_blocked_zvoove_invitation(uuid) from public;
revoke all on function public.requeue_blocked_zvoove_invitation(uuid) from anon;
revoke all on function public.requeue_blocked_zvoove_invitation(uuid) from authenticated;
grant execute on function public.requeue_blocked_zvoove_invitation(uuid) to service_role;
