-- BEL: an auditable, non-backdatable record of the review of the renewal interval.
-- Additive. This migration changes NO data: it does not set renewal_interval_reviewed_at, does not change the
-- interval (12 months, approved by the owner on 2026-11-18 for BOTH trainings) and enables no automation.
--
-- Background. belehrung_settings.renewal_interval_reviewed_at is NULL until a person has reviewed the interval; the
-- renewal automation (BEL-P6) refuses to be switched on while it is NULL. Until now the only way to set it was a
-- bare UPDATE with a free choice of timestamp and no record of who confirmed what.
--
-- What this adds
--   * belehrung_settings_events: append-only audit of settings reviews (no update, delete or truncate).
--   * belehrung_record_renewal_review(actor, interval_months, statement): the ONE supported way to record the
--     review. It takes no timestamp: the review time is the database clock at the moment of the call, so it cannot be
--     backdated. It needs the exact sentence that names the interval being confirmed, refuses when the interval has
--     changed since the caller looked, and is a no-op that reports the first review when one exists.
--   * A guard trigger on belehrung_settings: reviewed_at can only be set to the current transaction time together
--     with a matching audit event written in the same transaction (so a direct UPDATE, even by the database owner,
--     cannot backdate it or set it silently), and any change of renewal_interval_months clears the review, so a
--     review always refers to the interval it was given for.
--
-- The production operation that calls the function is a separate, explicitly authorized step
-- (docs/belehrungen-renewal-review.md).

-- ---------------------------------------------------------------------
-- 1) Append-only audit
-- ---------------------------------------------------------------------
create table public.belehrung_settings_events (
  id uuid primary key default gen_random_uuid(),
  event_type text not null
    check (event_type in ('renewal_interval_reviewed')),
  renewal_interval_months integer not null
    check (renewal_interval_months between 1 and 60),
  -- Name supplied by the operator (the internal path has no individual login) and the sentence confirmed.
  actor text not null
    check (length(btrim(actor)) between 1 and 80),
  statement text not null
    check (length(btrim(statement)) > 0),
  created_at timestamptz not null default now()
);

create function public.guard_belehrung_settings_event_immutable()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception 'a Belehrung settings audit event is immutable' using errcode = 'P0006';
end;
$$;

revoke all on function public.guard_belehrung_settings_event_immutable() from public, anon, authenticated, service_role;

create trigger guard_belehrung_settings_event_no_change
  before update or delete on public.belehrung_settings_events
  for each row execute function public.guard_belehrung_settings_event_immutable();
create trigger guard_belehrung_settings_event_no_truncate
  before truncate on public.belehrung_settings_events
  for each statement execute function public.guard_belehrung_settings_event_immutable();

alter table public.belehrung_settings_events enable row level security;
revoke all on table public.belehrung_settings_events from public, anon, authenticated, service_role;
grant select on public.belehrung_settings_events to service_role;

-- ---------------------------------------------------------------------
-- 2) Guard: the review cannot be backdated or set without its audit event
-- ---------------------------------------------------------------------
create function public.guard_belehrung_settings_review()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  -- A different interval is a different decision: the earlier review no longer applies.
  if new.renewal_interval_months is distinct from old.renewal_interval_months then
    new.renewal_interval_reviewed_at := null;
    return new;
  end if;

  if new.renewal_interval_reviewed_at is distinct from old.renewal_interval_reviewed_at
     and new.renewal_interval_reviewed_at is not null then
    -- Only "now", only from "not reviewed", only together with its audit event of this very transaction.
    if old.renewal_interval_reviewed_at is not null
       or new.renewal_interval_reviewed_at <> now()
       or not exists (
         select 1 from public.belehrung_settings_events e
         where e.event_type = 'renewal_interval_reviewed'
           and e.created_at = now()
           and e.renewal_interval_months = new.renewal_interval_months
       ) then
      raise exception 'the renewal interval review can only be recorded through belehrung_record_renewal_review'
        using errcode = 'P0006';
    end if;
  end if;

  return new;
end;
$$;

revoke all on function public.guard_belehrung_settings_review() from public, anon, authenticated, service_role;

create trigger belehrung_settings_review_guard
  before update on public.belehrung_settings
  for each row execute function public.guard_belehrung_settings_review();

-- ---------------------------------------------------------------------
-- 3) The one supported way to record the review
-- ---------------------------------------------------------------------
-- Errors: P0004 invalid input, P0007 the interval is not the one the caller confirmed, P0011 the statement is not
-- the exact required sentence.
create function public.belehrung_record_renewal_review(
  p_actor text,
  p_interval_months integer,
  p_statement text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  s public.belehrung_settings;
  v_expected text;
begin
  if p_actor is null or length(btrim(p_actor)) not between 1 and 80
     or p_interval_months is null or p_statement is null then
    raise exception 'invalid renewal review' using errcode = 'P0004';
  end if;

  select * into s from public.belehrung_settings x where x.singleton for update;
  if not found then
    raise exception 'invalid renewal review' using errcode = 'P0004';
  end if;

  if s.renewal_interval_months <> p_interval_months then
    raise exception 'the renewal interval is not the one that was confirmed' using errcode = 'P0007';
  end if;

  v_expected := 'Ich bestätige das Erneuerungsintervall von ' || s.renewal_interval_months
                || ' Monaten für Sicherheitsbelehrung und Folgebelehrung';
  if p_statement <> v_expected then
    raise exception 'the review statement does not match' using errcode = 'P0011';
  end if;

  if s.renewal_interval_reviewed_at is not null then
    return jsonb_build_object('outcome', 'already_reviewed', 'reviewed_at', s.renewal_interval_reviewed_at,
                              'renewal_interval_months', s.renewal_interval_months);
  end if;

  insert into public.belehrung_settings_events (event_type, renewal_interval_months, actor, statement)
  values ('renewal_interval_reviewed', s.renewal_interval_months, btrim(p_actor), p_statement);

  update public.belehrung_settings x
  set renewal_interval_reviewed_at = now()
  where x.singleton;

  return jsonb_build_object('outcome', 'recorded', 'reviewed_at', now(),
                            'renewal_interval_months', s.renewal_interval_months);
end;
$$;

revoke all on function public.belehrung_record_renewal_review(text, integer, text) from public, anon, authenticated;
grant execute on function public.belehrung_record_renewal_review(text, integer, text) to service_role;
