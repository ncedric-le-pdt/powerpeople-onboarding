-- Belehrungen — generation write path (Ticket 3). Ticket 1 deliberately
-- created applicant_belehrungen with zero INSERT/UPDATE/DELETE grant to
-- any role (see 20260907090000_belehrungen_data_model.sql's own header)
-- specifically until a real caller existed. This migration adds exactly
-- one narrow SECURITY DEFINER RPC for that purpose — no send/return RPC,
-- matching Ticket 3's scope.
--
-- source_first_name/source_last_name: immutable issuance-time snapshot
-- of the applicant name actually used to generate this PDF. Confirmed
-- by direct investigation (not assumed) that applicant_profiles.updated_at
-- cannot serve this purpose: its trigger (set_updated_at, this file's
-- sibling migration) fires on ANY column change to a ~20-column row, and
-- update_personal_data performs an unconditional UPDATE on every call
-- even when the submitted values are unchanged — so updated_at bumps on
-- unrelated edits (address, bank details, ...) and on pure no-op
-- resubmits alike, making it unusable as a "did the name change" signal
-- in either direction. These two columns instead record ground truth
-- directly: an issuance is only ever reusable when its own snapshot
-- still matches the applicant's current first_name/last_name — see
-- lib/applicants/belehrung-service.ts.
--
-- NOT NULL added directly, no backfill: applicant_belehrungen is
-- provably empty in every real environment. Confirmed directly:
--   - zero rows locally (select count(*) = 0)
--   - no seed file or later migration references this table
--   - the table has never had ANY write grant to anon/authenticated/
--     service_role since its creation — the only way a row could exist
--     is a direct superuser psql insert, which nothing in this
--     repository's history has ever done (the one place an insert into
--     this table happens is the Ticket 1 test suite, and that
--     deliberately uses the raw superuser test pool, never service_role,
--     for exactly this reason — see belehrung-data-model.test.ts).

alter table public.applicant_belehrungen
  add column source_first_name text not null,
  add column source_last_name text not null;

-- Same narrow, column-scoped SELECT posture as every other column on
-- this table (see the Ticket 1 migration) — additive to the existing
-- grant, not a replacement of it.
grant select (source_first_name, source_last_name)
on public.applicant_belehrungen to service_role;

-- Concurrency: a database-enforced identity, not just an application-
-- level check-then-insert, is what actually prevents two concurrent
-- "nothing reusable" reads from both creating a valid row for the exact
-- same request. instruction_date is part of the identity deliberately
-- (not just applicant/type/version/name) so a legitimate later-date
-- renewal — the applicant's name is unchanged but a full year has
-- passed and the prior issuance has expired — is never blocked by this
-- constraint; it only collapses genuinely-simultaneous same-day
-- requests into one winner. The loser's own INSERT (see the RPC below)
-- fails with a standard unique_violation (23505); recovering from that
-- is entirely lib/applicants/belehrung-service.ts's responsibility —
-- this migration only guarantees the invariant can never be violated,
-- regardless of what any future caller does.
--
-- Ticket 1's own idx_applicant_belehrungen_applicant_id_type (a narrower
-- 2-column index, kept unchanged) already exists for a *different*,
-- not-yet-implemented lookup its own comment describes — this unique
-- index does not replace it; both remain valid for their own distinct
-- purposes and the write-path overhead of maintaining both is
-- negligible at this table's expected volume.
alter table public.applicant_belehrungen
  add constraint applicant_belehrungen_unique_issuance_identity
  unique (
    applicant_id, belehrung_type, template_version,
    source_first_name, source_last_name, instruction_date
  );

-- Computes generated_storage_path itself from (p_id, p_applicant_id)
-- rather than accepting it as a parameter — the caller cannot point a
-- new row at an arbitrary Storage path. p_id is supplied by the caller
-- (not generated here) specifically so the service can upload the PDF
-- to that exact path BEFORE this function is ever called — see the
-- service's own comment for why Storage-write-then-DB-insert is the
-- required ordering (never a DB row that can point at a missing
-- object). No applicant-existence pre-check beyond the recipient_email
-- lookup below: a non-existent applicant_id is caught there (no email
-- found) before the insert is ever attempted, and the applicant_id FK
-- (on delete restrict) remains a second, structural guarantee either way.
--
-- recipient_email is derived here from public.applicants.email via
-- p_applicant_id — never accepted as a parameter — so the service is
-- structurally incapable of persisting an email belonging to a
-- different applicant than the one the issuance is actually for.
create function public.create_applicant_belehrung(
  p_id uuid,
  p_applicant_id uuid,
  p_belehrung_type text,
  p_template_version text,
  p_instruction_date date,
  p_generated_file_sha256 text,
  p_source_first_name text,
  p_source_last_name text
)
returns table (
  id uuid,
  generated_storage_path text,
  generated_at timestamptz,
  valid_until date
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_storage_path text;
  v_recipient_email text;
begin
  if p_belehrung_type not in ('sicherheitsbelehrung', 'folgebelehrung') then
    raise exception 'invalid belehrung_type: %', p_belehrung_type
      using errcode = 'P0003';
  end if;

  if p_template_version is null or btrim(p_template_version) = '' then
    raise exception 'template_version is required' using errcode = 'P0003';
  end if;

  if p_source_first_name is null or btrim(p_source_first_name) = '' then
    raise exception 'source_first_name is required' using errcode = 'P0003';
  end if;

  if p_source_last_name is null or btrim(p_source_last_name) = '' then
    raise exception 'source_last_name is required' using errcode = 'P0003';
  end if;

  select a.email into v_recipient_email
  from public.applicants a
  where a.id = p_applicant_id;

  if not found then
    raise exception 'applicant not found for %', p_applicant_id
      using errcode = 'P0002';
  end if;

  v_storage_path := 'applicants/' || p_applicant_id::text || '/belehrungen/'
    || p_id::text || '.pdf';

  insert into public.applicant_belehrungen (
    id, applicant_id, belehrung_type, template_version, instruction_date,
    generated_storage_path, generated_file_sha256, recipient_email,
    source_first_name, source_last_name
  ) values (
    p_id, p_applicant_id, p_belehrung_type, p_template_version, p_instruction_date,
    v_storage_path, p_generated_file_sha256, v_recipient_email,
    p_source_first_name, p_source_last_name
  );

  return query
    select ab.id, ab.generated_storage_path, ab.generated_at, ab.valid_until
    from public.applicant_belehrungen ab
    where ab.id = p_id;
end;
$$;

revoke all on function public.create_applicant_belehrung(
  uuid, uuid, text, text, date, text, text, text
) from public;
revoke all on function public.create_applicant_belehrung(
  uuid, uuid, text, text, date, text, text, text
) from anon;
revoke all on function public.create_applicant_belehrung(
  uuid, uuid, text, text, date, text, text, text
) from authenticated;

grant execute on function public.create_applicant_belehrung(
  uuid, uuid, text, text, date, text, text, text
) to service_role;
