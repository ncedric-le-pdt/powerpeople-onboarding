# Belehrungen employee portal (B3)

Migration: `supabase/migrations/20261104090000_belehrungen_employee_portal.sql`
(additive on top of B1 `20261102090000` and B2 `20261103090000`).

## What it does

Invitation link -> session -> Sicherheitsbelehrung (video, then 3 questions) ->
Folgebelehrung Infektionsschutz (video, then 3 questions) -> review -> final
submission -> confirmation. No employee login.

| Route | Purpose |
|---|---|
| `/belehrungen/start/<token>` | Interstitial. Same page for every token, no lookup. The button runs the Server Action that exchanges the token for a session. |
| `/belehrungen` | Welcome, progress, Starten / Fortsetzen |
| `/belehrungen/sicherheit`, `/belehrungen/folgebelehrung` | Video first; the questionnaire appears below it once playback has ended |
| `/belehrungen/pruefen` | Review, declaration + mandatory checkbox, "Verbindlich abschließen und absenden" |
| `/belehrungen/abgeschlossen` | Confirmation (viewable until the session / link expires) |
| `/belehrungen/ungueltig` | Neutral message for missing, expired, revoked or replaced access |

## Security model

- **Session.** The token is hashed and exchanged once for an opaque 256-bit
  session id held in an HttpOnly, SameSite=Lax cookie (`Secure` over https),
  path `/belehrungen`. Only the SHA-256 of the session id is stored
  (`belehrung_portal_sessions`). The token is no longer in the URL after the
  click, so it is not in history or any Referer.
- **Revocable and expiring.** A session is valid only while its row is live
  (not revoked, not expired) **and** its invitation token is `active`,
  unexpired and the invitation is `sent`. Resend (token swap), email
  correction (revocation), expiry and explicit revocation all end access on
  the next request. Session expiry is capped at the link's own expiry.
- **One choke point.** Every employee RPC calls
  `internal_belehrung_resolve_session`. All RPCs are `service_role`-only;
  anon/authenticated cannot execute them. Failures come back as data
  (`outcome`), not as distinguishing errors.
- **Order, grading and transitions are enforced in the database.** The UI
  redirects are only the friendly side. The whole second stage (video URL,
  events, questionnaire) is locked until the first questionnaire is passed.
- **Answers.** Questions are sent without correctness flags. `belehrung_options`
  (the answer key) and the sessions table are readable by no API role. A pass
  needs the correct answer to every question: for the current content
  (`single_choice_3`) exactly one of the options A/B/C per question, 3 of 3,
  with unlimited retries. Nothing is graded or coloured while the employee
  chooses. After an attempt the response carries, per question, only whether
  the submitted selection was correct (plus that selection) and the overall
  result; the UI colours the whole row of each SELECTED answer green or red.
  Unselected options stay neutral, including the right answer of a wrongly
  answered question: the answer key is never part of a response, a payload,
  a label or the page. Selections exist only inside the call: only
  `attempt_count`, `last_attempt_at` and, on a pass, `passed_at` are written.
  Do not enable `log_statement = all` on the database, it would log RPC
  parameters.
- **Questions wait for verified playback.** The questions of a stage are not
  part of any response until the database has recorded the end of playback
  (`belehrung_cycle_stages.video_ended_at`): `belehrung_portal_open_stage`
  returns an empty list before that, `belehrung_portal_get_questions` answers
  `video_required`, and `belehrung_portal_grade` answers `video_required`. The
  page requests the questions only after the server accepted the `ended`
  event. The UI hiding the questionnaire is the friendly side of this.
- **Playback (server-validated, migration `20261119090000`).** `video_ended_at`
  is set only when the database has verified substantially complete playback;
  a client-reported `ended` alone unlocks nothing. Pausing, rewinding and
  replaying are allowed; seeking forward is allowed but earns no credit. It is
  still not proof of attention. How it works:
  - The player reports its position about every 5 s, after a seek, on pause,
    and with the end event. The server ignores reports less than 4 s after the
    last accepted one and measures the time between reports with its own clock.
  - It keeps a verified *frontier* per stage (`verified_position_seconds`). The
    frontier advances only if the new position is ahead of the previous
    reported one, the previous reported position was at or within 3 s behind
    the frontier (playback continued from the verified point), and the advance
    is at most 2x the elapsed time (elapsed capped at 60 s, so idle time cannot
    be banked) plus 1 s.
  - `ended` applies one last progress step with the final position and is
    accepted only if the frontier is at least 90 % of the video duration
    (otherwise `playback_incomplete`, nothing is revealed). Because credit is
    bounded by 2x the real time, completing costs at least about 45 % of the
    video length in real time.
  - The resume point never lies beyond the frontier; progress survives new
    browser sessions of the same link. Stages that had already ended before
    this migration keep `video_ended_at`.

