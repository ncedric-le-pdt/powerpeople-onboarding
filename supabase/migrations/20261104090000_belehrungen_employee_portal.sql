-- Belehrungen employee portal (B3).
--
-- The employee-facing side of the Belehrungen module: a revocable
-- server-side session on top of the B2 invitation token, versioned
-- training content (video + five-question questionnaire per training),
-- saved progress, server-side grading, an idempotent final submission and
-- the Office status integration. Purely additive on top of
-- 20261102090000 (B1) and 20261103090000 (B2) — no B1/B2 table, column or
-- grant is changed; the only B2 function replaced is
-- internal_belehrung_send_check (see section 9).
--
-- Not in this migration, on purpose:
--   * Live sending stays locked. belehrung_settings.live_sending_enabled
--     and automatic_invitations_enabled are untouched and nothing here
--     writes them. Unlocking is a separate, explicitly approved step.
--   * No renewal automation. The renewal interval is stored and used to
--     compute the next due date per training; no job reads it.
--   * No video file. Videos live in the private bucket created below and
--     are registered by an operator after upload (belehrung_register_video).
--     Until a video is registered the portal answers "not available".
--
-- Model
--   Training order: 'sicherheit' first, then 'folgebelehrung'. The whole
--   second stage (video AND questionnaire) is locked in the database until
--   the first stage is passed.
--   belehrung_portal_sessions   opaque server-side sessions. Only the
--       SHA-256 of the session id is stored. A session is valid only while
--       its invitation token is still 'active' and unexpired and the
--       invitation is 'sent', so a resend, an email correction or an
--       expiry kills it without any extra bookkeeping. It is also
--       individually revocable and has its own expiry (never later than
--       the token's).
--   belehrung_videos / belehrung_question_sets (+ questions, options)
--       versioned, immutable once released. A stage pins the video and the
--       question set the first time the employee opens it, so a later
--       release never changes what an in-progress employee is graded on.
--   belehrung_cycle_stages      per cycle and training: playback start /
--       end, resume position, questionnaire pass time, attempt COUNTER.
--       No answer is stored anywhere: grading is a pure function of the
--       request, only a counter and (on success) passed_at are written.
--   belehrung_submissions       immutable record of the final submission,
--       one per cycle (unique), with versions and the confirmation text.
--
-- Honesty about playback: video_ended_at means "the player reported that
-- playback reached the end after having been started". It is not proof
-- that the video was watched. Fast-forwarding is allowed by design.
--
-- Security: every table has RLS enabled, no policy and no default
-- privileges. Options (with the correct-answer flag) and sessions are not
-- readable by any API role. Every employee RPC takes the session HASH and
-- is executable by service_role only; the app hashes the cookie value
-- server-side. All outcomes are returned as data (jsonb 'outcome'), never
-- as an error that could distinguish "unknown" from "expired".

-- ---------------------------------------------------------------------
-- 1) Settings: renewal interval (configurable, reviewed before activation)
-- ---------------------------------------------------------------------
alter table public.belehrung_settings
  add column renewal_interval_months integer not null default 12
    check (renewal_interval_months between 1 and 60),
  -- Provisional until a person has reviewed the interval; NULL = not yet
  -- reviewed. Renewal automation must not be activated while NULL.
  add column renewal_interval_reviewed_at timestamptz;

-- ---------------------------------------------------------------------
-- 2) Private video bucket
-- ---------------------------------------------------------------------
-- Only the service role (server code) writes or signs URLs for this bucket;
-- there is no storage.objects policy. The 100 MiB bucket limit does not
-- override the Storage service's own global limit (deployment note in
-- docs/belehrungen-portal.md).
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('belehrung-videos', 'belehrung-videos', false, 104857600, array['video/mp4', 'text/vtt'])
on conflict (id) do nothing;

-- ---------------------------------------------------------------------
-- 3) belehrung_videos
-- ---------------------------------------------------------------------
create table public.belehrung_videos (
  id uuid primary key default gen_random_uuid(),
  training text not null check (training in ('sicherheit', 'folgebelehrung')),
  version integer not null check (version >= 1),
  status text not null default 'released' check (status in ('released', 'retired')),
  storage_path text not null check (length(btrim(storage_path)) > 0),
  -- Optional WebVTT subtitles in the same bucket.
  subtitle_path text check (subtitle_path is null or length(btrim(subtitle_path)) > 0),
  sha256 text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  byte_size bigint not null check (byte_size > 0),
  duration_seconds integer not null check (duration_seconds > 0),
  released_at timestamptz not null default now(),
  retired_at timestamptz,
  created_at timestamptz not null default now(),
  constraint belehrung_videos_training_version_key unique (training, version),
  constraint belehrung_videos_retired_consistency check (
    (status = 'retired') = (retired_at is not null)
  )
);

-- Exactly one current (released) video per training.
create unique index belehrung_videos_one_current
  on public.belehrung_videos (training)
  where status = 'released';

create function public.internal_belehrung_videos_guard()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'training videos are immutable evidence' using errcode = 'P0006';
  end if;
  -- A registered video never changes; it can only be retired.
  if new.training is distinct from old.training
     or new.version is distinct from old.version
     or new.storage_path is distinct from old.storage_path
     or new.subtitle_path is distinct from old.subtitle_path
     or new.sha256 is distinct from old.sha256
     or new.byte_size is distinct from old.byte_size
     or new.duration_seconds is distinct from old.duration_seconds
     or new.released_at is distinct from old.released_at
     or (old.status = 'retired' and new.status <> 'retired') then
    raise exception 'training videos are immutable evidence' using errcode = 'P0006';
  end if;
  return new;
end;
$$;

revoke all on function public.internal_belehrung_videos_guard() from public;
revoke all on function public.internal_belehrung_videos_guard() from anon;
revoke all on function public.internal_belehrung_videos_guard() from authenticated;
revoke all on function public.internal_belehrung_videos_guard() from service_role;

create trigger belehrung_videos_guard
  before update or delete on public.belehrung_videos
  for each row
  execute function public.internal_belehrung_videos_guard();

-- ---------------------------------------------------------------------
-- 4) Question sets (versioned, immutable once released)
-- ---------------------------------------------------------------------
create table public.belehrung_question_sets (
  id uuid primary key default gen_random_uuid(),
  training text not null check (training in ('sicherheit', 'folgebelehrung')),
  version integer not null check (version >= 1),
  status text not null default 'draft' check (status in ('draft', 'released', 'retired')),
  released_at timestamptz,
  retired_at timestamptz,
  created_at timestamptz not null default now(),
  constraint belehrung_question_sets_training_version_key unique (training, version),
  constraint belehrung_question_sets_status_consistency check (
    (status = 'draft' and released_at is null and retired_at is null)
    or (status = 'released' and released_at is not null and retired_at is null)
    or (status = 'retired' and released_at is not null and retired_at is not null)
  )
);

