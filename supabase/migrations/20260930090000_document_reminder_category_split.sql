-- Category-aware automatic document reminders (T-REMINDER).
--
-- Business requirement: two independent automatic-reminder deadlines,
-- not one. "standard" (every required document except the health
-- declaration) still fires at 48 hours since applicants.first_activity_at,
-- exactly as before. "infection_protection" (infection_protection_
-- instruction only) must fire separately, at 7 days since the same
-- first_activity_at, and must never be mentioned in a 48-hour email
-- before its own deadline has passed.
--
-- The core problem this migration closes: the existing partial unique
-- index on applicant_document_reminders is keyed on (applicant_id)
-- alone for reminder_type = 'automatic_reminder' — once one automatic
-- reminder reaches 'sent', no applicant can ever receive a second one,
-- for any reason, ever. That is fine for a single deadline but
-- incompatible with "48h reminder now, 7-day reminder later for the
-- same applicant" by construction. Widening the index key to
-- (applicant_id, reminder_category) gives each category its own
-- independent slot while leaving every existing single-category
-- guarantee (at most one active claim, stale-claim reap, failed-retry)
-- exactly as it was, just now evaluated per category instead of per
-- applicant.
--
-- Missing-document determination stays in the application layer
-- (lib/applicants/reminder-service.ts's computeMissingOrRejectedDocuments,
-- reused unmodified) — this migration only widens the *eligibility* and
-- *claim exclusivity* layers to be category-aware; it never decides
-- which documents are missing.
--
-- Sections:
--   1) applicant_document_reminders.reminder_category (new column) —
--      historical/default value 'standard', matching every existing row
--      today (a manual reminder, for which this column is inert — the
--      new unique index predicate below only ever matches
--      reminder_type = 'automatic_reminder').
--   2) Unique index: drop the old (applicant_id)-only partial index,
--      replace with (applicant_id, reminder_category).
--   3) internal_list_automatic_reminder_candidates(p_category) —
--      signature change (was: no arguments). Threshold is selected by
--      an explicit CASE on p_category; an unrecognized category raises
--      the same P0004 input-validation error this schema uses
--      everywhere else, rather than silently matching zero rows.
--   4) claim_automatic_document_reminder gains p_category — validated
--      against the same explicit allowlist, written once at INSERT and
--      never mutated afterward, reap scoped to the same category so a
--      stale 'standard' claim can never affect 'infection_protection'
--      state for the same applicant, and vice versa.
--   5) finalize_automatic_document_reminder gains p_expected_category —
--      the UPDATE's WHERE clause now also requires
--      reminder_category = p_expected_category, so a caller passing the
--      wrong reminder_id for the category it believes it's finalizing
--      fails loudly (P0002, "not found, already finalized, or category
--      mismatch") instead of silently finalizing the wrong row.
--   6) finalize_combined_automatic_document_reminders (new) — atomically
--      finalizes the standard+infection_protection row pair produced by
--      a same-run combined send (see reminder-service.ts's
--      processCombinedReminder). Closes a real gap in the two-separate-
--      finalize-calls approach: if the first finalize call succeeds and
--      the second then fails for any reason, the pair is left split
--      (one 'sent', one still 'claimed') — the 'claimed' one is later
--      reaped 'failed' by staleness and can genuinely resend under a
--      different (single-category) idempotency key, even though the
--      applicant already received its content in the one combined email
--      that was actually sent. This function performs both rows'
--      validation and both UPDATEs inside one PL/pgSQL function call, so
--      a validation failure or a failed second UPDATE aborts the whole
--      call — Postgres rolls back everything this call did, including
--      an already-applied first UPDATE — leaving no partially-finalized
--      pair possible. Does not replace finalize_automatic_document_reminder,
--      which remains the correct, sole finalize path for every ordinary
--      single-category send (including the combined path's own partial-
--      claim degradation, where only one category was actually claimed).
--
-- Both consuming RPCs' new parameter changes the function's parameter
-- list, which PostgreSQL does not allow CREATE OR REPLACE to do (only
-- the body may change when the signature is identical) — this migration
-- follows the exact same revoke-then-drop-then-create pattern this
-- schema already uses for such changes (see
-- 20260826090000_document_reminder_workflow.sql's own
-- consume_applicant_recovery_token, and
-- 20260908091500_branch_standort_rpc_enforcement.sql's own
-- office_record_document_reminder, which added a parameter the same way).