## Versioning

- `belehrung_videos`: one current (`released`) video per training; new
  versions retire the previous one. Content-addressed storage path.
- `belehrung_question_sets` (+ questions, options): released sets are
  immutable (triggers). A correction is a new version. Each set has a
  `format`: `single_choice_3` (current: three questions, options A/B/C, exactly
  one correct) or `legacy_five_multi` (version 1 history: five questions, several
  options can be correct). The release trigger checks the rules of the set's own
  format; format and content hash cannot change after release.
- A stage **pins** the video and question set when first opened; later
  releases never change what an in-progress employee is graded on.
- `belehrung_submissions` (unique per cycle, immutable) stores both stages'
  video and question-set ids, playback-end and pass times, per-training renewal
  dates, and the exact confirmation text with its version.

## Questionnaire content and release (BEL-P1)

Migration: `supabase/migrations/20261118090000_belehrungen_three_question_sets.sql`.

Reviewed content lives in `content/belehrungen/question-sets/<training>.v<version>.json`
(three questions, three options each, exactly one `"correct": true`; the option
order is the A/B/C order). Version 2 of both trainings is released by the
migration through `belehrung_release_question_set`, which retires version 1.
Version 1 (five questions, multi-select) stays in the database as retired
history: stages that pinned it keep being graded against it, and submissions
keep the ids of the exact sets they were graded on.

Releasing a new version (a correction or new wording) is a new file plus either
a migration that calls the RPC or the operator script, against the server's
loopback gateway:

```bash
# dry run: validates the file, prints a summary, sends nothing
node scripts/belehrungen/release-question-set.mjs --file content/belehrungen/question-sets/sicherheit.v3.json
# after review and approval:
node scripts/belehrungen/release-question-set.mjs --file content/belehrungen/question-sets/sicherheit.v3.json --execute
```

The RPC validates again, then retires the current set, inserts and releases the
new one in one transaction. It is idempotent: the same version with the same
content answers `unchanged` and writes nothing, so re-running a release is
safe. The same version with other content, the same content under another
version (`P0007`) and a version that is not newer than every existing one
(`P0008`) are refused. An in-progress employee stays on the set their stage
pinned; only stages opened afterwards pick up the new version.

The answer key in the content files is the same key the database holds; the
tests compare file, migration and database so they cannot drift apart.

The training videos are **not** part of this change: registering and uploading
them (`register-video.mjs`) still needs its own approval, and until both videos
are registered the stages answer "not available".

## Final confirmation (PROVISIONAL)

The declaration, the checkbox label and the wording version
(`2026-10-provisional-1`) are constants in `lib/belehrungen/portal-types.ts`.
**The legal wording needs PowerPeople approval before live use.** Changing it
means a new version id; old submissions keep the text they confirmed.

## Renewal

`belehrung_settings.renewal_interval_months` is **12 for both trainings**: PowerPeople deliberately renews the
Sicherheitsbelehrung and the Folgebelehrung annually (owner decision 2026-11-18), stricter than the two-year
minimum of § 43 Abs. 4 IfSG for the Folgebelehrung. There is one setting and no per-training interval.
`renewal_interval_reviewed_at` stays NULL until the review is recorded (a data change; the renewal automation
requires it). The renewal date is computed **per training** from its own pass date
(`belehrung_cycle_stages.renewal_due_on`). B1's single
`belehrung_cycles.next_renewal_due_on` holds the earlier of the two. Without the jobs of BEL-P5/P6 nothing
reads these dates: **renewal automation does not exist and stays off.**
Change the interval with a reviewed migration/SQL change, not from the app.

## Interface fix to B2

`internal_belehrung_send_check` previously made every `in_progress` cycle
ineligible. After an invitation-email correction (which revokes the live
invitation) an employee who had already started could then never be
re-invited. Now an `in_progress` cycle **without a live invitation** may get
an `initial` invitation; resend/reminder for an `in_progress` cycle and
everything for a `submitted` cycle are unchanged.

## Video hosting and upload

Bucket `belehrung-videos` (private, created by the migration). Playback uses
short-lived (1 h) signed Storage URLs minted by a Server Action only after the
database has authorized the employee's stage; the browser streams directly from
Storage, so Range requests (seeking) work. A signed URL works for anyone who
holds it until it expires — acceptable for training content, not for secrets.

Subtitles are optional: pass `--subtitles file.vtt` when registering. The
player shows a German track only if the version has one. (Subtitles loaded
from Storage need CORS; the player sets `crossOrigin` only when a track
exists. Verify once with a real subtitle file.)

### Limits found (nothing changed yet)

