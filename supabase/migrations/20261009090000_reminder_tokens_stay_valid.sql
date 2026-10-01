-- Reminder / Nachreichung links no longer invalidate each other.
--
-- Root cause: create_applicant_reminder_recovery_token (and its self-service
-- sibling) marked EVERY unconsumed token of the applicant as consumed before
-- inserting the new one ("only one live token per applicant"). That is
-- RPC behaviour only — applicant_recovery_tokens has no unique constraint,
-- version field or per-applicant hash column enforcing it. Consequence: any
-- two document-request emails sent close together (two Office rejections,
-- two manual "Nachreichung anfordern" requests, an automatic reminder
-- followed by a manual request or a rejection) left the earlier email with a
-- dead link.
--
-- Fix (function body only; signature, table and grants unchanged): minting a
-- reminder token now only retires unconsumed *self-service* tokens
-- (redirect_target is null), exactly as before, and leaves other reminder
-- tokens (redirect_target = 'documents') alone. Every token is still
-- individually hashed at rest, single-use and expires on its own schedule
-- (3 days). Upload authorization never depended on the token — it is decided
-- by the persisted document requests (applicant_has_open_document_request) —
-- so a second valid link grants nothing the first did not.
--
-- create_applicant_recovery_token (the applicant's own "I lost my link"
-- request) is intentionally unchanged: it still retires everything, because
-- the applicant explicitly asked for a replacement.
create or replace function public.create_applicant_reminder_recovery_token(
  p_applicant_id uuid,
  p_token_hash text,
  p_expires_at timestamptz
)
returns table (
  recovery_token_id uuid
)
language plpgsql
security definer
set search_path = ''
as $$
declare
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

  select status into v_status
  from public.applicants
  where id = p_applicant_id;

  if not found then
    raise exception 'applicant not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  if v_status not in ('in_progress', 'submitted', 'completed', 'archived') then
    raise exception 'applicant is not eligible for a recovery token'
      using errcode = 'P0003';
  end if;

  update public.applicant_recovery_tokens
  set consumed_at = now()
  where applicant_recovery_tokens.applicant_id = p_applicant_id
    and applicant_recovery_tokens.consumed_at is null
    and applicant_recovery_tokens.redirect_target is null;

  insert into public.applicant_recovery_tokens (
    applicant_id, token_hash, expires_at, redirect_target
  )
  values (
    p_applicant_id, p_token_hash, p_expires_at, 'documents'
  )
  returning id into v_new_token_id;

  recovery_token_id := v_new_token_id;
  return next;
end;
$$;