-- ---------------------------------------------------------------------
-- 1) applicant_document_reminders.reminder_category
-- ---------------------------------------------------------------------
alter table public.applicant_document_reminders
  add column reminder_category text not null default 'standard'
    check (reminder_category in ('standard', 'infection_protection'));

-- ---------------------------------------------------------------------
-- 2) Unique index: category-aware automatic-reminder exclusivity
-- ---------------------------------------------------------------------
drop index public.applicant_document_reminders_one_active_automatic;

create unique index applicant_document_reminders_one_active_automatic
  on public.applicant_document_reminders (applicant_id, reminder_category)
  where reminder_type = 'automatic_reminder' and status <> 'failed';

-- ---------------------------------------------------------------------
-- 3) internal_list_automatic_reminder_candidates(p_category)
-- ---------------------------------------------------------------------
revoke all on function public.internal_list_automatic_reminder_candidates() from public;
revoke all on function public.internal_list_automatic_reminder_candidates() from anon;
revoke all on function public.internal_list_automatic_reminder_candidates() from authenticated;
revoke all on function public.internal_list_automatic_reminder_candidates() from service_role;

drop function public.internal_list_automatic_reminder_candidates();

create function public.internal_list_automatic_reminder_candidates(
  p_category text
)
returns table (
  applicant_id uuid,
  email text,
  current_status public.current_status_enum,
  is_eu_citizen boolean
)
language plpgsql
security definer
set search_path = ''
stable
as $$
declare
  v_threshold interval;
begin
  if p_category = 'standard' then
    v_threshold := interval '48 hours';
  elsif p_category = 'infection_protection' then
    v_threshold := interval '7 days';
  else
    raise exception 'invalid reminder category'
      using errcode = 'P0004';
  end if;

  return query
  select
    a.id as applicant_id,
    a.email,
    p.current_status,
    p.is_eu_citizen
  from public.applicants a
  join public.applicant_profiles p on p.applicant_id = a.id
  where a.status = 'in_progress'
    and a.first_activity_at is not null
    and a.first_activity_at <= now() - v_threshold
    and not exists (
      select 1
      from public.applicant_document_reminders r
      where r.applicant_id = a.id
        and r.reminder_type = 'automatic_reminder'
        and r.reminder_category = p_category
        and r.status in ('claimed', 'sent')
    );
end;
$$;

revoke all on function public.internal_list_automatic_reminder_candidates(text) from public;
revoke all on function public.internal_list_automatic_reminder_candidates(text) from anon;
revoke all on function public.internal_list_automatic_reminder_candidates(text) from authenticated;
grant execute on function public.internal_list_automatic_reminder_candidates(text) to service_role;

-- ---------------------------------------------------------------------
-- 4) claim_automatic_document_reminder — gains p_category
-- ---------------------------------------------------------------------
revoke all on function public.claim_automatic_document_reminder(uuid, text, text[]) from public;
revoke all on function public.claim_automatic_document_reminder(uuid, text, text[]) from anon;
revoke all on function public.claim_automatic_document_reminder(uuid, text, text[]) from authenticated;
revoke all on function public.claim_automatic_document_reminder(uuid, text, text[]) from service_role;

drop function public.claim_automatic_document_reminder(uuid, text, text[]);