create unique index belehrung_question_sets_one_current
  on public.belehrung_question_sets (training)
  where status = 'released';

create table public.belehrung_questions (
  id uuid primary key default gen_random_uuid(),
  set_id uuid not null references public.belehrung_question_sets (id) on delete cascade,
  position integer not null check (position >= 1),
  prompt text not null check (length(btrim(prompt)) > 0),
  constraint belehrung_questions_set_position_key unique (set_id, position)
);

create table public.belehrung_options (
  id uuid primary key default gen_random_uuid(),
  question_id uuid not null references public.belehrung_questions (id) on delete cascade,
  position integer not null check (position >= 1),
  label text not null check (length(btrim(label)) > 0),
  is_correct boolean not null,
  constraint belehrung_options_question_position_key unique (question_id, position)
);

-- Content of a released or retired set cannot change; a correction is a
-- new set version. Drafts are freely editable.
create function public.internal_belehrung_set_content_guard()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_set_id uuid;
  v_status text;
begin
  if tg_table_name = 'belehrung_questions' then
    v_set_id := coalesce(new.set_id, old.set_id);
  else
    select q.set_id into v_set_id
    from public.belehrung_questions q
    where q.id = coalesce(new.question_id, old.question_id);
  end if;

  select s.status into v_status from public.belehrung_question_sets s where s.id = v_set_id;

  -- Cascade deletes from a draft set (v_status null: set already gone) pass.
  if v_status is not null and v_status <> 'draft' then
    raise exception 'released questionnaire content is immutable' using errcode = 'P0006';
  end if;

  return coalesce(new, old);
end;
$$;

revoke all on function public.internal_belehrung_set_content_guard() from public;
revoke all on function public.internal_belehrung_set_content_guard() from anon;
revoke all on function public.internal_belehrung_set_content_guard() from authenticated;
revoke all on function public.internal_belehrung_set_content_guard() from service_role;

create trigger belehrung_questions_content_guard
  before insert or update or delete on public.belehrung_questions
  for each row execute function public.internal_belehrung_set_content_guard();

create trigger belehrung_options_content_guard
  before insert or update or delete on public.belehrung_options
  for each row execute function public.internal_belehrung_set_content_guard();

-- Status transitions of a set, and the completeness a release requires:
-- exactly five questions, each with at least two options of which at
-- least one is correct.
create function public.internal_belehrung_set_status_guard()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op = 'DELETE' then
    if old.status <> 'draft' then
      raise exception 'released questionnaire content is immutable' using errcode = 'P0006';
    end if;
    return old;
  end if;

  if new.training is distinct from old.training or new.version is distinct from old.version then
    raise exception 'released questionnaire content is immutable' using errcode = 'P0006';
  end if;

  if old.status = 'draft' and new.status = 'released' then
    if (select count(*) from public.belehrung_questions q where q.set_id = new.id) <> 5
       or exists (
         select 1 from public.belehrung_questions q
         where q.set_id = new.id
           and ((select count(*) from public.belehrung_options o where o.question_id = q.id) < 2
             or not exists (select 1 from public.belehrung_options o where o.question_id = q.id and o.is_correct))
       ) then
      raise exception 'a questionnaire needs five questions with at least two options and one correct answer each'
        using errcode = 'P0006';
    end if;
  elsif old.status = 'released' and new.status = 'retired' then
    null;
  elsif old.status is distinct from new.status then
    raise exception 'invalid questionnaire status transition' using errcode = 'P0006';
  elsif old.status <> 'draft' and (new.released_at is distinct from old.released_at
        or new.retired_at is distinct from old.retired_at) then
    raise exception 'released questionnaire content is immutable' using errcode = 'P0006';
  end if;

  return new;
end;
$$;

revoke all on function public.internal_belehrung_set_status_guard() from public;
revoke all on function public.internal_belehrung_set_status_guard() from anon;
revoke all on function public.internal_belehrung_set_status_guard() from authenticated;
revoke all on function public.internal_belehrung_set_status_guard() from service_role;

create trigger belehrung_question_sets_status_guard
  before update or delete on public.belehrung_question_sets
  for each row execute function public.internal_belehrung_set_status_guard();

-- ---------------------------------------------------------------------
-- 5) belehrung_cycle_stages — saved progress per cycle and training
-- ---------------------------------------------------------------------
create table public.belehrung_cycle_stages (
  cycle_id uuid not null references public.belehrung_cycles (id) on delete cascade,
  stage text not null check (stage in ('sicherheit', 'folgebelehrung')),
  -- Pinned on first open; RESTRICT keeps the evidence of what was shown.
  video_id uuid not null references public.belehrung_videos (id) on delete restrict,
  question_set_id uuid not null references public.belehrung_question_sets (id) on delete restrict,
  opened_at timestamptz not null default now(),
  video_started_at timestamptz,
  -- Playback reached the end after having been started. Not proof of viewing.
  video_ended_at timestamptz,
  last_position_seconds integer not null default 0 check (last_position_seconds >= 0),
  -- Number of graded attempts. Never the answers.
  attempt_count integer not null default 0 check (attempt_count >= 0),
  last_attempt_at timestamptz,
  passed_at timestamptz,
  -- Per training: passed date + the configured interval.
  renewal_due_on date,
  updated_at timestamptz not null default now(),
  primary key (cycle_id, stage),
  constraint belehrung_cycle_stages_progress_order check (
    (video_ended_at is null or video_started_at is not null)
    and (passed_at is null or video_ended_at is not null)
    and ((passed_at is null) = (renewal_due_on is null))
  )
);

create trigger set_belehrung_cycle_stages_updated_at
  before update on public.belehrung_cycle_stages
  for each row execute function set_updated_at();

-- ---------------------------------------------------------------------
-- 6) belehrung_portal_sessions
-- ---------------------------------------------------------------------
create table public.belehrung_portal_sessions (
  id uuid primary key default gen_random_uuid(),
  -- SHA-256 hex of the opaque session id held in the HttpOnly cookie.
  session_hash text not null unique check (session_hash ~ '^[0-9a-f]{64}$'),
  token_id uuid not null references public.belehrung_invitation_tokens (id) on delete cascade,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  revoked_at timestamptz
);

create index idx_belehrung_portal_sessions_token on public.belehrung_portal_sessions (token_id);

