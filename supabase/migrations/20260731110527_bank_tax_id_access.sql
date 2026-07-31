-- Tax ID (Steuer-ID): extends the Bank Details step's read access and
-- write RPC to also cover tax_id (Ticket 5.5). Scope is deliberately
-- narrow — Tax ID only. Tax Number, Tax Class, Church Tax, and
-- employment_priority are explicitly out of scope for this migration
-- (employment_priority belongs to the separate "employment" step per
-- steps.ts's own grouping comment, not to bank-tax).
--
-- The tax_id column already exists (from the original schema
-- migration) — this migration adds no new columns, only a grant and an
-- RPC change.
--
-- 1) Column-level SELECT grant on public.applicant_profiles, extending
--    20260731032217_bank_details_access.sql's grant with tax_id. Only
--    applicant_id, account_holder, iban, and tax_id are granted — every
--    other applicant_profiles column (personal-data, address,
--    employment, employment_priority, health insurance, emergency
--    contact, permit, declaration) stays inaccessible to service_role
--    via direct SELECT, exactly as before.
--
-- 2) public.update_bank_details(...) is replaced, not overloaded: the
--    old three-parameter signature
--    (uuid, text, text) is explicitly dropped first, then the function
--    is recreated with a fourth parameter, p_tax_id text (no default —
--    an overload via a defaulted trailing parameter was deliberately
--    avoided so exactly one signature exists in pg_proc afterward, not
--    two). The recreated function preserves every behavior approved in
--    Ticket 5.4 exactly — SECURITY DEFINER, search_path pinned to '',
--    schema-qualified objects, the same two not-found checks with
--    errcode P0002, current_step advanced via
--    greatest(current_step, 5) (unchanged — still step 5, "bank-tax"),
--    last_activity_at bumped — and additionally sets tax_id. Neither
--    tax_id nor iban is normalized or validated here; both are persisted
--    exactly as supplied, same as before. EXECUTE is revoked from
--    PUBLIC/anon/authenticated and granted only to service_role, using
--    the new four-parameter signature explicitly.

grant select (
  applicant_id,
  account_holder,
  iban,
  tax_id
)
on public.applicant_profiles
to service_role;

drop function public.update_bank_details(uuid, text, text);

create function public.update_bank_details(
  p_applicant_id uuid,
  p_account_holder text,
  p_iban text,
  p_tax_id text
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
    iban = p_iban,
    tax_id = p_tax_id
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
  uuid, text, text, text
) from public;
revoke all on function public.update_bank_details(
  uuid, text, text, text
) from anon;
revoke all on function public.update_bank_details(
  uuid, text, text, text
) from authenticated;

grant execute on function public.update_bank_details(
  uuid, text, text, text
) to service_role;