create function public.claim_automatic_document_reminder(
  p_applicant_id uuid,
  p_category text,
  p_recipient_email text,
  p_missing_document_types text[]
)
returns table (
  reminder_id uuid
)
language plpgsql
security definer
set search_path = ''
as $$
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

  -- Reap scoped to this exact category — a stale 'standard' claim is
  -- never reaped (or prevented from reaping) by an 'infection_protection'
  -- claim attempt for the same applicant, and vice versa.
  update public.applicant_document_reminders
  set status = 'failed'
  where applicant_id = p_applicant_id
    and reminder_type = 'automatic_reminder'
    and reminder_category = p_category
    and status = 'claimed'
    and created_at < now() - public.automatic_reminder_claim_staleness_threshold();

  begin
    insert into public.applicant_document_reminders (
      applicant_id, sent_by, reminder_type, reminder_category, status, recipient_email, missing_document_types
    )
    values (
      p_applicant_id, null, 'automatic_reminder', p_category, 'claimed', v_trimmed_email, p_missing_document_types
    )
    returning id into v_new_id;
  exception
    when unique_violation then
      return;
  end;

  reminder_id := v_new_id;
  return next;
end;
$$;

revoke all on function public.claim_automatic_document_reminder(uuid, text, text, text[]) from public;
revoke all on function public.claim_automatic_document_reminder(uuid, text, text, text[]) from anon;
revoke all on function public.claim_automatic_document_reminder(uuid, text, text, text[]) from authenticated;
grant execute on function public.claim_automatic_document_reminder(uuid, text, text, text[]) to service_role;

-- ---------------------------------------------------------------------
-- 5) finalize_automatic_document_reminder — gains p_expected_category
-- ---------------------------------------------------------------------
revoke all on function public.finalize_automatic_document_reminder(uuid, text, uuid) from public;
revoke all on function public.finalize_automatic_document_reminder(uuid, text, uuid) from anon;
revoke all on function public.finalize_automatic_document_reminder(uuid, text, uuid) from authenticated;
revoke all on function public.finalize_automatic_document_reminder(uuid, text, uuid) from service_role;

drop function public.finalize_automatic_document_reminder(uuid, text, uuid);

create function public.finalize_automatic_document_reminder(
  p_reminder_id uuid,
  p_expected_category text,
  p_status text,
  p_recovery_token_id uuid
)
returns table (
  reminder_id uuid
)
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_status not in ('sent', 'failed') then
    raise exception 'invalid finalize status'
      using errcode = 'P0004';
  end if;

  if p_expected_category not in ('standard', 'infection_protection') then
    raise exception 'invalid reminder category'
      using errcode = 'P0004';
  end if;

  update public.applicant_document_reminders
  set
    status = p_status,
    sent_at = case when p_status = 'sent' then now() else null end,
    recovery_token_id = coalesce(p_recovery_token_id, recovery_token_id)
  where id = p_reminder_id
    and reminder_type = 'automatic_reminder'
    and reminder_category = p_expected_category
    and status = 'claimed';

  if not found then
    raise exception 'reminder claim not found, already finalized, or category mismatch'
      using errcode = 'P0002';
  end if;

  reminder_id := p_reminder_id;
  return next;
end;
$$;

revoke all on function public.finalize_automatic_document_reminder(uuid, text, text, uuid) from public;
revoke all on function public.finalize_automatic_document_reminder(uuid, text, text, uuid) from anon;
revoke all on function public.finalize_automatic_document_reminder(uuid, text, text, uuid) from authenticated;
grant execute on function public.finalize_automatic_document_reminder(uuid, text, text, uuid) to service_role;

