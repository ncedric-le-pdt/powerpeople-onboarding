-- Zvoove integration — inbound candidate import (Ticket T5).
--
-- Extends T4's durable work item from personalnummer_unresolved through
-- to a genuinely created PowerPeople applicant. Stays completely
-- agnostic about whether the Zvoove API resource id equals the
-- business Personalnummer: the resolved Personalnummer is supplied by
-- the caller (lib/zvoove/inbound/personalnummer-resolver.ts) and is
-- never derived here from zvoove_resource_id.
--
-- zvoove_inbound_candidates gains exactly one new column —
-- applicant_id — not personalnummer. The resolved Personalnummer is
-- persisted exactly once, at successful import, into
-- zvoove_links.personalnummer (T1), which remains the sole
-- authoritative durable identity boundary. An identity_conflict row
-- never stores the conflicting value — its closed last_error_code is
-- enough.
--
-- No zvoove_links.zvoove_resource_id uniqueness constraint is added.
-- T3 already established that a candidate→employee conversion is a
-- genuine POST /v3/employees create call producing a *different*
-- resource id for the same durable identity, and T1's own
-- zvoove_update_link_resource exists precisely to let one zvoove_links
-- row's zvoove_resource_id change over that identity's lifetime — a
-- uniqueness constraint there would eventually be simply wrong, not
-- just unnecessary. This is exactly why applicant_id earns its place
-- on the inbound table: it is a permanent, write-once snapshot of
-- "which applicant this specific import produced," immune to any
-- later resource-id churn on the zvoove_links side.

-- ---------------------------------------------------------------------
-- zvoove_inbound_candidates: schema extension
-- ---------------------------------------------------------------------
alter table public.zvoove_inbound_candidates
  add column applicant_id uuid references public.applicants (id);

alter table public.zvoove_inbound_candidates
  add constraint zvoove_inbound_candidates_applicant_id_key unique (applicant_id);

grant select (applicant_id) on public.zvoove_inbound_candidates to service_role;

-- Extend the status vocabulary. No 'imported' route exists through
-- zvoove_inbound_finalize_candidate below — 'imported' is set only by
-- zvoove_inbound_import_candidate, atomically alongside the actual
-- applicant/profile/link creation, never as a generic finalize target
-- that could be reached without anything having actually been created.
alter table public.zvoove_inbound_candidates
  drop constraint zvoove_inbound_candidates_status_check;

alter table public.zvoove_inbound_candidates
  add constraint zvoove_inbound_candidates_status_check
  check (status in (
    'discovered', 'processing_failed', 'office_unmapped', 'personalnummer_unresolved',
    'candidate_data_incomplete', 'identity_conflict', 'import_failed', 'imported'
  ));

