-- Bank Details step: read access for the profile loader, and an atomic
-- update function for saving the form (Ticket 5.4).
--
-- Scope is deliberately narrow: account_holder and iban only. Both
-- columns already exist (from the original schema migration) — this
-- migration adds no new columns. Tax ID, health insurance, BIC, and
-- bank name are explicitly out of scope; steps.ts's own comment
-- ("bank details + health insurance → 'bank-tax'") is stale relative to
-- the current feature plan and is not treated as authorization to widen
-- this migration's contract. Those fields belong to their own,
-- separately-scoped steps or follow-up tickets.
--
-- The configured step is lib/onboarding/steps.ts's "bank-tax" entry:
-- id "bank-tax", number 5, title "Bank- und Steuerangaben". The
-- progress bump below uses that exact number (5) — read from steps.ts,
-- not assumed.
--
-- IBAN handling: this migration does not normalize or validate the
-- IBAN in any way. Format validation and the ISO 13616 Mod-97 checksum
-- belong to the application validation layer (a future ticket); by the
-- time a value reaches this function it is expected to already be
-- normalized (trimmed, spaces removed, uppercased) and checksum-valid.
-- The RPC persists exactly what it is given.
--
-- 1) Column-level SELECT grant on public.applicant_profiles, mirroring
--    20260730122641_address_contact_access.sql: enabling RLS does not
--    itself grant anything, so service_role needs an explicit grant to
--    run the direct SELECT in a future profile-service loader. Only
--    account_holder and iban (plus applicant_id, needed for the WHERE
--    filter) are granted — every other applicant_profiles column
--    (personal-data, address, employment, tax, health insurance,
--    emergency contact, permit, declaration) stays inaccessible to
--    service_role via direct SELECT, exactly as before.
--
-- 2) public.update_bank_details(...) atomically updates only
--    account_holder and iban on applicant_profiles, and advances
--    applicants.current_step using greatest(current_step, 5) — step 5
--    (bank-tax) is now done, not merely "reached", same monotonic
--    definition as update_personal_data and update_address.
--    last_activity_at is bumped too, per its documented purpose in
--    20260728113200_add_applicant_session_metadata.sql. Same security
--    posture as the other step-update functions: SECURITY DEFINER,
--    search_path pinned to '', schema-qualified objects, fixed typed
--    scalar parameters (no jsonb — a caller cannot update arbitrary
--    columns), EXECUTE revoked from PUBLIC/anon/authenticated and
--    granted only to service_role. No direct UPDATE grant is given to
--    service_role on either table — all writes go through this
--    function.

grant select (
  applicant_id,
  account_holder,
  iban
)
on public.applicant_profiles
to service_role;

create or replace function public.update_bank_details(
  p_applicant_id uuid,
  p_account_holder text,
  p_iban text
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.applicant_profiles
  set
    account_holder = p_account_holder,
    iban = p_iban
  where public.applicant_profiles.applicant_id = p_applicant_id;

  if not found then
    raise exception 'applicant profile not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  update public.applicants
  set
    current_step = greatest(public.applicants.current_step, 5),
    last_activity_at = now()
  where public.applicants.id = p_applicant_id;

  if not found then
    raise exception 'applicant not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  return p_applicant_id;
end;
$$;

revoke all on function public.update_bank_details(
  uuid, text, text
) from public;
revoke all on function public.update_bank_details(
  uuid, text, text
) from anon;
revoke all on function public.update_bank_details(
  uuid, text, text
) from authenticated;

grant execute on function public.update_bank_details(
  uuid, text, text
) to service_role;
