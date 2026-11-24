# Applicant lifecycle v2: Bewerber:innen -> Archiv -> Aufbewahrung | Löschprüfung

Migration: `supabase/migrations/20261125090000_applicant_lifecycle_v2.sql`. Nothing here deletes data; deletion is not
possible through this workflow (`retention_deletion_enabled` stays `false`, no function deletes an applicant).

## Rules

| Inactivity | Credited archive time `max(0, d-5)` | Remaining `max(0, 35-d)` | Location |
|---|---|---|---|
| < 5 days | – | – | Bewerber:innen |
| 5 | 0 | 30 | Archiv |
| 20 | 15 | 15 | Archiv |
| 32 | 27 | 3 | Archiv |
| >= 35 | 30+ | 0 | Aufbewahrung (open issue, hold, unresolved/in-flight export) or Löschprüfung |

* One canonical location per applicant: no row in `applicant_archives` = active; the row carries `lifecycle_stage`
  (`archive` | `retention` | `deletion_review`) and `inactive_since`. No second record exists anywhere.
* Comparisons use exact timestamps (`inactive_since + n * 24h <= now`), never calendar-day rounding.
* **Activity clock (qualifying activity)**: `inactive_since` = the latest of the submission, the applicant's document
  uploads, the applicant's answers to information requests, applicant-originated ledger events (`document_uploaded`,
  `applicant_data_correction`) and explicit restores / reactivations in the archive history. The same rule applies before
  and after archiving. NOT qualifying: Office reviews, approvals, rejections and requests, Lohn decisions, Office data
  corrections, manual document-export reconciliation, exports and re-exports, automatic reminders, Belehrungen, OSH sync,
  polling, page views and stage changes. A current successful export is a safeguard for archiving, not the start of the
  clock. Once archived the value is stored on the row and only a reactivation (applicant) or a restore (Office) changes it.
  Office-side processing therefore never restarts the countdown, and never lifts an archived applicant back.
* **Archiving** (`internal_applicants_due_for_auto_archive`): open Office work no longer blocks. Safeguards that stay:
  a current successful export exists, no unresolved partial export, no in-flight export.
  **Limitation of this release:** applicants that were never exported stay in Bewerber:innen however long they are
  inactive (their submitted data has not reached zvoove and is never archived away); they are not routed to Archiv,
  Aufbewahrung or Löschprüfung and appear in no lifecycle count. Archiving them needs a separate business decision.
* **Routing** (`internal_run_applicant_lifecycle_routing`, flag `lifecycle_routing_enabled`, default `false`; reevaluates
  daily with the archive timer call). Moves are audited as `stage_changed` events, idempotent, concurrency-safe
  (row locks, advisory lock, SKIP LOCKED), never backwards to Archiv, never during an in-flight export.
  Moving out of Aufbewahrung when issues are resolved happens on the next run; moving a Löschprüfung applicant back
  is shown immediately (the box re-validates live) and persisted by the next run.
* **Visibility**: the Aktualisierung queue lists every applicant with an open issue regardless of location and shows
  the location. Bewerber:innen lists exclude archived applicants. Office can open any applicant (detail page shows the
  location); opening a record changes nothing.

## Find-in-table (all searchable Office and Lohn tables)

Not a filter: the table keeps all rows. `FindScope` (`components/office/find-in-table.tsx`) searches the complete authorized
dataset through `GET /api/office/find?source=<table>&q=..` (branch only from the Office session; `lib/office/find-sources.ts`
reads the same RPCs that render the table and returns stable record ids with their page). Typing is debounced, answers of
older requests are dropped, the first match is selected, its page is opened when needed (`?page=N&find=..&at=<id>`),
the row is scrolled into view only when not already visible (smooth, instant under reduced motion), the matching
characters (`HighlightedName`) and the active row (`data-record-id` / `data-find-active`) are highlighted, a `1 / n`
counter, Previous / Next, ArrowUp / ArrowDown / Enter and a suggestion list are provided; clearing restores the table.
Matching rules are the same in TypeScript (`lib/office/find-match.ts`) and SQL (`internal_name_search_match`, used by the
`p_search` parameters of the three list RPCs): case-insensitive, whitespace tolerant, ä/ö/ü/ß folded, every word of the
term in "first last" or "last first".

Coverage (`source` = key in `lib/office/find-sources.ts` / `lib/lohn/find-sources.ts`):

| Area | Table | source | Matching |
|---|---|---|---|
| Office | Aktualisierung | `updates` | names |
| Office | Kommunikationsverlauf | `communication` | names |
| Office | Exportverlauf | `export` | names |
| Office | Archiv / Aufbewahrung / Löschprüfung | `archive` (+`view`, `outcome`) | names |
| Office | Bewerber:innen (filters, sort, Verlauf kept) | `applicants` | the list's own search: name, e-mail, Personalnummer |
| Office | Einladungen (category, view, text filter kept) | `invitations` | the invitations search: name, e-mail, Personalnummer, zvoove id |
| Lohn | Exportiert / Aktualisiert / Erledigt | `lohn-exported`, `lohn-recent`, `lohn-completed` | the Lohn search: name, Personalnummer |
| Lohn | Archiv / Aufbewahrung / Löschprüfung | `lohn-archive` (+`view`, `outcome`) | names |
| Lohn | Dashboard (the rows it shows) | `lohn-dashboard` | same; only the few rows of the two preview lists |