-- ---------------------------------------------------------------------
-- 7) belehrung_submissions — immutable final record, one per cycle
-- ---------------------------------------------------------------------
create table public.belehrung_submissions (
  id uuid primary key default gen_random_uuid(),
  cycle_id uuid not null unique references public.belehrung_cycles (id) on delete restrict,
  applicant_id uuid not null references public.applicants (id) on delete restrict,
  submitted_at timestamptz not null default now(),
  confirmation_text_version text not null check (length(btrim(confirmation_text_version)) > 0),
  -- The exact declaration and checkbox text the employee confirmed.
  confirmation_text text not null check (length(btrim(confirmation_text)) > 0),
  sicherheit_video_id uuid not null references public.belehrung_videos (id) on delete restrict,
  sicherheit_question_set_id uuid not null references public.belehrung_question_sets (id) on delete restrict,
  sicherheit_video_ended_at timestamptz not null,
  sicherheit_passed_at timestamptz not null,
  sicherheit_renewal_due_on date not null,
  folgebelehrung_video_id uuid not null references public.belehrung_videos (id) on delete restrict,
  folgebelehrung_question_set_id uuid not null references public.belehrung_question_sets (id) on delete restrict,
  folgebelehrung_video_ended_at timestamptz not null,
  folgebelehrung_passed_at timestamptz not null,
  folgebelehrung_renewal_due_on date not null,
  created_at timestamptz not null default now()
);

create function public.internal_belehrung_submission_immutable()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception 'a Belehrungen submission is immutable evidence' using errcode = 'P0006';
end;
$$;

revoke all on function public.internal_belehrung_submission_immutable() from public;
revoke all on function public.internal_belehrung_submission_immutable() from anon;
revoke all on function public.internal_belehrung_submission_immutable() from authenticated;
revoke all on function public.internal_belehrung_submission_immutable() from service_role;

create trigger belehrung_submissions_immutable
  before update or delete on public.belehrung_submissions
  for each row execute function public.internal_belehrung_submission_immutable();

-- ---------------------------------------------------------------------
-- 8) Privileges
-- ---------------------------------------------------------------------
do $$
declare
  t text;
begin
  foreach t in array array[
    'belehrung_videos', 'belehrung_question_sets', 'belehrung_questions',
    'belehrung_options', 'belehrung_cycle_stages', 'belehrung_portal_sessions',
    'belehrung_submissions'
  ] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on table public.%I from public', t);
    execute format('revoke all on table public.%I from anon', t);
    execute format('revoke all on table public.%I from authenticated', t);
    execute format('revoke all on table public.%I from service_role', t);
  end loop;
end $$;

-- Readable by the server: metadata only. Questions/options (the answer
-- key) and sessions are readable by no API role at all.
grant select on public.belehrung_videos to service_role;
grant select on public.belehrung_question_sets to service_role;
grant select on public.belehrung_cycle_stages to service_role;
grant select on public.belehrung_submissions to service_role;

-- ---------------------------------------------------------------------
-- 9) B2 interface fix: re-inviting an employee who already started.
--    internal_belehrung_send_check treated every in_progress cycle as
--    not_eligible. After an invitation-email correction (which revokes the
--    live invitation) an employee who had started was therefore locked out
--    with no way to send a new link. Only that case is opened: an
--    in_progress cycle WITHOUT a live invitation may get an 'initial'
--    invitation. Resend/reminder for an in_progress cycle and everything
--    for a submitted cycle stay not_eligible, exactly as in B2.
--    Body otherwise identical to 20261103090000.
-- ---------------------------------------------------------------------
create or replace function public.internal_belehrung_send_check(
  p_applicant_id uuid,
  p_kind text
)
returns table (
  outcome text,
  recipient_email text,
  cycle_id uuid,
  cycle_status text,
  invitation_id uuid,
  invitation_status text
)
language plpgsql
stable
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_cycle_id uuid;
  v_cycle_status text;
  v_inv_id uuid;
  v_inv_status text;
  v_email text;
begin
  select c.id, c.status into v_cycle_id, v_cycle_status
  from public.belehrung_cycles c
  where c.applicant_id = p_applicant_id
  order by c.cycle_number desc
  limit 1;

  if v_cycle_id is not null then
    select i.id, i.status into v_inv_id, v_inv_status
    from public.belehrung_invitations i
    where i.cycle_id = v_cycle_id and i.status in ('pending', 'sent');
  end if;

  select coalesce(
           (select e.email from public.belehrung_invitation_emails e where e.applicant_id = p_applicant_id),
           lower(btrim(a.email)))
  into v_email
  from public.applicants a
  where a.id = p_applicant_id;

  cycle_id := v_cycle_id;
  cycle_status := v_cycle_status;
  invitation_id := v_inv_id;
  invitation_status := v_inv_status;
  recipient_email := v_email;

  if v_cycle_status = 'submitted' then
    outcome := 'not_eligible';
  elsif v_cycle_status = 'in_progress' and (p_kind <> 'initial' or v_inv_id is not null) then
    outcome := 'not_eligible';
  elsif p_kind = 'initial' and v_inv_id is not null then
    outcome := 'already_invited';
  elsif p_kind = 'resend' and v_inv_id is null then
    outcome := 'not_invited';
  elsif p_kind = 'reminder' and v_inv_status is distinct from 'sent' then
    outcome := 'not_invited';
  elsif v_email is null or btrim(v_email) = '' then
    outcome := 'missing_email';
  elsif not public.internal_belehrung_email_is_valid(v_email) then
    outcome := 'invalid_email';
  else
    outcome := 'ok';
  end if;

  return next;
end;
$$;

-- ---------------------------------------------------------------------
-- 10) Operator RPC: register (release) an uploaded video
-- ---------------------------------------------------------------------
-- Run by the upload script after the object is in the bucket. Allocates the
-- next version, retires the previous current video (it stays servable to
-- stages already pinned to it) and makes the new one current, atomically.
create function public.belehrung_register_video(
  p_training text,
  p_storage_path text,
  p_sha256 text,
  p_byte_size bigint,
  p_duration_seconds integer,
  p_subtitle_path text default null
)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_version integer;
begin
  if p_training not in ('sicherheit', 'folgebelehrung')
     or p_storage_path is null or btrim(p_storage_path) = ''
     or p_sha256 is null or p_sha256 !~ '^[0-9a-f]{64}$'
     or p_byte_size is null or p_byte_size <= 0
     or p_duration_seconds is null or p_duration_seconds <= 0 then
    raise exception 'invalid video registration' using errcode = 'P0004';
  end if;

  perform pg_advisory_xact_lock(hashtext('belehrung_register_video:' || p_training));

  select coalesce(max(v.version), 0) + 1 into v_version
  from public.belehrung_videos v where v.training = p_training;

  update public.belehrung_videos v
  set status = 'retired', retired_at = now()
  where v.training = p_training and v.status = 'released';

  insert into public.belehrung_videos (
    training, version, storage_path, subtitle_path, sha256, byte_size, duration_seconds
  )
  values (p_training, v_version, p_storage_path, p_subtitle_path, p_sha256, p_byte_size, p_duration_seconds);

  return v_version;
end;
$$;