| Where | Finding |
|---|---|
| `supabase/config.toml` `[storage] file_size_limit` | `50MiB` (local/CI). The ~70 MB Sicherheits-B.mp4 does not fit; CI uses tiny fixtures so it is unaffected. |
| Self-hosted production Storage | Has its own global limit (`FILE_SIZE_LIMIT` of the storage container; the stock self-hosted default is 50 MiB). **Not inspected — requires server access.** |
| `deploy/nginx/supabase-storage-proxy.conf` | `client_max_body_size 15m` on the public `/storage/v1/` location. Irrelevant for the upload script (loopback) but would block uploads through the public proxy. |
| Bucket limit in the migration | 100 MiB, but it cannot exceed the Storage service's global limit. |

### Decision: compress first (no infrastructure change)

Both MP4s are re-encoded below the 50 MiB Storage limit (Sicherheitsbelehrung
about 35–40 MB, Folgebelehrung about 25–35 MB) so neither the production
Storage limit nor nginx has to change. The exact `ffmpeg` commands and the
validation steps (size, codecs, faststart, clean decode, loudness, and a
required visual/audio review of text, symbols and speech) are in
`docs/belehrungen-video-compression.md`. Raising the Storage limit
(`FILE_SIZE_LIMIT` of the storage container, then a restart) stays a fallback
only if the quality review fails at the size budget.

The encoded files must be H.264/AAC with `+faststart` (moov atom at the front)
so seeking works immediately; the validation steps check this.

### Upload procedure (production, needs approval)

Run on the application server against the loopback gateway:

```bash
# dry run: checks the file and prints what would happen, uploads nothing
node scripts/belehrungen/register-video.mjs --training sicherheit --file ~/Sicherheits-B.mp4
# after approval:
node scripts/belehrungen/register-video.mjs --training sicherheit --file ~/Sicherheits-B.mp4 --execute
```

Environment: `SUPABASE_INTERNAL_URL=http://127.0.0.1:8000` and
`SUPABASE_SECRET_KEY`. The object path is `<training>/<sha256>.mp4`
(content-addressed, never overwritten). Registration retires the previous
current video; stages already pinned to it keep playing it.

**Rollback of a bad video:** register the previous file again (a new version
pointing at the old object); employees who pinned the bad version keep it
until they submit, so contact those (Office > Fortschritt shows the version).
Objects are never deleted.

## Token log redaction (required before live invitations; NOT installed)

Before live sending, run the read-only check on the Ubuntu server. It inspects
the configuration nginx is actually running with and proves with a canary token
that nothing is written to any access or error log:

```bash
sudo deploy/nginx/verify-belehrungen-log-redaction.sh https://<app-host>
```


`deploy/nginx/belehrungen-log-redaction.conf` defines `pp_redacted`, an
access-log format that replaces the token in `/belehrungen/start/<token>`
with `[redacted]` and never logs the referrer. Install it, point the app's
server block at it, reload nginx and run the verification commands in the file
header. Known limits: nginx `error_log` may print the raw request line on some
errors (keep it at `warn`+ and restrict access), and any other host serving the
path (a Vercel deployment's request logs) logs it too, so
`NEXT_PUBLIC_APP_URL` must be the self-hosted origin using that format when
live invitations are enabled.

## Test environments

The repository contains no Vercel configuration (no `vercel.json`, no
`.vercel`); the GitHub deployment history shows Vercel creating both
**Preview** and **Production** deployments, and the project's deploy
documentation describes a separate self-hosted server (nginx + systemd +
self-hosted Supabase). Which Supabase project each Vercel environment points
to is configured in the Vercel dashboard and could not be inspected from the
repository. **Preview deployments must be assumed to share production data
until the Vercel environment variables are checked.** Do not run destructive
or seeding tests against any deployed environment; CI and local verification
use isolated local Supabase stacks only.

## Release order

1. Merge B3 (CI green). Live sending stays locked (code constant and
   database flag unchanged).
2. Apply the migration to production (reviewed, with a backup, per the infra
   workflow). Nothing is visible to employees yet: no tokens are active.
3. Resolve the Storage limit (option 1 or 2), then upload and register both
   videos.
4. Install the nginx log redaction.
5. PowerPeople approves the final wording and the renewal interval.
6. Run the read-only preflight (changes nothing, prints a go/no-go table):
   `sudo deploy/nginx/verify-belehrungen-log-redaction.sh https://<app-host> > nginx-verify.txt`,
   then `node --env-file=<production env file> scripts/belehrungen/preflight.mjs --nginx-result nginx-verify.txt`.
   It checks env vars, both lock states (reported, never changed), schema,
   released question sets, registered videos and the nginx result.
7. Separate explicit approval: a first live invitation to an internal test
   address, then the decision to unlock live sending.

## Verification not possible in CI

Real MP4 playback (H.264) in Safari/iOS, Chrome, Firefox and Android, seeking,
and resume — Playwright's Chromium cannot decode H.264, so e2e simulates the
player's media events. Do this manually with the real files before go-live.
