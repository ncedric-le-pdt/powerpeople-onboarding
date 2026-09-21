-- Ticket T9.4: makes the structured Zvoove export the authoritative
-- workflow-completion mechanism, instead of the ZIP/document bundle
-- export.
--
-- LOCKED product decision: the ZIP export remains a purely local
-- documents/download utility and must never again decide whether an
-- applicant has been exported. That responsibility moves entirely to a
-- CONFIRMED Zvoove structured-data export (T9.2's own "success" or
-- "already_current" outcome), finalized atomically under the existing
-- T9.1 claim-fencing mechanism.
--
-- This migration is purely additive (CREATE OR REPLACE against the two
-- functions' current, unchanged signatures) — no table, column, enum,
-- or grant changes. CREATE OR REPLACE preserves the existing function
-- OID and therefore its existing grants; the REVOKE/GRANT statements
-- from the functions' original migrations do not need to be repeated
-- here.

-- =========================================================================
-- 1) office_record_applicant_export — remove the workflow-mutation
--    side effect. Every other behavior (branch-checked eligibility,
--    export_ready/exported acceptance, filename validation, export
--    version numbering, applicant_export_history insertion) is
--    byte-for-byte unchanged from the current, deployed definition
--    (supabase/migrations/20260908091500_branch_standort_rpc_enforcement.sql).
-- =========================================================================
create or replace function public.office_record_applicant_export(
  p_applicant_id uuid,
  p_office_user_id uuid,
  p_generated_filename text,
  p_office_branch public.branch_enum default null
)
returns table (
  export_version integer,
  generated_at timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_status public.office_workflow_status_enum;
  v_trimmed_filename text;
  v_next_version integer;
  v_generated_at timestamptz;
begin
  if p_office_branch is null then
    raise exception 'office branch is required' using errcode = 'P0004';
  end if;

  v_trimmed_filename := btrim(p_generated_filename);
  if v_trimmed_filename is null or v_trimmed_filename = '' then
    raise exception 'generated filename is required' using errcode = 'P0004';
  end if;
  if char_length(v_trimmed_filename) > 255 then
    raise exception 'generated filename is too long' using errcode = 'P0004';
  end if;

  select w.status into v_status
  from public.applicant_office_workflow w
  join public.applicant_profiles p on p.applicant_id = w.applicant_id
  where w.applicant_id = p_applicant_id
    and p.branch = p_office_branch
  for update of w;

  if not found then
    raise exception 'workflow not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  if v_status not in ('export_ready', 'exported') then
    raise exception 'applicant is not export-ready'
      using errcode = 'P0003';
  end if;

  select coalesce(max(h.export_version), 0) + 1 into v_next_version
  from public.applicant_export_history h
  where h.applicant_id = p_applicant_id;

  insert into public.applicant_export_history
    (applicant_id, generated_by, generated_filename, export_version)
  values
    (p_applicant_id, p_office_user_id, v_trimmed_filename, v_next_version)
  returning applicant_export_history.generated_at into v_generated_at;

  -- Ticket T9.4: the export_ready -> exported transition (and its
  -- applicant_workflow_events entry) that used to happen here has been
  -- removed entirely. The ZIP/document bundle is now a workflow-neutral
  -- download for both export_ready and exported applicants (the
  -- eligibility check above is unchanged) — only a confirmed Zvoove
  -- structured-data export (zvoove_export_finalize_attempt, below) may
  -- ever move an applicant into exported now.

  return query select v_next_version, v_generated_at;
end;
$$;

-- =========================================================================
-- 2) zvoove_export_finalize_attempt — the structured Zvoove export
--    becomes the sole authoritative export_ready -> exported mechanism.
--    Signature, validation, claim-release fencing, and attempt-finalize
--    fencing are byte-for-byte unchanged from the current, deployed
--    definition (supabase/migrations/20260923090000_zvoove_export_foundation.sql).
--    Added: for a genuinely confirmed business outcome (success or
--    already_current), the SAME transaction also performs the
--    export_ready -> exported workflow transition and logs the matching
--    applicant_workflow_events row — atomically with the pre-existing
--    claim release and attempt finalization, exactly like this
--    function's own header comment already promises for those two
--    ("the claim is never released without also recording a result, and
--    no result is ever recorded without releasing the claim") — now
--    extended to a third component that rises or falls with the same
--    transaction.
--
--    changed_by / last_changed_by use att.initiated_by — the office
--    user id durably recorded on the export attempt row at claim-acquire
--    time (zvoove_export_acquire_claim's own p_office_user_id) — never a
--    new parameter, and never anything a caller could otherwise
--    influence at finalize time.
--
--    Workflow-invariant analysis (T9.4 architecture gate, section 5):
--    a claim is only ever acquired while the workflow status is
--    'export_ready' (zvoove_export_acquire_claim's own P0003 check).
--    Re-reading office_transition_applicant_workflow's complete allowed-
--    transition matrix shows no transition exists FROM 'export_ready' to
--    anywhere else, and the ZIP RPC above no longer mutates workflow
--    status at all — so nothing in the current schema can move the
--    workflow away from 'export_ready' while a claim is legitimately
--    held. The `where status = 'export_ready'` guard below is
--    nonetheless kept (never assume an invariant instead of enforcing
--    it): if it were ever violated by a future change, this makes the
--    transition a silent no-op rather than an exception. An exception
--    here would be the WORSE failure mode — it would roll back the
--    claim release and attempt finalization too, leaving the applicant's
--    zvoove_links row stuck claimed until the staleness threshold
--    passes, merely because of an unrelated workflow-state anomaly. The
--    export attempt itself must always finalize and release its claim
--    regardless of whatever workflow-state edge case may exist; only the
--    workflow transition itself is conditionally skipped.
-- =========================================================================
create or replace function public.zvoove_export_finalize_attempt(
  p_claim_token uuid,
  p_status text,
  p_error_code text default null,
  p_attempted_fields text[] default '{}',
  p_resolved_resource_type text default null,
  p_resolved_resource_id text default null
)
returns table (
  id uuid,
  applicant_id uuid,
  status text,
  resolved_at timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_link public.zvoove_links;
  v_attempt_id uuid;
  v_resolved_at timestamptz;
  v_initiated_by uuid;
begin
  if p_claim_token is null then
    raise exception 'p_claim_token is required' using errcode = 'P0004';
  end if;

  if p_status not in ('success', 'already_current', 'verification_failed', 'failed') then
    raise exception 'invalid finalize status: %', p_status using errcode = 'P0004';
  end if;

  if p_resolved_resource_type is not null and p_resolved_resource_type not in ('candidate', 'employee') then
    raise exception 'resolved_resource_type must be candidate or employee' using errcode = 'P0004';
  end if;

  update public.zvoove_links l
  set export_claim_token = null, export_claimed_at = null
  where l.export_claim_token = p_claim_token
  returning l.* into v_link;

  if not found then
    raise exception 'export claim not found or already finalized' using errcode = 'P0002';
  end if;

  update public.applicant_zvoove_export_attempts att
  set
    status = p_status,
    error_code = p_error_code,
    attempted_fields = p_attempted_fields,
    resolved_resource_type = coalesce(p_resolved_resource_type, att.resolved_resource_type),
    resolved_zvoove_resource_id = coalesce(p_resolved_resource_id, att.resolved_zvoove_resource_id),
    resolved_at = now()
  where att.applicant_id = v_link.applicant_id
    and att.claim_token = p_claim_token
    and att.status = 'pending'
  returning att.id, att.resolved_at, att.initiated_by into v_attempt_id, v_resolved_at, v_initiated_by;

  if not found then
    raise exception 'pending export attempt not found for this claim' using errcode = 'P0002';
  end if;

  -- Ticket T9.4: a confirmed business outcome atomically completes the
  -- applicant's structured-data export. verification_failed and failed
  -- never reach this branch — the workflow stays exactly where it was.
  --
  -- `w.applicant_id`/`w.status` are qualified deliberately, not
  -- stylistically: this function's own `returns table (id, applicant_id,
  -- status, resolved_at)` clause makes `applicant_id` and `status`
  -- implicit PL/pgSQL variable names throughout the entire function
  -- body, so an unqualified reference to either in this new block would
  -- be genuinely ambiguous between that OUT-parameter variable and the
  -- table column of the same name — confirmed by directly hitting
  -- Postgres's own "column reference is ambiguous" error before adding
  -- these qualifiers.
  if p_status in ('success', 'already_current') then
    update public.applicant_office_workflow w
    set status = 'exported', last_changed_by = v_initiated_by
    where w.applicant_id = v_link.applicant_id
      and w.status = 'export_ready';

    if found then
      insert into public.applicant_workflow_events (applicant_id, from_status, to_status, changed_by, reason)
      values (v_link.applicant_id, 'export_ready', 'exported', v_initiated_by, null);
    end if;
  end if;

  return query select v_attempt_id, v_link.applicant_id, p_status, v_resolved_at;
end;
$$;
