-- OSH export: reliable progress across runs, retry backoff, and an accurate cached zvoove link.
--
-- Additive on top of 20261119210000 (ledger) and 20261120150000 (Package 3 controls). The state machine is
-- unchanged: pending -> in_flight -> exported | failed | reconciliation_required. This migration only adds
--   1) last_checked_at   fair rotation: a waiting/blocked row that was examined moves behind rows not yet
--                        examined, so a pile of candidates can never starve an employee further back in the queue;
--   2) next_attempt_at   retry backoff for a 'failed' row (the write certainly did not happen): the next attempt
--                        is not due before this time, instead of every scheduler run;
--   3) a bulk 'mark checked' function;
--   4) a guarded, one-directional cache sync of zvoove_links (candidate -> employee) after the worker has
--      VERIFIED the identity live.
--
-- Nothing here sends anything to zvoove and nothing changes an existing row's status.

alter table public.belehrung_osh_exports
  add column last_checked_at timestamptz,
  add column next_attempt_at timestamptz;

create index idx_belehrung_osh_exports_queue
  on public.belehrung_osh_exports (last_checked_at nulls first, created_at)
  where status in ('pending', 'failed');

-- ---------------------------------------------------------------------
-- fail: identical to the original, plus the backoff for 'failed'.
-- attempts already counts the attempt that just failed (the claim increments it):
--   1 -> +5 min, 2 -> +15 min, 3 -> +1 h, 4 -> +3 h, 5 or more -> +6 h
-- ---------------------------------------------------------------------
create or replace function public.internal_belehrung_osh_fail(
  p_export_id uuid,
  p_claim_token uuid,
  p_status text,
  p_error_code text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_updated integer;
begin
  if p_status is null or p_status not in ('failed', 'reconciliation_required')
     or p_error_code is null or length(btrim(p_error_code)) = 0 then
    raise exception 'invalid OSH export failure input' using errcode = 'P0004';
  end if;

  update public.belehrung_osh_exports e
     set status = p_status,
         last_error_code = p_error_code,
         claim_token = null,
         claimed_at = null,
         next_attempt_at = case
           when p_status = 'failed' then now() + case
             when e.attempts <= 1 then interval '5 minutes'
             when e.attempts = 2 then interval '15 minutes'
             when e.attempts = 3 then interval '1 hour'
             when e.attempts = 4 then interval '3 hours'
             else interval '6 hours'
           end
           else null
         end
   where e.id = p_export_id
     and e.status = 'in_flight'
     and e.claim_token = p_claim_token;
  get diagnostics v_updated = row_count;
  if v_updated <> 1 then
    raise exception 'OSH export is not in flight under this claim' using errcode = 'P0003';
  end if;
end;
$$;

-- ---------------------------------------------------------------------
-- mark_checked: the job examined these waiting rows (still a candidate, blocked, no mapping, link unreadable)
-- without attempting a write. Only pending/failed rows; touching nothing else.
-- ---------------------------------------------------------------------
create function public.internal_belehrung_osh_mark_checked(p_export_ids uuid[])
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_count integer;
begin
  if p_export_ids is null or cardinality(p_export_ids) > 200 then
    raise exception 'invalid OSH checked ids' using errcode = 'P0004';
  end if;
  update public.belehrung_osh_exports e
     set last_checked_at = now()
   where e.id = any (p_export_ids)
     and e.status in ('pending', 'failed');
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

-- ---------------------------------------------------------------------
-- sync_link_employee: keep the cached zvoove link accurate once the worker has proven, against the LIVE
-- zvoove record, that the applicant is an employee. One-directional and fenced:
--   * only candidate -> employee, never the reverse and never a different resource id;
--   * only for the exact id the worker verified (a link that was corrected meanwhile is left alone);
--   * only when no Office export currently holds the link's claim (export_claim_token is null), so it can
--     never race the claim-fenced reconcile of an Office-triggered export.
-- Returns true when the cache was updated.
-- ---------------------------------------------------------------------
create function public.internal_belehrung_osh_sync_link_employee(p_applicant_id uuid, p_zvoove_resource_id text)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_updated integer;
begin
  if p_applicant_id is null or p_zvoove_resource_id is null or p_zvoove_resource_id !~ '^[0-9]+$' then
    raise exception 'invalid OSH link sync input' using errcode = 'P0004';
  end if;
  update public.zvoove_links l
     set resource_type = 'employee'
   where l.applicant_id = p_applicant_id
     and l.resource_type = 'candidate'
     and l.zvoove_resource_id = p_zvoove_resource_id
     and l.export_claim_token is null;
  get diagnostics v_updated = row_count;
  return v_updated = 1;
end;
$$;

do $$
declare
  f text;
begin
  foreach f in array array[
    'internal_belehrung_osh_mark_checked(uuid[])',
    'internal_belehrung_osh_sync_link_employee(uuid, text)'
  ] loop
    execute format('revoke all on function public.%s from public', f);
    execute format('revoke all on function public.%s from anon', f);
    execute format('revoke all on function public.%s from authenticated', f);
    execute format('grant execute on function public.%s to service_role', f);
  end loop;
end $$;
