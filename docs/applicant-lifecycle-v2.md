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
| Lohn | Dashboard (the rows it shows) | `lohn-dashboard` | same; only the few rows of the two preview lists |

The existing filter searches (Bewerber:innen, Einladungen, Lohn, Archiv `?search=`) are unchanged; find-in-table is added
next to them and reuses their own search RPCs for the matches. Not covered (no search exists today): the Office dashboard
boxes, Belehrungen tables, Lohn applicant detail pages. Lohn find uses `GET /api/lohn/find` (Lohn session only, caller
never taken from the request); Office find uses `GET /api/office/find` (Office session; branch from the session).

To add a table: a source in `find-sources.ts` (rows in display order, optionally `matchIds` when the table's search is
richer than names), `data-record-id` on its rows, `HighlightedName` on the name and `FindScope` around the table.

## Deployment (needs approval; nothing below has been run in production)

0. **Order: apply the migration first, then deploy the new build.** The previous build keeps working against the migrated
   database (all changed RPC signatures only gained optional parameters, covered by tests); the new build needs the new
   parameters.
1. Apply the migration and deploy the app build. Effect on the first 03:30 timer run after that: `auto_archive_enabled`
   is already `true`, so applicants previously blocked by open work are archived (this is the intended correction), with
   `inactive_since` stored. Routing only evaluates.
2. Read-only preview BEFORE step 1 can be run after the migration is applied on a copy, or in production after
   step 1 as read-only SQL: `select public.internal_lifecycle_v2_preview();`
3. Reconcile the already archived rows (manual, idempotent). Dry run first:
   `select * from public.internal_reconcile_applicant_lifecycle(true);` then `(false)`.
4. After review: `update public.applicant_lifecycle_settings set value='true' where key='lifecycle_routing_enabled';`
5. Verify: counts per stage, `select job, mode, evaluated, routed, failed from applicant_lifecycle_job_runs order by started_at desc limit 10;`
   and that Aktualisierung still lists the open issues of archived applicants.

Do not touch `retention_handoff_enabled` or `retention_deletion_enabled`.

## Rollback

Application: redeploy the previous build; the extra columns are ignored by it, but the previous build's queue RPC call
(`office_get_document_update_queue(branch)`) needs the old function, see below.
Database (no data is lost; the new columns can stay):
```sql
update public.applicant_lifecycle_settings set value='false' where key='lifecycle_routing_enabled';
-- return routed applicants to the plain archive stage (history stays in applicant_archive_events)
update public.applicant_archives set lifecycle_stage='archive', stage_changed_at=now() where lifecycle_stage<>'archive';
```
Restoring the old function bodies means re-running the `create or replace` statements of migrations
`20261121090000`, `20261123090000` and `20261124090000` (note the changed signatures of
`internal_archive_applicant`, `office_get_archive_states`, `office_get_document_update_queue`,
`office_list_export_activity`, `office_list_document_reminder_history`). Prefer rolling forward.