revoke all on function public.belehrung_register_video(text, text, text, bigint, integer, text) from public;
revoke all on function public.belehrung_register_video(text, text, text, bigint, integer, text) from anon;
revoke all on function public.belehrung_register_video(text, text, text, bigint, integer, text) from authenticated;
grant execute on function public.belehrung_register_video(text, text, text, bigint, integer, text) to service_role;

-- ---------------------------------------------------------------------
-- 11) Sessions
-- ---------------------------------------------------------------------
-- Exchanges a valid invitation token for a session. Called by the token
-- route handler only. The raw token never reaches the database. Answers
-- 'created' | 'expired' | 'invalid'; a submitted cycle still gets a session
-- so the confirmation page stays reachable until the link expires.
create function public.belehrung_portal_open_session(
  p_token_hash text,
  p_session_hash text,
  p_session_ttl_seconds integer
)
returns table (outcome text, expires_at timestamptz)
language plpgsql
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_token_id uuid;
  v_token_expires timestamptz;
  v_inv_status text;
  v_session_expires timestamptz;
begin
  if p_token_hash is null or p_token_hash !~ '^[0-9a-f]{64}$'
     or p_session_hash is null or p_session_hash !~ '^[0-9a-f]{64}$'
     or p_session_ttl_seconds is null or p_session_ttl_seconds < 60 then
    outcome := 'invalid';
    return next;
    return;
  end if;

  select t.id, t.expires_at, i.status into v_token_id, v_token_expires, v_inv_status
  from public.belehrung_invitation_tokens t
  join public.belehrung_invitations i on i.id = t.invitation_id
  where t.token_hash = p_token_hash and t.state = 'active';

  if v_token_id is null or v_inv_status <> 'sent' then
    outcome := 'invalid';
    return next;
    return;
  end if;

  if v_token_expires <= now() then
    outcome := 'expired';
    return next;
    return;
  end if;

  v_session_expires := least(v_token_expires, now() + make_interval(secs => p_session_ttl_seconds));

  insert into public.belehrung_portal_sessions (session_hash, token_id, expires_at)
  values (p_session_hash, v_token_id, v_session_expires);

  -- Bounded: at most the 20 newest live sessions per link.
  update public.belehrung_portal_sessions s
  set revoked_at = now()
  where s.token_id = v_token_id
    and s.revoked_at is null
    and s.id not in (
      select s2.id from public.belehrung_portal_sessions s2
      where s2.token_id = v_token_id and s2.revoked_at is null
      order by s2.created_at desc, s2.id desc
      limit 20
    );

  outcome := 'created';
  expires_at := v_session_expires;
  return next;
end;
$$;

revoke all on function public.belehrung_portal_open_session(text, text, integer) from public;
revoke all on function public.belehrung_portal_open_session(text, text, integer) from anon;
revoke all on function public.belehrung_portal_open_session(text, text, integer) from authenticated;
grant execute on function public.belehrung_portal_open_session(text, text, integer) to service_role;

-- Explicit revocation of one session (e.g. a future "Abmelden").
create function public.belehrung_portal_revoke_session(p_session_hash text)
returns void
language sql
security definer
set search_path = ''
as $$
  update public.belehrung_portal_sessions s
  set revoked_at = now()
  where s.session_hash = p_session_hash and s.revoked_at is null;
$$;

revoke all on function public.belehrung_portal_revoke_session(text) from public;
revoke all on function public.belehrung_portal_revoke_session(text) from anon;
revoke all on function public.belehrung_portal_revoke_session(text) from authenticated;
grant execute on function public.belehrung_portal_revoke_session(text) to service_role;

-- The single choke point: a session is valid only while its session row is
-- live AND its invitation token is still active, unexpired, with a 'sent'
-- invitation. Everything an employee can reach goes through this.
create function public.internal_belehrung_resolve_session(p_session_hash text)
returns table (
  session_id uuid,
  cycle_id uuid,
  applicant_id uuid,
  cycle_status text,
  cycle_submitted_at timestamptz
)
language sql
stable
security definer
set search_path = ''
as $$
  select s.id, c.id, c.applicant_id, c.status, c.submitted_at
  from public.belehrung_portal_sessions s
  join public.belehrung_invitation_tokens t on t.id = s.token_id
  join public.belehrung_invitations i on i.id = t.invitation_id
  join public.belehrung_cycles c on c.id = i.cycle_id
  where p_session_hash is not null
    and s.session_hash = p_session_hash
    and s.revoked_at is null
    and s.expires_at > now()
    and t.state = 'active'
    and t.expires_at > now()
    and i.status = 'sent';
$$;

revoke all on function public.internal_belehrung_resolve_session(text) from public;
revoke all on function public.internal_belehrung_resolve_session(text) from anon;
revoke all on function public.internal_belehrung_resolve_session(text) from authenticated;
revoke all on function public.internal_belehrung_resolve_session(text) from service_role;

-- ---------------------------------------------------------------------
-- 12) Helpers
-- ---------------------------------------------------------------------
-- Whether the employee may enter the stage: the first is always open, the
-- second only once the first questionnaire is passed.
create function public.internal_belehrung_stage_unlocked(p_cycle_id uuid, p_stage text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select case p_stage
    when 'sicherheit' then true
    when 'folgebelehrung' then exists (
      select 1 from public.belehrung_cycle_stages s
      where s.cycle_id = p_cycle_id and s.stage = 'sicherheit' and s.passed_at is not null
    )
    else false
  end;
$$;

revoke all on function public.internal_belehrung_stage_unlocked(uuid, text) from public;
revoke all on function public.internal_belehrung_stage_unlocked(uuid, text) from anon;
revoke all on function public.internal_belehrung_stage_unlocked(uuid, text) from authenticated;
revoke all on function public.internal_belehrung_stage_unlocked(uuid, text) from service_role;

-- ---------------------------------------------------------------------
-- 13) belehrung_portal_get_state — landing page / stepper / review data
-- ---------------------------------------------------------------------
create function public.belehrung_portal_get_state(p_session_hash text)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  r record;
  v_first_name text;
  v_stages jsonb;
  v_can_submit boolean;