-- ---------------------------------------------------------------------
-- 6) finalize_combined_automatic_document_reminders
-- ---------------------------------------------------------------------
-- Atomically finalizes exactly the (standard, infection_protection) row
-- pair a same-run combined send claimed — see this file's own header
-- comment (section 6) for why the two-separate-calls approach this
-- replaces (for the combined path only) left a genuine partial-
-- finalization gap. New RPC, not a replacement: finalize_automatic_
-- document_reminder above is untouched and remains the correct path for
-- every ordinary single-category finalize, including the combined
-- path's own partial-claim degradation (only one category actually
-- claimed — see processCombinedReminder).
--
-- All validation happens via plain SELECTs *before* either UPDATE, and
-- each UPDATE re-checks its own row's type/category/status in its own
-- WHERE clause (defense-in-depth against a row changing between the
-- validating SELECT and the UPDATE — e.g. a concurrent staleness reap).
-- Both UPDATEs happen inside this one function invocation, itself one
-- statement from the caller's perspective: if the second UPDATE's own
-- row-count check fails, the RAISE aborts the whole call and PostgreSQL
-- rolls back everything this call did — including the first UPDATE,
-- already applied — so the two rows can never be observed split (one
-- finalized, one still 'claimed') as a result of this function. This is
-- ordinary PostgreSQL function/statement transactional semantics, not a
-- new mechanism — no explicit row locking or distributed transaction is
-- introduced.
create function public.finalize_combined_automatic_document_reminders(
  p_standard_reminder_id uuid,
  p_infection_reminder_id uuid,
  p_status text,
  p_recovery_token_id uuid
)
returns table (
  standard_reminder_id uuid,
  infection_reminder_id uuid
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_standard_applicant_id uuid;
  v_standard_type text;
  v_standard_category text;
  v_standard_status text;
  v_infection_applicant_id uuid;
  v_infection_type text;
  v_infection_category text;
  v_infection_status text;
  v_standard_updated integer;
  v_infection_updated integer;
begin
  if p_status not in ('sent', 'failed') then
    raise exception 'invalid finalize status'
      using errcode = 'P0004';
  end if;

  select applicant_id, reminder_type, reminder_category, status
    into v_standard_applicant_id, v_standard_type, v_standard_category, v_standard_status
  from public.applicant_document_reminders
  where id = p_standard_reminder_id;

  if not found then
    raise exception 'standard reminder claim not found'
      using errcode = 'P0002';
  end if;

  select applicant_id, reminder_type, reminder_category, status
    into v_infection_applicant_id, v_infection_type, v_infection_category, v_infection_status
  from public.applicant_document_reminders
  where id = p_infection_reminder_id;

  if not found then
    raise exception 'infection_protection reminder claim not found'
      using errcode = 'P0002';
  end if;

  if v_standard_type <> 'automatic_reminder'
     or v_standard_category <> 'standard'
     or v_standard_status <> 'claimed'
  then
    raise exception 'standard reminder is not a claimed automatic standard reminder'
      using errcode = 'P0002';
  end if;

  if v_infection_type <> 'automatic_reminder'
     or v_infection_category <> 'infection_protection'
     or v_infection_status <> 'claimed'
  then
    raise exception 'infection_protection reminder is not a claimed automatic infection_protection reminder'
      using errcode = 'P0002';
  end if;

  if v_standard_applicant_id is distinct from v_infection_applicant_id then
    raise exception 'reminders belong to different applicants'
      using errcode = 'P0002';
  end if;

  update public.applicant_document_reminders
  set
    status = p_status,
    sent_at = case when p_status = 'sent' then now() else null end,
    recovery_token_id = coalesce(p_recovery_token_id, recovery_token_id)
  where id = p_standard_reminder_id
    and reminder_type = 'automatic_reminder'
    and reminder_category = 'standard'
    and status = 'claimed';

  get diagnostics v_standard_updated = row_count;

  if v_standard_updated <> 1 then
    raise exception 'standard reminder claim not found or already finalized'
      using errcode = 'P0002';
  end if;

  update public.applicant_document_reminders
  set
    status = p_status,
    sent_at = case when p_status = 'sent' then now() else null end,
    recovery_token_id = coalesce(p_recovery_token_id, recovery_token_id)
  where id = p_infection_reminder_id
    and reminder_type = 'automatic_reminder'
    and reminder_category = 'infection_protection'
    and status = 'claimed';

  get diagnostics v_infection_updated = row_count;

  if v_infection_updated <> 1 then
    raise exception 'infection_protection reminder claim not found or already finalized'
      using errcode = 'P0002';
  end if;

  standard_reminder_id := p_standard_reminder_id;
  infection_reminder_id := p_infection_reminder_id;
  return next;
end;
$$;

revoke all on function public.finalize_combined_automatic_document_reminders(uuid, uuid, text, uuid) from public;
revoke all on function public.finalize_combined_automatic_document_reminders(uuid, uuid, text, uuid) from anon;
revoke all on function public.finalize_combined_automatic_document_reminders(uuid, uuid, text, uuid) from authenticated;
grant execute on function public.finalize_combined_automatic_document_reminders(uuid, uuid, text, uuid) to service_role;
