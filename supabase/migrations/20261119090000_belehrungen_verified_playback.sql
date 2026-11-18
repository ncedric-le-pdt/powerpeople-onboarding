-- BEL-P1 (review follow-up): server-validated video progress.
-- Additive on top of 20261118090000 (and B1-B3); no earlier file is edited.
--
-- Problem. belehrung_portal_record_video_event accepted an 'ended' event from
-- the client after any 'started' event, so a client could seek straight to
-- the end (or call the endpoint directly) and unlock the questions.
--
-- Design. The database keeps a verified FRONTIER per stage: the furthest
-- position reached by credible continuous playback.
--   * The client reports its position (events 'started', 'position', 'ended').
--     The server accepts a report only if at least 4 seconds passed since the
--     previous accepted report (more frequent reports are ignored, not
--     credited), and measures the time between the two reports itself with
--     its own clock.
--   * The frontier advances only when ALL of these hold:
--       - the new position is ahead of the previous reported position;
--       - the previous reported position is at or just behind the frontier
--         (3 s tolerance): playback continued from the verified point, it did
--         not start somewhere else after a forward seek;
--       - the advance is physically possible: at most 2x the elapsed time
--         (capped at 60 s, so idle time cannot be banked) plus 1 s for
--         rounding. 2x is the fastest speed the native player offers.
--   * Seeking backwards, pausing, replaying and resuming later (also from
--     another browser session of the same link) are all allowed and never
--     lose credit; they simply do not advance the frontier. A forward seek
--     moves the reported position but credits nothing, and playback that
--     continues from the seek target is not credited either until the
--     employee returns to the verified point.
--   * 'ended' is accepted only when the frontier covers at least 90 % of the
--     video duration (ceil). Otherwise the answer is 'playback_incomplete'
--     and nothing is revealed. The total credited time is bounded by 2x the
--     wall-clock time since playback began, so substantially complete playback
--     costs at least about 45 % of the video length in real time, with no way
--     around it other than waiting.
--   * The resume position handed back to the player never lies beyond the
--     frontier, so a resumed session continues where credit continues.
-- A stage whose video_ended_at is already set (every stage that ended before
-- this migration) keeps it; nothing is re-verified retroactively.
--
-- What this is not: proof of attention (the browser cannot be inspected). It
-- proves that the time on the clock was spent between the reported positions.

alter table public.belehrung_cycle_stages
  add column verified_position_seconds integer not null default 0
    check (verified_position_seconds >= 0),
  -- Last accepted client report: where the player was and when the server
  -- heard it. NULL until playback started.
  add column progress_position_seconds integer
    check (progress_position_seconds is null or progress_position_seconds >= 0),
  add column progress_reported_at timestamptz;

-- ---------------------------------------------------------------------
-- belehrung_portal_record_video_event
-- ---------------------------------------------------------------------
-- p_event: 'started' | 'position' | 'ended'. p_position_seconds is the
-- player's current time (whole seconds).
--   started   first start: sets video_started_at, moves the cycle
--             invited -> in_progress, and records the first reported position
--             without crediting anything. Idempotent.
--   position  a progress report (see above); needs a started video and a
--             position.
--   ended     applies the same progress step with the final position, then
--             requires the frontier to cover 90 % of the duration.
-- outcome: ok | invalid_session | locked | not_available | submitted |
--          invalid_transition | invalid_input | playback_incomplete
create or replace function public.belehrung_portal_record_video_event(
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
  v_pos integer;
  v_elapsed numeric;
  v_delta integer;
  v_frontier integer;
  v_required integer;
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
  v_pos := least(coalesce(p_position_seconds, 0), v_duration);
  v_frontier := cs.verified_position_seconds;

  if p_event = 'started' then
    if cs.video_started_at is null then
      update public.belehrung_cycle_stages s set video_started_at = now()
      where s.cycle_id = cs.cycle_id and s.stage = cs.stage;
    end if;
    if cs.progress_reported_at is null then
      -- First report: where playback begins. Nothing is credited.
      update public.belehrung_cycle_stages s
      set progress_position_seconds = v_pos, progress_reported_at = now()
      where s.cycle_id = cs.cycle_id and s.stage = cs.stage;
    end if;
    update public.belehrung_cycles c set status = 'in_progress'
    where c.id = r.cycle_id and c.status = 'invited';
    return jsonb_build_object('outcome', 'ok');
  end if;

  if cs.video_started_at is null then
    return jsonb_build_object('outcome', 'invalid_transition');
  end if;

  if p_event = 'position' and p_position_seconds is null then
    return jsonb_build_object('outcome', 'invalid_input');
  end if;

  -- Progress step (for 'position' and for 'ended' with a position).
  if p_position_seconds is not null then
    if cs.progress_reported_at is null then
      -- A stage that started before progress tracking existed: begin here.
      update public.belehrung_cycle_stages s
      set progress_position_seconds = v_pos, progress_reported_at = now()
      where s.cycle_id = cs.cycle_id and s.stage = cs.stage;
    elsif now() - cs.progress_reported_at >= interval '4 seconds' then
      v_elapsed := least(extract(epoch from (now() - cs.progress_reported_at)), 60);
      v_delta := v_pos - cs.progress_position_seconds;
      if v_delta > 0
         and v_delta <= v_elapsed * 2 + 1
         and cs.progress_position_seconds <= v_frontier + 3 then
        v_frontier := greatest(v_frontier, v_pos);
      end if;
      update public.belehrung_cycle_stages s
      set verified_position_seconds = v_frontier,
          progress_position_seconds = v_pos,
          progress_reported_at = now(),
          -- The resume point never lies beyond what has been verified.
          last_position_seconds = least(v_pos, v_frontier)
      where s.cycle_id = cs.cycle_id and s.stage = cs.stage;
    end if;
  end if;

  if p_event = 'ended' then
    if cs.video_ended_at is not null then
      return jsonb_build_object('outcome', 'ok');
    end if;
    v_required := ceil(v_duration * 0.9);
    if v_frontier < v_required then
      return jsonb_build_object('outcome', 'playback_incomplete');
    end if;
    update public.belehrung_cycle_stages s
    set video_ended_at = now(), last_position_seconds = 0
    where s.cycle_id = cs.cycle_id and s.stage = cs.stage;
  end if;

  return jsonb_build_object('outcome', 'ok');
end;
$$;