The existing filter searches (Bewerber:innen, Einladungen, Lohn, Archiv `?search=`) are unchanged; find-in-table is added
next to them and reuses their own search RPCs for the matches. Not covered (no search exists today): the Office dashboard
boxes, Belehrungen tables, Lohn applicant detail pages. Lohn find uses `GET /api/lohn/find` (Lohn session only, caller
never taken from the request); Office find uses `GET /api/office/find` (Office session; branch from the session).

To add a table: a source in `find-sources.ts` (rows in display order, optionally `matchIds` when the table's search is
richer than names), `data-record-id` on its rows, `HighlightedName` on the name and `FindScope` around the table.

## Deployment sequence (needs approval at each marked step; nothing below has been run in production)

Why the order matters: the migration replaces `internal_applicants_due_for_auto_archive`, the function the ACTIVE archive
timer (03:30 UTC) already calls. With `auto_archive_enabled = true` the next run after the migration would archive every
applicant the corrected rule makes eligible. The migration therefore **refuses to run** while that setting is `true`
(guard `lifecycle.ack_archive_rule_change`), so the safe order is enforced mechanically. The timer unit itself is never
touched.

0. Pre-checks: PR merged and CI green; read-only preview (`docs/applicant-lifecycle-v2-preview.sql`) reviewed; choose a
   window that does not overlap 03:30 UTC.
1. **[approval]** `update public.applicant_lifecycle_settings set value='false', updated_at=now() where key='auto_archive_enabled';`
   The timer keeps firing but only evaluates (records `evaluate` runs, archives nothing).
2. **[approval]** Apply the migration. Immediately afterwards read the flags:
   `select key,value from public.applicant_lifecycle_settings order by key;`
   (`auto_archive_enabled`, `lifecycle_routing_enabled`, `retention_handoff_enabled`, `retention_deletion_enabled` all `false`).
   Effects of the migration alone: Office-side events stop reactivating archived applicants; Aktualisierung also lists
   archived applicants; new columns/functions exist; nothing is archived, moved or reconciled. The previous build keeps
   working in this state (tested against the migrated schema).
3. **[approval]** Deploy the new build and restart the service. Smoke test: Bewerber:innen, Aktualisierung (archived
   applicants with open issues listed with their location), Archiv, Exportverlauf, Kommunikationsverlauf, Einladungen,
   Lohn lists; find-in-table on each. Expected until routing is on: the Aufbewahrung and Löschprüfung boxes are empty
   (the previous build derived them from the archive age; stages are only assigned by the routing job).
4. Verify the timer path without acting: `sudo systemctl start powerpeople-applicant-archive.service`, then
   `select job, mode, evaluated, archived, routed, failed from public.applicant_lifecycle_job_runs order by started_at desc limit 4;`
   Expect `auto_archive evaluate` (the newly qualifying applicants counted, none archived) and `lifecycle_routing evaluate`.
5. **[approval]** Reconciliation of the existing archive rows, dry run first:
   `select * from public.internal_reconcile_applicant_lifecycle(true);` review, then `(false)`.
   Idempotent: one `inactivity_credited` event per row, no archive row created or removed, stages untouched.
6. **[approval]** Re-enable archiving: `update ... set value='true' where key='auto_archive_enabled';` The next run archives
   the newly qualifying applicants (credited inactivity stored). They remain in Aktualisierung while an issue is open.
7. **[approval]** Enable routing only after reviewing step 6: `update ... set value='true' where key='lifecycle_routing_enabled';`
   Compare the box counts and `select lifecycle_stage, count(*) from public.applicant_archives group by 1;` with the preview.
8. Never touch `retention_handoff_enabled` or `retention_deletion_enabled`.

## Recovery

Prefer **rolling forward**: the new columns, events and functions are ignored by the previous build and dropping them
would lose audit history. Safe levers, in order of impact:
1. `lifecycle_routing_enabled = 'false'` stops stage moves; `auto_archive_enabled = 'false'` stops archiving.
2. `docs/applicant-lifecycle-v2-rollback.sql` (tested, transactional): switches routing off, restores the Gate B eligibility
   function and reactivation classification, and reports every routing move. It changes no stage, row or audit event unless
   you set `lifecycle.rewind_since`; then it moves back **only** the rows whose first routing move of the current archive
   period is at or after that time, with one `rollback` audit event each. There is deliberately no blanket reset of
   Aufbewahrung / Löschprüfung rows: those applicants may have been legitimately placed (hold, open issue) and moving them
   back would change what Office sees; rewind only the window you can account for.
3. Redeploy the previous build (works against the migrated schema).
Archive rows created by auto-archiving after the migration stay archived (restore them explicitly in Office if needed).

## Lohn Archiv (read-only)

Lohn has the same three views at `/lohn/archive` (`view=retention`, `view=deletion_review`) and a detail page at
`/lohn/archive/[applicantId]`, built from the shared components (`ArchiveListView`, the three tables with `readOnly`).

- Data: `lohn_list_archived_applicants`, `lohn_get_archive_overview`, `lohn_get_archived_applicant_detail`
  (migration `20261126100000_lohn_archive_views.sql`). They resolve the branch from `lohn_users` in the database and call
  the Office lifecycle functions; no table, stage, timer or flag changes. `internal_lohn_review_states` (Lohn work queues) is untouched.
- Scope: all archived applicants of the Lohn user's branch, exported or not (same as Office).
- Removed for Lohn: names of the Office staff in the review history (kind, time, note and the open issues stay), and IBAN,
  account holder, Steuer-ID and social-security number in the detail.
- No action exists in Lohn (no server action, no restore, no review completion, no deletion). A future deletion workflow is a separate design:
  `docs/lohn-loeschpruefung-deletion-design.md`.