begin
  select * into r from public.internal_belehrung_resolve_session(p_session_hash);
  if not found then
    return jsonb_build_object('outcome', 'invalid_session');
  end if;

  select p.first_name into v_first_name
  from public.applicant_profiles p where p.applicant_id = r.applicant_id;

  select coalesce(jsonb_agg(x.stage_json order by x.ord), '[]'::jsonb) into v_stages
  from (
    select
      st.ord,
      jsonb_build_object(
        'stage', st.stage,
        'unlocked', public.internal_belehrung_stage_unlocked(r.cycle_id, st.stage),
        'available', (cs.cycle_id is not null)
                     or (exists (select 1 from public.belehrung_videos v where v.training = st.stage and v.status = 'released')
                         and exists (select 1 from public.belehrung_question_sets q where q.training = st.stage and q.status = 'released')),
        'video_started', cs.video_started_at is not null,
        'video_ended', cs.video_ended_at is not null,
        'passed', cs.passed_at is not null,
        'passed_at', cs.passed_at,
        'attempt_count', coalesce(cs.attempt_count, 0)
      ) as stage_json
    from (values (1, 'sicherheit'), (2, 'folgebelehrung')) as st(ord, stage)
    left join public.belehrung_cycle_stages cs on cs.cycle_id = r.cycle_id and cs.stage = st.stage
  ) x;

  v_can_submit := r.cycle_status <> 'submitted'
    and (select count(*) from public.belehrung_cycle_stages cs
         where cs.cycle_id = r.cycle_id and cs.passed_at is not null and cs.video_ended_at is not null) = 2;

  return jsonb_build_object(
    'outcome', 'ok',
    'first_name', v_first_name,
    'cycle_status', r.cycle_status,
    'submitted_at', r.cycle_submitted_at,
    'can_submit', v_can_submit,
    'stages', v_stages
  );
end;
$$;

revoke all on function public.belehrung_portal_get_state(text) from public;
revoke all on function public.belehrung_portal_get_state(text) from anon;
revoke all on function public.belehrung_portal_get_state(text) from authenticated;
grant execute on function public.belehrung_portal_get_state(text) to service_role;

-- ---------------------------------------------------------------------
-- 14) belehrung_portal_open_stage — enter a stage (pins the versions)
-- ---------------------------------------------------------------------
-- outcome: ok | invalid_session | locked | not_available | submitted
-- Returns the questions WITHOUT any correctness information.
create function public.belehrung_portal_open_stage(p_session_hash text, p_stage text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  r record;
  cs public.belehrung_cycle_stages;
  v_video public.belehrung_videos;
  v_questions jsonb;
begin
  if p_stage is null or p_stage not in ('sicherheit', 'folgebelehrung') then
    return jsonb_build_object('outcome', 'invalid_session');
  end if;

  select * into r from public.internal_belehrung_resolve_session(p_session_hash);
  if not found then
    return jsonb_build_object('outcome', 'invalid_session');
  end if;

  if r.cycle_status = 'submitted' then
    return jsonb_build_object('outcome', 'submitted');
  end if;

  if not public.internal_belehrung_stage_unlocked(r.cycle_id, p_stage) then
    return jsonb_build_object('outcome', 'locked');
  end if;

  -- Serialize with other writers of this cycle.
  perform 1 from public.belehrung_cycles c where c.id = r.cycle_id for update;

  select * into cs from public.belehrung_cycle_stages s where s.cycle_id = r.cycle_id and s.stage = p_stage;

  if not found then
    insert into public.belehrung_cycle_stages (cycle_id, stage, video_id, question_set_id)
    select r.cycle_id, p_stage, v.id, q.id
    from public.belehrung_videos v, public.belehrung_question_sets q
    where v.training = p_stage and v.status = 'released'
      and q.training = p_stage and q.status = 'released'
    returning * into cs;

    if not found then
      return jsonb_build_object('outcome', 'not_available');
    end if;
  end if;

  select * into v_video from public.belehrung_videos v where v.id = cs.video_id;

  select jsonb_agg(
           jsonb_build_object(
             'id', q.id,
             'position', q.position,
             'prompt', q.prompt,
             'options', (
               select jsonb_agg(jsonb_build_object('id', o.id, 'position', o.position, 'label', o.label)
                                order by o.position)
               from public.belehrung_options o where o.question_id = q.id
             )
           ) order by q.position)
  into v_questions
  from public.belehrung_questions q
  where q.set_id = cs.question_set_id;

  return jsonb_build_object(
    'outcome', 'ok',
    'stage', p_stage,
    'duration_seconds', v_video.duration_seconds,
    'has_subtitles', v_video.subtitle_path is not null,
    'video_started', cs.video_started_at is not null,
    'video_ended', cs.video_ended_at is not null,
    'passed', cs.passed_at is not null,
    'last_position_seconds', cs.last_position_seconds,
    'attempt_count', cs.attempt_count,
    'questions', coalesce(v_questions, '[]'::jsonb)
  );
end;
$$;

revoke all on function public.belehrung_portal_open_stage(text, text) from public;
revoke all on function public.belehrung_portal_open_stage(text, text) from anon;
revoke all on function public.belehrung_portal_open_stage(text, text) from authenticated;
grant execute on function public.belehrung_portal_open_stage(text, text) to service_role;

-- ---------------------------------------------------------------------
-- 15) belehrung_portal_video_access — storage paths for URL signing
-- ---------------------------------------------------------------------
-- outcome: ok | invalid_session | locked | not_available | submitted
-- Only for a stage the employee has already opened (pinned) and unlocked.
create function public.belehrung_portal_video_access(p_session_hash text, p_stage text)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  r record;
  v_video public.belehrung_videos;
begin
  select * into r from public.internal_belehrung_resolve_session(p_session_hash);
  if not found or p_stage is null or p_stage not in ('sicherheit', 'folgebelehrung') then
    return jsonb_build_object('outcome', 'invalid_session');
  end if;

  if r.cycle_status = 'submitted' then
    return jsonb_build_object('outcome', 'submitted');
  end if;

  if not public.internal_belehrung_stage_unlocked(r.cycle_id, p_stage) then
    return jsonb_build_object('outcome', 'locked');
  end if;

  select v.* into v_video
  from public.belehrung_cycle_stages cs
  join public.belehrung_videos v on v.id = cs.video_id
  where cs.cycle_id = r.cycle_id and cs.stage = p_stage;

  if not found then
    return jsonb_build_object('outcome', 'not_available');
  end if;

  return jsonb_build_object(
    'outcome', 'ok',
    'storage_path', v_video.storage_path,
    'subtitle_path', v_video.subtitle_path
  );
end;
$$;

revoke all on function public.belehrung_portal_video_access(text, text) from public;
revoke all on function public.belehrung_portal_video_access(text, text) from anon;
revoke all on function public.belehrung_portal_video_access(text, text) from authenticated;
grant execute on function public.belehrung_portal_video_access(text, text) to service_role;

