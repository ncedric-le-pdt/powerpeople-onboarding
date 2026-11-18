-- BEL-P1: three-question, single-choice questionnaires (version 2) and a
-- repeatable, reviewed release mechanism for questionnaire content.
-- Additive on top of B1 20261102090000, B2 20261103090000 and B3 20261104090000
-- (those files are never edited: they are already applied in production).
--
-- What changes
--   1. belehrung_question_sets gets a `format` and a `content_sha256`.
--        legacy_five_multi  the B3 version-1 sets: exactly five questions,
--                           at least two options and one or more correct
--                           answers each. Kept readable and gradable so a
--                           stage that pinned one keeps working.
--        single_choice_3    the new sets: exactly three questions, each with
--                           exactly three options (A/B/C) and exactly ONE
--                           correct answer.
--      The release guard now checks the rules of the set's own format.
--      Format and content hash are immutable once a set leaves 'draft'.
--   2. The answer key and the questions are no longer part of a stage's
--      initial payload unless playback has already reached the end
--      (belehrung_cycle_stages.video_ended_at). The questions of a stage whose
--      video has not ended are returned by NO RPC:
--        belehrung_portal_open_stage       questions only after the end
--        belehrung_portal_get_questions    new; 'video_required' before it
--      The answer key is never revealed: belehrung_portal_grade returns only
--      the correctness of the submitted selection of each question and the
--      overall result.
--   3. belehrung_portal_grade: a single_choice_3 stage needs exactly one
--      selected option per question; a missing question is 'incomplete'.
--   4. belehrung_release_question_set: the operator RPC that releases a new
--      questionnaire version atomically (validate, retire the current set,
--      insert, release) and is idempotent by content hash. Same pattern as
--      belehrung_register_video. service_role only.
--   5. Version 2 of both questionnaires is released by this migration through
--      that RPC. The reviewed source of the same content is
--      content/belehrungen/question-sets/*.v2.json (checked against this file
--      and against the database by the tests).
--
-- Preserved
--   * Version 1 sets are retired, never deleted or edited. A stage that pinned
--     version 1 (video and question set are pinned when the stage is first
--     opened) keeps being graded against version 1; belehrung_submissions keep
--     the ids of the exact sets they were graded on (RESTRICT foreign keys).
--   * Nothing here touches belehrung_settings, live sending, invitations,
--     zvoove or any grant on the answer-key tables.

-- ---------------------------------------------------------------------
-- 1) Format and content hash
-- ---------------------------------------------------------------------
alter table public.belehrung_question_sets
  add column format text not null default 'legacy_five_multi'
    check (format in ('legacy_five_multi', 'single_choice_3')),
  add column content_sha256 text
    check (content_sha256 is null or content_sha256 ~ '^[0-9a-f]{64}$');

-- The same content can exist only once per training.
create unique index belehrung_question_sets_content_key
  on public.belehrung_question_sets (training, content_sha256)
  where content_sha256 is not null;

-- ---------------------------------------------------------------------
-- 2) Release guard: format-aware completeness, immutable format/hash
-- ---------------------------------------------------------------------
create or replace function public.internal_belehrung_set_status_guard()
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

  if old.status <> 'draft'
     and (new.format is distinct from old.format or new.content_sha256 is distinct from old.content_sha256) then
    raise exception 'released questionnaire content is immutable' using errcode = 'P0006';
  end if;

  if old.status = 'draft' and new.status = 'released' then
    if new.format = 'single_choice_3' then
      if (select count(*) from public.belehrung_questions q where q.set_id = new.id) <> 3
         or exists (
           select 1 from public.belehrung_questions q
           where q.set_id = new.id
             and (q.position not between 1 and 3
               or (select count(*) from public.belehrung_options o where o.question_id = q.id) <> 3
               or exists (select 1 from public.belehrung_options o where o.question_id = q.id and o.position not between 1 and 3)
               or (select count(*) from public.belehrung_options o where o.question_id = q.id and o.is_correct) <> 1)
         ) then
        raise exception 'a single-choice questionnaire needs three questions with exactly three options and one correct answer each'
          using errcode = 'P0006';
      end if;
    else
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

-- ---------------------------------------------------------------------
-- 3) Question payload helper (never carries correctness)
-- ---------------------------------------------------------------------
create function public.internal_belehrung_stage_questions(p_set_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(jsonb_agg(
           jsonb_build_object(
             'id', q.id,
             'position', q.position,
             'prompt', q.prompt,
             'options', (
               select jsonb_agg(jsonb_build_object('id', o.id, 'position', o.position, 'label', o.label)
                                order by o.position)
               from public.belehrung_options o where o.question_id = q.id
             )
           ) order by q.position), '[]'::jsonb)
  from public.belehrung_questions q
  where q.set_id = p_set_id;
$$;

revoke all on function public.internal_belehrung_stage_questions(uuid) from public;
revoke all on function public.internal_belehrung_stage_questions(uuid) from anon;
revoke all on function public.internal_belehrung_stage_questions(uuid) from authenticated;
revoke all on function public.internal_belehrung_stage_questions(uuid) from service_role;

-- ---------------------------------------------------------------------
-- 4) belehrung_portal_open_stage: questions only after playback ended
-- ---------------------------------------------------------------------
-- Body as in 20261104090000 except: the question list is empty until the
-- pinned video has reached the end, and the pinned set's format is returned.
create or replace function public.belehrung_portal_open_stage(p_session_hash text, p_stage text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  r record;
  cs public.belehrung_cycle_stages;
  v_video public.belehrung_videos;
  v_format text;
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
  select s.format into v_format from public.belehrung_question_sets s where s.id = cs.question_set_id;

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
    'question_format', v_format,
    'questions', case
      when cs.video_ended_at is null then '[]'::jsonb
      else public.internal_belehrung_stage_questions(cs.question_set_id)
    end
  );
end;
$$;

-- ---------------------------------------------------------------------
-- 5) belehrung_portal_get_questions — the post-playback reveal
-- ---------------------------------------------------------------------
-- outcome: ok | invalid_session | locked | not_available | submitted |
--          video_required
-- Reads the questions of the set this stage pinned. Refused until the
-- stage's playback has been recorded as ended by the database.
create function public.belehrung_portal_get_questions(p_session_hash text, p_stage text)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  r record;
  cs public.belehrung_cycle_stages;
  v_format text;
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

  select * into cs from public.belehrung_cycle_stages s where s.cycle_id = r.cycle_id and s.stage = p_stage;
  if not found then
    return jsonb_build_object('outcome', 'not_available');
  end if;

  if cs.video_ended_at is null then
    return jsonb_build_object('outcome', 'video_required');
  end if;

  select s.format into v_format from public.belehrung_question_sets s where s.id = cs.question_set_id;

  return jsonb_build_object(
    'outcome', 'ok',
    'question_format', v_format,
    'questions', public.internal_belehrung_stage_questions(cs.question_set_id)
  );
end;
$$;

revoke all on function public.belehrung_portal_get_questions(text, text) from public;
revoke all on function public.belehrung_portal_get_questions(text, text) from anon;
revoke all on function public.belehrung_portal_get_questions(text, text) from authenticated;
grant execute on function public.belehrung_portal_get_questions(text, text) to service_role;

-- ---------------------------------------------------------------------
-- 6) belehrung_portal_grade: single-choice rule, 'incomplete' for gaps
-- ---------------------------------------------------------------------
-- Body as in 20261104090000 except:
--   * a question that is missing from p_answers (fewer entries than the
--     pinned set has questions) is 'incomplete', more entries are
--     'invalid_input';
--   * for a single_choice_3 set every question needs exactly one option;
--   * the response no longer reveals the answer key: per question it carries
--     only whether the submitted selection was correct and the selection
--     itself, plus the overall result. The right option of a wrongly answered
--     question is never disclosed.
-- Selections still exist only inside the call; only the attempt counter and,
-- on a pass, passed_at / renewal_due_on are written.
create or replace function public.belehrung_portal_grade(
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
  v_expected integer;
  v_keys integer;
  v_format text;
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

  select s.format into v_format from public.belehrung_question_sets s where s.id = cs.question_set_id;

  select array_agg(qq.id) into v_question_ids
  from public.belehrung_questions qq where qq.set_id = cs.question_set_id;
  v_expected := coalesce(array_length(v_question_ids, 1), 0);

  select count(*) into v_keys from jsonb_object_keys(p_answers);
  if v_keys > v_expected then
    return jsonb_build_object('outcome', 'invalid_input');
  end if;

  for q in
    select qq.id, qq.position from public.belehrung_questions qq
    where qq.set_id = cs.question_set_id order by qq.position
  loop
    v_raw := p_answers -> q.id::text;
    if v_raw is null then
      -- Fewer entries than questions: a gap. Same count: an unknown id.
      return jsonb_build_object('outcome', case when v_keys < v_expected then 'incomplete' else 'invalid_input' end);
    end if;
    if jsonb_typeof(v_raw) <> 'array' then
      return jsonb_build_object('outcome', 'invalid_input');
    end if;
    if jsonb_array_length(v_raw) = 0 then
      return jsonb_build_object('outcome', 'incomplete');
    end if;
    if jsonb_array_length(v_raw) > 20
       or (v_format = 'single_choice_3' and jsonb_array_length(v_raw) <> 1) then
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

    -- Only the correctness of what the employee selected is returned (and
    -- the selection itself, which the caller already knows). Which option is
    -- the right one is never part of the response.
    v_result := v_result || jsonb_build_array(jsonb_build_object(
      'question_id', q.id,
      'correct', v_q_correct,
      'selected', to_jsonb(v_selected)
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

-- ---------------------------------------------------------------------
-- 7) belehrung_release_question_set — operator RPC, atomic and idempotent
-- ---------------------------------------------------------------------
-- p_questions: [{"prompt": "...", "options": [{"label": "...", "correct": bool}, x3]}, x3]
-- Only the single_choice_3 format can be released; legacy sets exist only as
-- history. Validation, retiring the current set, inserting and releasing run
-- in one transaction: any failure leaves the current set untouched.
--   outcome 'released'   a new version is now the current one
--   outcome 'unchanged'  this exact version with this exact content exists
-- Errors: P0004 invalid content, P0007 the version or the content already
-- exists with different content / under another version, P0008 the version is
-- not newer than every existing version of the training.
-- The content hash covers the format and the questions (not training or
-- version), so the same text cannot be released twice for one training.
create function public.belehrung_release_question_set(
  p_training text,
  p_version integer,
  p_format text,
  p_questions jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_hash text;
  v_existing public.belehrung_question_sets;
  v_max integer;
  v_set uuid;
  v_q uuid;
  q jsonb;
  o jsonb;
  qi integer := 0;
  oi integer;
begin
  if p_training is null or p_training not in ('sicherheit', 'folgebelehrung')
     or p_version is null or p_version < 1
     or p_format is distinct from 'single_choice_3'
     or p_questions is null or jsonb_typeof(p_questions) <> 'array'
     or jsonb_array_length(p_questions) <> 3 then
    raise exception 'invalid questionnaire release' using errcode = 'P0004';
  end if;

  for q in select * from jsonb_array_elements(p_questions) loop
    if jsonb_typeof(q) <> 'object'
       or jsonb_typeof(q -> 'prompt') <> 'string' or btrim(q ->> 'prompt') = ''
       or jsonb_typeof(q -> 'options') <> 'array' or jsonb_array_length(q -> 'options') <> 3 then
      raise exception 'invalid questionnaire release' using errcode = 'P0004';
    end if;
    oi := 0;
    for o in select * from jsonb_array_elements(q -> 'options') loop
      if jsonb_typeof(o) <> 'object'
         or jsonb_typeof(o -> 'label') <> 'string' or btrim(o ->> 'label') = ''
         or jsonb_typeof(o -> 'correct') <> 'boolean' then
        raise exception 'invalid questionnaire release' using errcode = 'P0004';
      end if;
      if (o ->> 'correct')::boolean then oi := oi + 1; end if;
    end loop;
    if oi <> 1 then
      raise exception 'invalid questionnaire release' using errcode = 'P0004';
    end if;
  end loop;

  v_hash := encode(
    sha256(convert_to(jsonb_build_object('format', p_format, 'questions', p_questions)::text, 'UTF8')),
    'hex'
  );

  perform pg_advisory_xact_lock(hashtext('belehrung_release_question_set:' || p_training));

  select * into v_existing from public.belehrung_question_sets s
  where s.training = p_training and s.version = p_version;
  if found then
    if v_existing.content_sha256 = v_hash then
      return jsonb_build_object('outcome', 'unchanged', 'version', p_version, 'status', v_existing.status);
    end if;
    raise exception 'this questionnaire version already exists with different content' using errcode = 'P0007';
  end if;

  if exists (select 1 from public.belehrung_question_sets s where s.training = p_training and s.content_sha256 = v_hash) then
    raise exception 'this questionnaire content already exists under another version' using errcode = 'P0007';
  end if;

  select coalesce(max(s.version), 0) into v_max from public.belehrung_question_sets s where s.training = p_training;
  if p_version <= v_max then
    raise exception 'the questionnaire version must be newer than every existing version' using errcode = 'P0008';
  end if;

  update public.belehrung_question_sets s
  set status = 'retired', retired_at = now()
  where s.training = p_training and s.status = 'released';

  insert into public.belehrung_question_sets (training, version, format, content_sha256)
  values (p_training, p_version, p_format, v_hash)
  returning id into v_set;

  for q in select * from jsonb_array_elements(p_questions) loop
    qi := qi + 1;
    insert into public.belehrung_questions (set_id, position, prompt)
    values (v_set, qi, q ->> 'prompt')
    returning id into v_q;

    oi := 0;
    for o in select * from jsonb_array_elements(q -> 'options') loop
      oi := oi + 1;
      insert into public.belehrung_options (question_id, position, label, is_correct)
      values (v_q, oi, o ->> 'label', (o ->> 'correct')::boolean);
    end loop;
  end loop;

  -- Runs the release guard (three questions, three options, one correct each).
  update public.belehrung_question_sets s
  set status = 'released', released_at = now()
  where s.id = v_set;

  return jsonb_build_object('outcome', 'released', 'version', p_version, 'status', 'released');
end;
$$;

revoke all on function public.belehrung_release_question_set(text, integer, text, jsonb) from public;
revoke all on function public.belehrung_release_question_set(text, integer, text, jsonb) from anon;
revoke all on function public.belehrung_release_question_set(text, integer, text, jsonb) from authenticated;
grant execute on function public.belehrung_release_question_set(text, integer, text, jsonb) to service_role;

-- ---------------------------------------------------------------------
-- 8) Release version 2 of both questionnaires
-- ---------------------------------------------------------------------
-- Same content as content/belehrungen/question-sets/*.v2.json. The release
-- retires version 1 (history, never deleted); stages that pinned version 1
-- keep it.
select public.belehrung_release_question_set('sicherheit', 2, 'single_choice_3', $json$[
 {
  "prompt": "Was tust du im Notfall?",
  "options": [
   {
    "label": "Erst die Arbeit fertig machen und den Unfall danach melden",
    "correct": false
   },
   {
    "label": "Ruhe bewahren, den Notruf 112 wählen, den Ersthelfer holen und Verletzte nicht allein lassen",
    "correct": true
   },
   {
    "label": "Verletzte sofort allein ins Krankenhaus schicken, ohne den Unfall zu melden",
    "correct": false
   }
  ]
 },
 {
  "prompt": "Wen informierst du sofort nach einem Arbeitsunfall oder Beinaheunfall?",
  "options": [
   {
    "label": "Nur deine Kolleginnen und Kollegen vor Ort",
    "correct": false
   },
   {
    "label": "Niemanden, solange du nicht verletzt bist",
    "correct": false
   },
   {
    "label": "Deinen Ansprechpartner bei power people und deine Vorgesetzten im Einsatzbetrieb",
    "correct": true
   }
  ]
 },
 {
  "prompt": "Du beginnst einen neuen Einsatz beim Kunden. Was ist richtig?",
  "options": [
   {
    "label": "Du meldest dich vor Arbeitsbeginn und lässt dir Arbeitsplatz, Gefahren und Fluchtwege zeigen. Eine gefährliche Tätigkeit darfst du ablehnen und informierst dann deinen Ansprechpartner.",
    "correct": true
   },
   {
    "label": "Du fängst sofort an. Eine Einweisung brauchst du nur, wenn du selbst danach fragst.",
    "correct": false
   },
   {
    "label": "Jede Tätigkeit, die dir aufgetragen wird, musst du ausführen. Fragen zur Sicherheit stellst du erst nach dem Einsatz.",
    "correct": false
   }
  ]
 }
]$json$::jsonb);

select public.belehrung_release_question_set('folgebelehrung', 2, 'single_choice_3', $json$[
 {
  "prompt": "Für wen gilt diese Belehrung?",
  "options": [
   {
    "label": "Nur für Köchinnen und Köche mit abgeschlossener Ausbildung",
    "correct": false
   },
   {
    "label": "Für alle, die mit Lebensmitteln wie Fleisch, Milchprodukten, Fisch, Speiseeis oder Salaten arbeiten oder in Küchen von Restaurants, Kantinen oder Cafés tätig sind",
    "correct": true
   },
   {
    "label": "Nur für Personen, die Lebensmittel verkaufen, aber nicht zubereiten",
    "correct": false
   }
  ]
 },
 {
  "prompt": "Welche Hygieneregel gilt bei der Arbeit mit Lebensmitteln?",
  "options": [
   {
    "label": "Ringe und Armbanduhr legst du vor Arbeitsbeginn ab, und kleine, saubere Wunden deckst du mit einem wasserdichten Pflaster ab.",
    "correct": true
   },
   {
    "label": "Hände waschen reicht einmal zu Arbeitsbeginn.",
    "correct": false
   },
   {
    "label": "Schutzkleidung brauchst du nur, wenn du Fleisch verarbeitest.",
    "correct": false
   }
  ]
 },
 {
  "prompt": "Du bemerkst eine gerötete, nässende Wunde an der Hand. Was tust du?",
  "options": [
   {
    "label": "Du klebst ein Pflaster darauf und arbeitest ganz normal weiter.",
    "correct": false
   },
   {
    "label": "Du wartest ab, ob es in ein paar Tagen besser wird.",
    "correct": false
   },
   {
    "label": "Du gehst zum Arzt, sagst, dass du im Lebensmittelbereich arbeitest, informierst sofort deinen Vorgesetzten und arbeitest nicht weiter mit Lebensmitteln.",
    "correct": true
   }
  ]
 }
]$json$::jsonb);