-- ---------------------------------------------------------------------
-- zvoove_inbound_claim_candidate: import_failed becomes claimable
-- (retryable), exactly like processing_failed already is. Same
-- signature — create or replace, no drop needed.
-- ---------------------------------------------------------------------
create or replace function public.zvoove_inbound_claim_candidate(
  p_id uuid
)
returns table (
  id uuid,
  zvoove_resource_id text,
  zvoove_office_id integer,
  status text,
  claim_token uuid,
  claimed_at timestamptz,
  attempt_count integer,
  last_attempted_at timestamptz,
  last_error_code text,
  created_at timestamptz,
  updated_at timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
begin
  return query
  update public.zvoove_inbound_candidates c
  set claim_token = gen_random_uuid(), claimed_at = now()
  where c.id = p_id
    and c.status in ('discovered', 'processing_failed', 'import_failed')
    and (
      c.claim_token is null
      or c.claimed_at < now() - public.zvoove_inbound_candidate_claim_staleness_threshold()
    )
  returning c.id, c.zvoove_resource_id, c.zvoove_office_id, c.status, c.claim_token, c.claimed_at,
    c.attempt_count, c.last_attempted_at, c.last_error_code, c.created_at, c.updated_at;
end;
$$;

-- ---------------------------------------------------------------------
-- zvoove_inbound_finalize_candidate: three new blocked/retryable
-- targets accepted, in addition to the three T4 already allowed.
-- 'imported' is deliberately NOT in this list — see the header note.
-- ---------------------------------------------------------------------
create or replace function public.zvoove_inbound_finalize_candidate(
  p_id uuid,
  p_claim_token uuid,
  p_status text,
  p_zvoove_office_id integer,
  p_error_code text
)
returns table (
  id uuid,
  zvoove_resource_id text,
  zvoove_office_id integer,
  status text,
  claim_token uuid,
  claimed_at timestamptz,
  attempt_count integer,
  last_attempted_at timestamptz,
  last_error_code text,
  created_at timestamptz,
  updated_at timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_status not in (
    'processing_failed', 'office_unmapped', 'personalnummer_unresolved',
    'candidate_data_incomplete', 'identity_conflict', 'import_failed'
  ) then
    raise exception 'invalid finalize target status: %', p_status using errcode = 'P0004';
  end if;

  update public.zvoove_inbound_candidates c
  set
    status = p_status,
    zvoove_office_id = coalesce(p_zvoove_office_id, c.zvoove_office_id),
    last_error_code = p_error_code,
    attempt_count = c.attempt_count + 1,
    last_attempted_at = now(),
    claim_token = null,
    claimed_at = null
  where c.id = p_id and c.claim_token = p_claim_token;

  if not found then
    raise exception 'claim not found or already finalized' using errcode = 'P0002';
  end if;

  return query
  select c.id, c.zvoove_resource_id, c.zvoove_office_id, c.status, c.claim_token, c.claimed_at,
    c.attempt_count, c.last_attempted_at, c.last_error_code, c.created_at, c.updated_at
  from public.zvoove_inbound_candidates c
  where c.id = p_id;
end;
$$;

-- ---------------------------------------------------------------------
-- zvoove_inbound_requeue_blocked: two new blocked statuses become
-- requeue-eligible, in addition to the two T4 already allowed.
-- ---------------------------------------------------------------------
create or replace function public.zvoove_inbound_requeue_blocked(
  p_from_status text
)
returns table (
  id uuid
)
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_from_status not in (
    'office_unmapped', 'personalnummer_unresolved', 'candidate_data_incomplete', 'identity_conflict'
  ) then
    raise exception 'requeue is only allowed from a blocked status, got %', p_from_status
      using errcode = 'P0004';
  end if;

  return query
  update public.zvoove_inbound_candidates c
  set status = 'discovered', claim_token = null, claimed_at = null
  where c.status = p_from_status
  returning c.id;
end;
$$;

-- ---------------------------------------------------------------------
-- zvoove_inbound_import_candidate
--
-- Atomically creates the PowerPeople side of a resolved Zvoove
-- candidate — applicants + applicant_profiles + zvoove_links — and, in
-- the SAME transaction, finalizes the T4 work item to 'imported'. Every
-- failure path (validation, office unmapped, a recognized identity
-- collision, an unexpected constraint violation, or the claim having
-- been superseded) raises and rolls back the entire transaction,
-- including any inserts already made earlier in this same call — there
-- is no state where an applicant exists without its link, or where the
-- inbound row disagrees with what was actually created.
--
-- Fencing (steps B and E below) follows the exact model reasoned
-- through during T5's architecture review:
--   B: a plain, NON-LOCKING existence/ownership check — fast-fail for
--      an already-obviously-dead claim, saving the work in C/D. This
--      is explicitly NOT authoritative. Taking `for update` here would
--      hold a row lock across this entire function's execution
--      (including the multi-table insert work in D), which could block
--      a legitimate stale-lease reclaim by another worker for as long
--      as this transaction takes to finish (or hang, on a stalled
--      connection) — defeating the whole purpose of wall-clock
--      staleness-based reclaim. A plain read never blocks anyone.
--   E: the ONLY real gate — a single UPDATE whose own WHERE clause
--      re-validates claim_token against the live row, exactly matching
--      zvoove_inbound_finalize_candidate's already-proven pattern (no
--      additional status condition is needed there either: nothing
--      else can change a currently-claimed row's status while it is
--      claimed — claim_candidate never touches status, and
--      requeue_blocked only ever touches already-blocked rows, which a
--      claimed row structurally cannot be). If a stale Worker A reaches
--      E after Worker B has already reclaimed with a new token, E
--      matches zero rows, this function raises, and Postgres rolls
--      back every insert D already performed in this same transaction.
--
-- Personalnummer/resource-id agnosticism: p_personalnummer is used
-- only as the value written into zvoove_links.personalnummer. Nothing
-- in this function ever reads p_zvoove_resource_id and treats it as
-- the business identity.
-- ---------------------------------------------------------------------
create function public.zvoove_inbound_import_candidate(
  p_inbound_candidate_id uuid,
  p_claim_token uuid,
  p_personalnummer text,
  p_zvoove_resource_id text,
  p_zvoove_office_id integer,
  p_first_name text,
  p_last_name text,
  p_email text,
  p_phone text,
  p_resume_token_hash text
)
returns table (
  applicant_id uuid
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_branch public.branch_enum;
  v_applicant_id uuid;
  v_constraint_name text;
begin
  -- A. Validate arguments.
  if p_personalnummer is null or length(btrim(p_personalnummer)) = 0 then
    raise exception 'personalnummer must not be blank' using errcode = 'P0004';
  end if;
  if p_zvoove_resource_id is null or length(btrim(p_zvoove_resource_id)) = 0 then
    raise exception 'zvoove_resource_id must not be blank' using errcode = 'P0004';
  end if;
  if p_first_name is null or length(btrim(p_first_name)) = 0 then
    raise exception 'first name must not be blank' using errcode = 'P0004';
  end if;
  if p_last_name is null or length(btrim(p_last_name)) = 0 then
    raise exception 'last name must not be blank' using errcode = 'P0004';
  end if;
  if p_email is null or length(btrim(p_email)) = 0 then
    raise exception 'email must not be blank' using errcode = 'P0004';
  end if;
  if p_phone is null or length(btrim(p_phone)) = 0 then
    raise exception 'phone must not be blank' using errcode = 'P0004';
  end if;
  if p_resume_token_hash is null or length(btrim(p_resume_token_hash)) = 0 then
    raise exception 'resume_token_hash must not be blank' using errcode = 'P0004';
  end if;

  -- B. Fast, non-locking, non-authoritative early check (see header).
  if not exists (
    select 1 from public.zvoove_inbound_candidates c
    where c.id = p_inbound_candidate_id and c.claim_token = p_claim_token
  ) then
    raise exception 'claim not found or already finalized' using errcode = 'P0002';
  end if;

  -- C. Resolve office -> branch, fresh and authoritative — never
  -- trust a caller-supplied branch.
  select zob.branch into v_branch
  from public.zvoove_office_branches zob
  where zob.zvoove_office_id = p_zvoove_office_id;

  if not found then
    raise exception 'zvoove office is not mapped to a branch' using errcode = 'P0004';
  end if;

  -- D. Atomic creation. Named-constraint handling distinguishes a
  -- recognized business identity conflict from a genuinely unexpected
  -- constraint failure — the latter must never be mislabeled as the
  -- former.
  begin
    insert into public.applicants (
      email, phone, resume_token_hash, resume_token_id, last_activity_at, first_activity_at
    ) values (
      lower(btrim(p_email)), p_phone, p_resume_token_hash, null, now(), now()
    )
    returning id into v_applicant_id;
  exception
    when unique_violation then
      get stacked diagnostics v_constraint_name = constraint_name;
      if v_constraint_name = 'applicants_email_normalized_key' then
        raise exception 'an applicant with this email already exists' using errcode = 'P0003';
      else
        raise exception 'unexpected unique constraint violation on applicants insert: %', v_constraint_name
          using errcode = 'P0005';
      end if;
  end;

  insert into public.applicant_profiles (applicant_id, first_name, last_name, branch)
  values (v_applicant_id, p_first_name, p_last_name, v_branch);

  begin
    insert into public.zvoove_links (
      applicant_id, personalnummer, resource_type, zvoove_resource_id, zvoove_office_id, branch
    ) values (
      v_applicant_id, p_personalnummer, 'candidate', p_zvoove_resource_id, p_zvoove_office_id, v_branch
    );
  exception
    when unique_violation then
      get stacked diagnostics v_constraint_name = constraint_name;
      if v_constraint_name = 'zvoove_links_personalnummer_key' then
        raise exception 'this personalnummer is already linked to a different applicant' using errcode = 'P0003';
      else
        raise exception 'unexpected unique constraint violation on zvoove_links insert: %', v_constraint_name
          using errcode = 'P0005';
      end if;
    when foreign_key_violation then
      raise exception 'zvoove office is not mapped to this applicant''s branch' using errcode = 'P0004';
  end;

  -- E. Final authoritative fencing CAS (see header).
  update public.zvoove_inbound_candidates
  set
    status = 'imported',
    applicant_id = v_applicant_id,
    claim_token = null,
    claimed_at = null,
    attempt_count = attempt_count + 1,
    last_attempted_at = now(),
    last_error_code = null
  where id = p_inbound_candidate_id and claim_token = p_claim_token;

  if not found then
    raise exception 'claim not found or already finalized' using errcode = 'P0002';
  end if;

  return query select v_applicant_id;
end;
$$;

revoke all on function public.zvoove_inbound_import_candidate(
  uuid, uuid, text, text, integer, text, text, text, text, text
) from public;
revoke all on function public.zvoove_inbound_import_candidate(
  uuid, uuid, text, text, integer, text, text, text, text, text
) from anon;
revoke all on function public.zvoove_inbound_import_candidate(
  uuid, uuid, text, text, integer, text, text, text, text, text
) from authenticated;
grant execute on function public.zvoove_inbound_import_candidate(
  uuid, uuid, text, text, integer, text, text, text, text, text
) to service_role;