-- ---------------------------------------------------------------------
-- 16) belehrung_portal_record_video_event — validated progress transitions
-- ---------------------------------------------------------------------
-- p_event: 'started' | 'position' | 'ended'.
--   started   first start: sets video_started_at; the first start of any
--             training moves the cycle invited -> in_progress (Noch offen).
--             Idempotent.
--   position  resume position only; needs a started video; clamped to the
--             video; throttled so a chatty client cannot flood the table.
--   ended     needs a started video; sets video_ended_at once. Nothing
--             else is demanded: fast-forwarding is allowed and the end
--             is never claimed to prove attention.
-- outcome: ok | invalid_session | locked | not_available | submitted |
--          invalid_transition | invalid_input
create function public.belehrung_portal_record_video_event(
  p_session_hash text,
  p_stage text,
  p_event text,
  p_position_seconds integer default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  r record;
  cs public.belehrung_cycle_stages;
  v_duration integer;
begin
  if p_stage is null or p_stage not in ('sicherheit', 'folgebelehrung')
     or p_event is null or p_event not in ('started', 'position', 'ended')
     or (p_position_seconds is not null and (p_position_seconds < 0 or p_position_seconds > 86400)) then
    return jsonb_build_object('outcome', 'invalid_input');
  end if;

  select * into r from public.internal_belehrung_resolve_session(p_session_hash);
  if not found then
    return jsonb_build_object('outcome', 'invalid_session');
  end if;

  if r.cycle_status = 'submitted' then
    return jsonb_build_object('outcome', 'submitted');
  end if;

  if not public.internal_belehrung_stage_unlocked(r.cycle_id, p_stage) then
    return jsonb_build_object('outcome', 'locked');
  end if;

  perform 1 from public.belehrung_cycles c where c.id = r.cycle_id for update;

  select s.* into cs from public.belehrung_cycle_stages s where s.cycle_id = r.cycle_id and s.stage = p_stage for update;
  if not found then
    return jsonb_build_object('outcome', 'not_available');
  end if;

  select v.duration_seconds into v_duration from public.belehrung_videos v where v.id = cs.video_id;

  if p_event = 'started' then
    if cs.video_started_at is null then
      update public.belehrung_cycle_stages s set video_started_at = now()
      where s.cycle_id = cs.cycle_id and s.stage = cs.stage;
    end if;
    update public.belehrung_cycles c set status = 'in_progress'
    where c.id = r.cycle_id and c.status = 'invited';

  elsif cs.video_started_at is null then
    return jsonb_build_object('outcome', 'invalid_transition');

  elsif p_event = 'position' then
    if p_position_seconds is null then
      return jsonb_build_object('outcome', 'invalid_input');
    end if;
    if cs.updated_at < now() - interval '5 seconds' then
      update public.belehrung_cycle_stages s
      set last_position_seconds = least(p_position_seconds, v_duration)
      where s.cycle_id = cs.cycle_id and s.stage = cs.stage;
    end if;

  else -- ended
    if cs.video_ended_at is null then
      update public.belehrung_cycle_stages s
      set video_ended_at = now(), last_position_seconds = 0
      where s.cycle_id = cs.cycle_id and s.stage = cs.stage;
    end if;
  end if;

  return jsonb_build_object('outcome', 'ok');
end;
$$;

revoke all on function public.belehrung_portal_record_video_event(text, text, text, integer) from public;
revoke all on function public.belehrung_portal_record_video_event(text, text, text, integer) from anon;
revoke all on function public.belehrung_portal_record_video_event(text, text, text, integer) from authenticated;
grant execute on function public.belehrung_portal_record_video_event(text, text, text, integer) to service_role;

-- ---------------------------------------------------------------------
-- 17) belehrung_portal_grade — server-side grading
-- ---------------------------------------------------------------------
-- p_answers: {"<question id>": ["<option id>", ...], ...} — one entry per
-- question, at least one option each. Passing needs EXACTLY the complete
-- set of correct options for every question; there is no partial score.
-- The selections exist only in this call: the function writes a counter
-- and, on a pass, passed_at / renewal_due_on — never the answers.
-- outcome: graded | invalid_session | locked | not_available | submitted |
--          video_required | invalid_input | incomplete
-- On 'graded' the result carries, per option, whether it is correct and
-- whether it was selected (the answer key is revealed only after an attempt).
create function public.belehrung_portal_grade(
  p_session_hash text,
  p_stage text,
  p_answers jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  r record;
  cs public.belehrung_cycle_stages;
  q record;
  v_selected uuid[];
  v_raw jsonb;
  v_elem jsonb;
  v_question_ids uuid[];
  v_all_correct boolean := true;
  v_result jsonb := '[]'::jsonb;
  v_q_correct boolean;
  v_interval integer;
  v_passed_at timestamptz;
begin
  if p_stage is null or p_stage not in ('sicherheit', 'folgebelehrung')
     or p_answers is null or jsonb_typeof(p_answers) <> 'object' then
    return jsonb_build_object('outcome', 'invalid_input');
  end if;

  select * into r from public.internal_belehrung_resolve_session(p_session_hash);
  if not found then
    return jsonb_build_object('outcome', 'invalid_session');
  end if;

  if r.cycle_status = 'submitted' then
    return jsonb_build_object('outcome', 'submitted');
  end if;

  if not public.internal_belehrung_stage_unlocked(r.cycle_id, p_stage) then
    return jsonb_build_object('outcome', 'locked');
  end if;

  perform 1 from public.belehrung_cycles c where c.id = r.cycle_id for update;

  select s.* into cs from public.belehrung_cycle_stages s where s.cycle_id = r.cycle_id and s.stage = p_stage for update;
  if not found then
    return jsonb_build_object('outcome', 'not_available');
  end if;

  -- The initial playback is required before a questionnaire submission.
  if cs.video_ended_at is null then
    return jsonb_build_object('outcome', 'video_required');
  end if;

  select array_agg(qq.id) into v_question_ids
  from public.belehrung_questions qq where qq.set_id = cs.question_set_id;

  -- Exactly the pinned set's questions, nothing else.
  if (select count(*) from jsonb_object_keys(p_answers)) <> coalesce(array_length(v_question_ids, 1), 0) then
    return jsonb_build_object('outcome', 'invalid_input');
  end if;

  for q in
    select qq.id, qq.position from public.belehrung_questions qq
    where qq.set_id = cs.question_set_id order by qq.position
  loop
    v_raw := p_answers -> q.id::text;
    if v_raw is null or jsonb_typeof(v_raw) <> 'array' then
      return jsonb_build_object('outcome', 'invalid_input');
    end if;
    if jsonb_array_length(v_raw) = 0 then
      return jsonb_build_object('outcome', 'incomplete');
    end if;
    if jsonb_array_length(v_raw) > 20 then
      return jsonb_build_object('outcome', 'invalid_input');
    end if;
    v_selected := '{}';
    for v_elem in select * from jsonb_array_elements(v_raw) loop
      if jsonb_typeof(v_elem) <> 'string'
         or (v_elem #>> '{}') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
         or not exists (
           select 1 from public.belehrung_options o
           where o.question_id = q.id and o.id = (v_elem #>> '{}')::uuid
         ) then
        return jsonb_build_object('outcome', 'invalid_input');
      end if;
      v_selected := v_selected || (v_elem #>> '{}')::uuid;
    end loop;

    v_q_correct := not exists (
      select 1 from public.belehrung_options o
      where o.question_id = q.id and o.is_correct <> (o.id = any (v_selected))
    );
    v_all_correct := v_all_correct and v_q_correct;

    v_result := v_result || jsonb_build_array(jsonb_build_object(
      'question_id', q.id,
      'correct', v_q_correct,
      'options', (
        select jsonb_agg(jsonb_build_object(
                 'option_id', o.id,
                 'is_correct', o.is_correct,
                 'selected', o.id = any (v_selected)
               ) order by o.position)
        from public.belehrung_options o where o.question_id = q.id
      )
    ));
  end loop;

  update public.belehrung_cycle_stages s
  set attempt_count = s.attempt_count + 1, last_attempt_at = now()
  where s.cycle_id = cs.cycle_id and s.stage = cs.stage;

  if v_all_correct and cs.passed_at is null then
    select st.renewal_interval_months into v_interval from public.belehrung_settings st;
    v_passed_at := now();

    update public.belehrung_cycle_stages s
    set passed_at = v_passed_at,
        renewal_due_on = ((v_passed_at at time zone 'Europe/Berlin')::date + make_interval(months => v_interval))::date
    where s.cycle_id = cs.cycle_id and s.stage = cs.stage;

    update public.belehrung_cycles c
    set folgebelehrung_completed_at = case when p_stage = 'folgebelehrung' then v_passed_at else c.folgebelehrung_completed_at end,
        sicherheitsbelehrung_completed_at = case when p_stage = 'sicherheit' then v_passed_at else c.sicherheitsbelehrung_completed_at end,
        status = case when c.status = 'invited' then 'in_progress' else c.status end
    where c.id = r.cycle_id;
  end if;

  return jsonb_build_object(
    'outcome', 'graded',
    'passed', v_all_correct,
    'questions', v_result
  );
end;
$$;

revoke all on function public.belehrung_portal_grade(text, text, jsonb) from public;
revoke all on function public.belehrung_portal_grade(text, text, jsonb) from anon;
revoke all on function public.belehrung_portal_grade(text, text, jsonb) from authenticated;
grant execute on function public.belehrung_portal_grade(text, text, jsonb) to service_role;

-- ---------------------------------------------------------------------
-- 18) belehrung_portal_submit — final, idempotent submission
-- ---------------------------------------------------------------------
-- The confirmation (checkbox) is validated here too, not only in the app.
-- A repeated or concurrent submit returns the existing submission and
-- creates nothing (cycle row lock + unique(cycle_id)).
-- outcome: submitted | already_submitted | invalid_session | not_confirmed |
--          incomplete | invalid_input
create function public.belehrung_portal_submit(
  p_session_hash text,
  p_confirmed boolean,
  p_confirmation_text_version text,
  p_confirmation_text text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  r record;
  v_sich public.belehrung_cycle_stages;
  v_folge public.belehrung_cycle_stages;
  v_submitted_at timestamptz;
  v_existing timestamptz;
begin
  select * into r from public.internal_belehrung_resolve_session(p_session_hash);
  if not found then
    return jsonb_build_object('outcome', 'invalid_session');
  end if;

  if p_confirmation_text_version is null or btrim(p_confirmation_text_version) = ''
     or p_confirmation_text is null or btrim(p_confirmation_text) = '' then
    return jsonb_build_object('outcome', 'invalid_input');
  end if;

  perform 1 from public.belehrung_cycles c where c.id = r.cycle_id for update;

  select sub.submitted_at into v_existing from public.belehrung_submissions sub where sub.cycle_id = r.cycle_id;
  if found then
    return jsonb_build_object('outcome', 'already_submitted', 'submitted_at', v_existing);
  end if;

  if p_confirmed is distinct from true then
    return jsonb_build_object('outcome', 'not_confirmed');
  end if;

  select * into v_sich from public.belehrung_cycle_stages s where s.cycle_id = r.cycle_id and s.stage = 'sicherheit';
  select * into v_folge from public.belehrung_cycle_stages s where s.cycle_id = r.cycle_id and s.stage = 'folgebelehrung';

  if v_sich.passed_at is null or v_sich.video_ended_at is null
     or v_folge.passed_at is null or v_folge.video_ended_at is null then
    return jsonb_build_object('outcome', 'incomplete');
  end if;

  v_submitted_at := now();

  insert into public.belehrung_submissions (
    cycle_id, applicant_id, submitted_at, confirmation_text_version, confirmation_text,
    sicherheit_video_id, sicherheit_question_set_id, sicherheit_video_ended_at,
    sicherheit_passed_at, sicherheit_renewal_due_on,
    folgebelehrung_video_id, folgebelehrung_question_set_id, folgebelehrung_video_ended_at,
    folgebelehrung_passed_at, folgebelehrung_renewal_due_on
  )
  values (
    r.cycle_id, r.applicant_id, v_submitted_at, btrim(p_confirmation_text_version), p_confirmation_text,
    v_sich.video_id, v_sich.question_set_id, v_sich.video_ended_at,
    v_sich.passed_at, v_sich.renewal_due_on,
    v_folge.video_id, v_folge.question_set_id, v_folge.video_ended_at,
    v_folge.passed_at, v_folge.renewal_due_on
  );

  -- B1 keeps a single next_renewal_due_on per cycle: the earlier of the two
  -- per-training dates. The per-training dates live on the submission.
  update public.belehrung_cycles c
  set status = 'submitted',
      submitted_at = v_submitted_at,
      next_renewal_due_on = least(v_sich.renewal_due_on, v_folge.renewal_due_on)
  where c.id = r.cycle_id;

  return jsonb_build_object('outcome', 'submitted', 'submitted_at', v_submitted_at);
end;
$$;

revoke all on function public.belehrung_portal_submit(text, boolean, text, text) from public;
revoke all on function public.belehrung_portal_submit(text, boolean, text, text) from anon;
revoke all on function public.belehrung_portal_submit(text, boolean, text, text) from authenticated;
grant execute on function public.belehrung_portal_submit(text, boolean, text, text) to service_role;

-- ---------------------------------------------------------------------
-- 19) office_get_belehrung_progress — read-only completion record
-- ---------------------------------------------------------------------
-- Branch-scoped like the B1 detail. Timestamps and version numbers only.
create function public.office_get_belehrung_progress(
  p_applicant_id uuid,
  p_office_branch public.branch_enum default null
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_cycle_id uuid;
  v_status text;
  v_submitted_at timestamptz;
  v_stages jsonb;
  v_sub jsonb;
begin
  if p_office_branch is null or p_applicant_id is null then
    raise exception 'office branch and applicant id are required' using errcode = 'P0004';
  end if;

  if not exists (
    select 1 from public.internal_belehrung_confirmed_exports(p_office_branch) e
    where e.applicant_id = p_applicant_id
  ) then
    raise exception 'belehrung employee not found' using errcode = 'P0002';
  end if;

  select cc.cycle_id, cc.status, cc.submitted_at into v_cycle_id, v_status, v_submitted_at
  from public.internal_belehrung_current_cycles() cc where cc.applicant_id = p_applicant_id;

  if v_cycle_id is null then
    return jsonb_build_object('cycle_status', null, 'stages', '[]'::jsonb, 'submission', null);
  end if;

  select coalesce(jsonb_agg(jsonb_build_object(
           'stage', cs.stage,
           'video_version', v.version,
           'question_set_version', q.version,
           'video_started_at', cs.video_started_at,
           'video_ended_at', cs.video_ended_at,
           'passed_at', cs.passed_at,
           'attempt_count', cs.attempt_count,
           'renewal_due_on', cs.renewal_due_on
         ) order by cs.stage desc), '[]'::jsonb)
  into v_stages
  from public.belehrung_cycle_stages cs
  join public.belehrung_videos v on v.id = cs.video_id
  join public.belehrung_question_sets q on q.id = cs.question_set_id
  where cs.cycle_id = v_cycle_id;

  select jsonb_build_object(
           'submitted_at', sub.submitted_at,
           'confirmation_text_version', sub.confirmation_text_version
         )
  into v_sub
  from public.belehrung_submissions sub where sub.cycle_id = v_cycle_id;

  return jsonb_build_object(
    'cycle_status', v_status,
    'submitted_at', v_submitted_at,
    'stages', v_stages,
    'submission', v_sub
  );
end;
$$;

revoke all on function public.office_get_belehrung_progress(uuid, public.branch_enum) from public;
revoke all on function public.office_get_belehrung_progress(uuid, public.branch_enum) from anon;
revoke all on function public.office_get_belehrung_progress(uuid, public.branch_enum) from authenticated;
grant execute on function public.office_get_belehrung_progress(uuid, public.branch_enum) to service_role;

-- ---------------------------------------------------------------------
-- 20) Seed: the two released questionnaires (version 1)
-- ---------------------------------------------------------------------
-- Each option is [label, is_correct]. Sets are inserted as drafts and then
-- released, which runs the completeness check above.
do $seed$
declare
  c jsonb;
  q jsonb;
  o jsonb;
  v_set uuid;
  v_q uuid;
  qi integer;
  oi integer;
begin
  for c in select * from jsonb_array_elements($json$[
    {"training": "sicherheit", "questions": [
      {"prompt": "Was meldest du sofort?", "options": [
        ["Beinaheunfälle, bei denen gerade noch alles gut gegangen ist.", true],
        ["Wegeunfälle auf dem Weg zur Arbeit oder nach Hause.", true],
        ["Nur Unfälle, bei denen jemand zum Arzt muss.", false]]},
      {"prompt": "Was bedeutet ein blaues, rundes Sicherheitszeichen?", "options": [
        ["Hier droht eine Gefahr.", false],
        ["Es zeigt, was du tun oder tragen musst.", true],
        ["Hier findest du Brandschutz-Ausrüstung.", false]]},
      {"prompt": "Du wählst den Notruf 112. Was sagst du klar und ruhig?", "options": [
        ["Wo es passiert ist.", true],
        ["Was passiert ist und wie viele Verletzte es gibt.", true],
        ["Deine Personalnummer bei Power People.", false]]},
      {"prompt": "Was ist im Umgang mit Chemikalien richtig?", "options": [
        ["Gesundheitsgefährdende Flüssigkeiten darfst du in Getränkeflaschen umfüllen, wenn du sie beschriftest.", false],
        ["Vor der Benutzung liest du die Gefahrenpiktogramme.", true],
        ["Beim Abfüllen von Säuren und Laugen trägst du die vorgeschriebene Schutzausrüstung.", true]]},
      {"prompt": "Beim Kunden hat dich niemand eingewiesen. Was tust du?", "options": [
        ["Du fängst an und schaust dir die Abläufe bei Kollegen ab.", false],
        ["Du fragst nach oder meldest dich bei deinem Ansprechpartner bei Power People.", true],
        ["Nichts, denn die Grundunterweisung ersetzt die Einweisung vor Ort.", false]]}
    ]},
    {"training": "folgebelehrung", "questions": [
      {"prompt": "Welche Lebensmittel nennt die Belehrung als besonders empfindlich?", "options": [
        ["Speiseeis.", true],
        ["Kartoffelsalate und Mayonnaisen.", true],
        ["Vollständig durchgebackenes Brot ohne Füllung.", false]]},
      {"prompt": "Welche Hygieneregeln gelten?", "options": [
        ["Du wäschst die Hände vor jedem Arbeitsgang mit Seife unter fließendem Wasser.", true],
        ["Fingerringe darfst du anbehalten, wenn du Handschuhe trägst.", false],
        ["Kleine, saubere Wunden an Händen und Armen deckst du mit einem wasserundurchlässigen Pflaster ab.", true]]},
      {"prompt": "Du fühlst dich gesund, aber in deiner Stuhlprobe werden Salmonellen nachgewiesen. Was gilt?", "options": [
        ["Du darfst weiterarbeiten, solange du keine Beschwerden hast.", false],
        ["Das Tätigkeitsverbot gilt trotzdem.", true],
        ["Du darfst weiterarbeiten, wenn du Handschuhe trägst.", false]]},
      {"prompt": "Ab wann ist Durchfall laut Belehrung ein Warnzeichen?", "options": [
        ["Bei mehr als zwei dünnflüssigen Stühlen am Tag.", true],
        ["Erst wenn zusätzlich Fieber auftritt.", false],
        ["Erst wenn er länger als eine Woche anhält.", false]]},
      {"prompt": "Du bemerkst solche Krankheitszeichen bei dir. Was tust du?", "options": [
        ["Du gehst zum Hausarzt oder Betriebsarzt und sagst, dass du in einem Lebensmittelbetrieb arbeitest.", true],
        ["Du informierst sofort deinen Vorgesetzten im Einsatzbetrieb und deinen Ansprechpartner bei Power People.", true],
        ["Du arbeitest bis Schichtende weiter und trägst dabei Handschuhe.", false]]}
    ]}
  ]$json$::jsonb) loop
    insert into public.belehrung_question_sets (training, version)
    values (c ->> 'training', 1)
    returning id into v_set;

    qi := 0;
    for q in select * from jsonb_array_elements(c -> 'questions') loop
      qi := qi + 1;
      insert into public.belehrung_questions (set_id, position, prompt)
      values (v_set, qi, q ->> 'prompt')
      returning id into v_q;

      oi := 0;
      for o in select * from jsonb_array_elements(q -> 'options') loop
        oi := oi + 1;
        insert into public.belehrung_options (question_id, position, label, is_correct)
        values (v_q, oi, o ->> 0, (o ->> 1)::boolean);
      end loop;
    end loop;

    update public.belehrung_question_sets
    set status = 'released', released_at = now()
    where id = v_set;
  end loop;
end
$seed$;
