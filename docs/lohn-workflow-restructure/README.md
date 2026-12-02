# Office / Lohn workflow restructure

Migration `supabase/migrations/20261206090000_lohn_nachreichung_offen_and_archive_rule.sql` plus an application build.
**Nothing here has been run on production. Merging and deploying need separate, explicit approval.**

Scripts in this folder: `production-impact-preview.sql` (read only, run before), `preflight.sql` (read only),
`verify.sql` (read only), `rollback.sql` (only on the owner's decision).

## What changes for users

| Task | Result |
|---|---|
| 1 Office | "Aktualisierung" is "Nachreichung offen" (dashboard card, sidebar, page title and heading, empty states, back link). Route `/office/updates` unchanged. |
| 2 Office | The dashboard list "Zuletzt exportiert" is gone. After a successful full export the applicant already left "Exportbereit" (the workflow moves to `exported` in the same transaction as the successful attempt). Failed, uncertain and `partial_success` exports never move the workflow, so those applicants stay in "Exportbereit". Later document-only exports require `exported` and cannot move anyone back. Export history, applicant list, search and detail are untouched. |
| 3 Lohn | "Aktualisiert" is "Nachreichung offen" (card, sidebar, page; route `/lohn/recent` unchanged) with two tables: **Hochgeladen** (the old Aktualisiert set, same query and order) and **Noch nicht hochgeladen** (new). Each has its own count; the dashboard card counts distinct applicants. Actions **Nicht erforderlich** and **Erledigt** sit beside each outstanding requirement. |
| 4 Lohn | Automatic archiving takes exactly the Lohn **Erledigt** applicants, five days after they became eligible. |
| 5 Lohn | No Aufbewahrung box in the Lohn archive. New Lohn archives go Archiv, 30 days after `archived_at`, then Löschprüfung. |
| 6 Lohn | Archived applicants are excluded from every active Lohn queue and counter by the database predicate. |
| 7 | One predicate (`internal_lohn_work_states`) feeds tables, counters, the actions and the archive rule. |

## Definitions (one predicate)

`internal_lohn_work_states(branch, applicant_ids)` is `internal_lohn_review_states` plus the archive exclusion, the number
of outstanding requirements and a fourth state. `internal_lohn_review_states` itself is unchanged (receipts, Belehrungen
and tax-id lookups keep using it).

| state | meaning | where |
|---|---|---|
| `exported` | no Lohn completion yet | Exportiert |
| `recent` | processed by Lohn, a verified and exported document is not yet acknowledged | Nachreichung offen / Hochgeladen |
| `pending` | processed by Lohn, nothing to review, outstanding requirements | Nachreichung offen / Noch nicht hochgeladen |
| `completed` | processed, nothing to review, nothing outstanding | Erledigt |

An applicant in `recent` can also have outstanding requirements: it then appears in both tables and is counted once in
the card (`nachreichung_count` = states `recent` + `pending`, one row per applicant).

Outstanding requirement (`internal_lohn_outstanding_rows`), no second requirement system:

- documents: `internal_office_document_issue_rows` with state `missing` (required, nothing uploaded or requested) or
  `waiting` (requested, or rejected by Office or Lohn, replacement not received). It already applies applicability,
  "Nicht erforderlich" waivers and manual closes (Erledigt), and excludes archived applicants and operational outcomes.
- information requests that still wait for the applicant (`answered_at` and `resolved_at` null). An answered request is
  Office work; Lohn is refused (`P0003`).

Order: Hochgeladen `activity_at desc, applicant_id` (unchanged); Noch nicht hochgeladen `since desc, applicant_id,
requirement or request id`, where `since` is the request, rejection or (for never-requested) submission time.

## Lohn actions

`lohn_resolve_outstanding_requirement(lohn_user, applicant, requirement, 'not_required' | 'done_externally', reason)` and
`lohn_close_information_request(...)`.

- Branch comes from `lohn_users` (`42501` for a non-Lohn id, an Office id included; `P0002` for another branch's applicant
  or a requirement that does not belong to the applicant or an applicant Lohn has not processed; `P0003` when the
  requirement is not outstanding; `P0004` for a reason outside 5 to 500 characters or an unknown resolution).
- They write the existing tables: `applicant_document_requirement_waivers` (Nicht erforderlich) and
  `applicant_document_requirement_completions` (Erledigt), now with `actor_role = 'lohn'`, `actor_name`, `branch` and a
  mandatory `reason`; `waived_by` / `completed_by`, the time and the requirement id are already columns. Information
  requests get `resolution_kind`, `resolution_reason`, `resolved_by_name` next to `resolved_at` / `resolved_by`.
- Reminders: the reminder claim and the candidate list already skip waived and manually closed requirements (test:
  nothing is claimed after Erledigt). A closed information request no longer accepts an answer through its link.
- Nothing is fabricated: no document row, no export attempt, no Zvoove state. Only the selected requirement is touched.
- Concurrency: the requirement row (or request row) is locked `for update`; waiver insert is `on conflict do nothing`;
  repeats return `already_marked` / `already_completed` / `already_closed`.
- Office: `office_set_document_not_required` and `office_complete_document_requirement` are not redefined and still demand an
  Administrator (static and database tests).

## Automatic archive (Task 4)

`internal_applicants_due_for_auto_archive` (same signature, so the job `internal_run_applicant_auto_archive`, the preview
and the routing are untouched) now returns an applicant when all of these hold:

1. state `completed` in `internal_lohn_work_states` (so: completed by Lohn, nothing awaiting review, nothing outstanding);
2. a successful full export exists, export currency `current`, no unresolved partial export, no in-flight export;
3. no open Office work (`internal_applicant_has_open_office_work`: also answered-unresolved requests, awaiting review);
4. no operational outcome (that lifecycle belongs to the manual-resolution session), the Reminder 2 hold has ended;
5. `internal_lohn_completed_since(applicant) + 5 days <= now`, where `completed_since` is the latest of the Lohn completion,
   later Lohn decisions and acknowledgements, requirement waivers and manual completions, information request answer and
   resolution, applicant activity (upload, answer, restore) and the setting `lohn_archive_rule_effective_at`.

So an old submission never archives anyone, resolving the last open requirement starts the five days from the resolution,
and a newly opened requirement blocks until it is resolved (then restarts the clock). `lohn_archive_rule_effective_at` is
inserted by the migration with its apply time: **nobody is archived at deployment because of a clock that started before the
rule**; applicants already in Erledigt with no open work become due five days after the release. To archive them sooner, the
owner can set the value back (a one-row update, documented here, not part of the release).

Boundary behaviour is covered by tests at exactly 5 days minus 1 second (not due) and exactly 5 days (due).

## Thirty days, Aufbewahrung (Task 5)

Mechanism, verified in code:

- A trigger on `applicant_archives` (BEFORE INSERT) sets `inactive_since = archived_at - 5 days` for sources `auto_export`
  and `manual`. The existing routing rule `inactive_since + 35 days` is then exactly `archived_at + 30 days`: counted from
  the archive timestamp, not from submission or earlier inactivity. Rows that already exist are not touched. The
  `auto_outcome` source of the manual-resolution session is not touched either.
- Destination at that moment is unchanged: no unresolved partial export, no export in flight, no unreleased hold and no open
  Office work gives `deletion_review`; otherwise `retention` (a safeguard, not a normal stage).
- Aufbewahrung is removed from the Lohn UI as a box. Rows already in it (legacy, or held by a safeguard) are **not moved**
  and stay visible: the Archiv page shows a notice with their number and a link "Altbestand ansehen"
  (`?view=retention`, same table, same "Prüfung abschließen"); the sidebar badge of open retention reviews stays. Office keeps
  its own Archiv behaviour; the Office pages are unchanged.
- No table is dropped and no retention row is changed or accelerated. Deletion remains impossible: there is no deletion
  function, `internal_retention_deletion_gate` still refuses.

### How the production gates interact with the 30-day routing

| Setting | What it controls in the code | Needed for Archiv to Löschprüfung after 30 days? |
|---|---|---|
| `auto_archive_enabled` | whether the archive job archives or only evaluates (daily timer, same run also calls routing) | yes, already the case if archiving is live today |
| `lifecycle_routing_enabled` | whether `internal_run_applicant_lifecycle_routing` moves archived applicants to `deletion_review` / `retention` or only counts them | **yes. This is the switch that makes the 30-day routing operational.** Same timer run, no code or timer change |
| `retention_handoff_enabled` | only the "Übergabe" column of the Löschprüfung table in the application (`lib/office/archive-settings.ts`); no route or timer in this repository calls the handoff job | **no.** Leave `false`. Enabling it changes nothing about routing |
| `retention_deletion_enabled` | the last condition of `internal_retention_deletion_gate`, which no code path acts on (there is no deletion function) | **no. Must stay `false`** |

Consequences, stated plainly: with `lifecycle_routing_enabled = false` (check with `verify.sql` block 2 and the preview
block 0; the deployment notes of earlier releases say routing is on, the database is authoritative) archived applicants
stay in Archiv beyond 30 days and nothing reaches Löschprüfung. The release changes none of the four settings. If routing is
off in production, making the 30-day move operational is one owner-approved update of that single setting, effective at
the next daily run; it affects Office archives as well, because routing is shared. That is why it is not part of this
release. Permanent deletion needs both a future deletion function and `retention_deletion_enabled`; neither exists here.

## Coordination with the other sessions

| Object | This release | Other sessions |
|---|---|---|
| `internal_applicants_due_for_auto_archive` | redefined here | manual-resolution (`20261205130000`, uncommitted when checked) says it does **not** redefine it and leaves concluded applicants to its outcome rule; this release also skips applicants with an outcome |
| `internal_archive_applicant`, `internal_run_applicant_auto_archive`, `internal_archive_scope`, `office_list_archived_applicants`, `office_list_applicants` | not touched | redefined by manual-resolution |
| `applicant_archives` insert trigger | new, ignores source `auto_outcome` | adds that source |
| `information_request_*`, waivers, completions, Lohn count/list functions | redefined / extended here | not touched by SEC-01 B, invitation queue or BRANCH-02 as far as their migrations show |
| migration numbers | `20261206090000`, after `20261205080000`, `20261205090000`, `20261205120000`, `20261205130000` | recheck the head of each branch before merging |

Applied by hand one file at a time (as for earlier releases), each file stands alone: this migration does not need any of
the `20261205…` files, and none of them needs this one. If SEC-01 B changes execute rights of functions by name, re-run
`verify.sql` block 1 afterwards: the new functions grant only `service_role` (and `postgres`).

## Production impact preview

`production-impact-preview.sql` (read only, one transaction `read only`, counts and ids only) answers: applicants in Erledigt;
applicants with outstanding requirements (so how many leave Erledigt); applicants in Aufbewahrung and why; applicants due for
archiving (without and with the floor); archived applicants still in active queues; archived rows past 30 days; orphaned
or contradictory states. Run it first; it needs no migration.

```bash
docker exec -i supabase-db psql -U postgres -d postgres -X -v ON_ERROR_STOP=1 < docs/lohn-workflow-restructure/production-impact-preview.sql
```

Expectation to confirm from its output before approving: every applicant that leaves Erledigt (section 2) is a real open
requirement; section 5 lists the archived applicants the old code still showed; section 4 "immediately due with floor" is 0.

## Deployment (owner, after final authorization and green CI)

`M` = merge commit of PR #196 (CI on `main` green). Stop at any unexpected output. Settings verified by the owner on the
morning of the release and unchanged by it: `auto_archive_enabled=true`, `lifecycle_routing_enabled=true`,
`office_inactivity_archive_days=5`, `retention_handoff_days=30`, `retention_handoff_enabled=false`,
`retention_deletion_enabled=false`. Do not run while the daily archive run executes
(`systemctl list-timers 'powerpeople-applicant-archive*'`). Order: database, then application (the new functions are compatible
with the previous build; it just does not show the second table). The migration is applied on its own: **do not use a tool that
applies "all pending" migrations.**

**0. Preflight snapshot** (read only): timers, commit, space.

```bash
cd /home/cedric/powerpeople-onboarding && git rev-parse HEAD && git --no-optional-locks status --porcelain | head -n 20 && systemctl is-active powerpeople-onboarding.service && cat .next/BUILD_ID && echo && df -h "$HOME"
for u in $(systemctl list-unit-files 'powerpeople-*.timer' --no-legend | awk '{print $1}'); do echo "$u $(systemctl is-enabled "$u") $(systemctl is-active "$u")"; done | tee ~/lohnrestructure-timers.before
```

Expect eight timers, `powerpeople-zvoove-discovery.timer enabled active`.

**1. Existing applicant impact preview and ownership/ACL preflight** (read only; the second must end with `PREFLIGHT OK`):

```bash
git fetch origin && git diff --quiet HEAD M -- package.json package-lock.json next.config.ts deploy || echo "build inputs differ: review"
git show M:docs/lohn-workflow-restructure/production-impact-preview.sql | docker exec -i supabase-db psql -U postgres -d postgres -X -v ON_ERROR_STOP=1
git show M:docs/lohn-workflow-restructure/preflight.sql | docker exec -i supabase-db psql -U postgres -d postgres -X -v ON_ERROR_STOP=1
```

Expectations to confirm from the preview: every applicant that leaves Erledigt (section 2) has a real open requirement; section 5 lists the archived applicants the old code still showed; section 4 "immediately due with floor" is 0.

**2. Database backup and integrity check.**

```bash
(
set -euo pipefail
D="$HOME/backups/pp-before-lohnrestructure-$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -m 700 -p "$D"
docker exec supabase-db pg_dump -U postgres -d postgres -Fc > "$D/db.dump"
(cd "$D" && sha256sum db.dump > db.dump.sha256 && sha256sum -c db.dump.sha256)
docker exec -i supabase-db pg_restore --list < "$D/db.dump" | wc -l
docker exec supabase-db psql -U postgres -d postgres -X -At -c "select 'applicants',count(*) from public.applicants union all select 'archives',count(*) from public.applicant_archives union all select 'lohn_completions',count(*) from public.lohn_review_completions union all select 'waivers',count(*) from public.applicant_document_requirement_waivers union all select 'completions',count(*) from public.applicant_document_requirement_completions union all select 'info_requests',count(*) from public.applicant_information_requests" | tee "$D/counts.before"
echo "BACKUP OK $D"
)
```

Expect `sha256sum: OK`, a non-trivial `pg_restore --list` line count and `BACKUP OK`.

**3. Separate production build beside the running application** (nothing changes for users yet; expect `BUILD OK`):

```bash
(
set -euo pipefail
M=<M>
APP=/home/cedric/powerpeople-onboarding
B="$HOME/pp-build-lohnrestructure"
cd "$APP"
git fetch origin
git diff --quiet HEAD "$M" -- package.json package-lock.json next.config.ts deploy
test ! -e "$B"
mkdir -m 700 "$B"
git archive "$M" | tar -x -C "$B"
for f in .env .env.local .env.production .env.production.local; do if [ -f "$f" ]; then cp -p "$f" "$B/$f"; fi; done
cp -a node_modules "$B/node_modules"
cd "$B"
npm run build
test -s .next/BUILD_ID
test "$(find .next -type l -lname "$B*" | wc -l)" -eq 0
echo "BUILD OK $(cat .next/BUILD_ID)"
)
```

**4. Apply the migration in one transaction, then verify** (read only; compare `verify.sql` block 2 with step 1 and expect block 3 `true`/`true`, block 6 empty, block 7 `due_now = 0`):

```bash
git show M:supabase/migrations/20261206090000_lohn_nachreichung_offen_and_archive_rule.sql | docker exec -i supabase-db psql -U postgres -d postgres -X -1 -v ON_ERROR_STOP=1
git show M:docs/lohn-workflow-restructure/verify.sql | docker exec -i supabase-db psql -U postgres -d postgres -X -v ON_ERROR_STOP=1
```

**5. Switch the application and restart** (the previous build is kept):

```bash
sudo -v && (
set -euo pipefail
M=<M>
cd /home/cedric/powerpeople-onboarding
B="$HOME/pp-build-lohnrestructure"
P="$HOME/pp-next-before-lohnrestructure"
test -s "$B/.next/BUILD_ID"
test ! -e "$P"
git rev-parse HEAD > ~/lohnrestructure.previous-commit
git checkout --detach "$M"
date '+%Y-%m-%d %H:%M:%S' > ~/lohnrestructure.restarted
mv .next "$P"
mv "$B/.next" .next
sudo systemctl restart powerpeople-onboarding.service
echo "SWITCHED to $(cat .next/BUILD_ID)"
)
sleep 10; systemctl is-active powerpeople-onboarding.service; for p in /start /office/login /lohn/login; do curl -s -o /dev/null -w "$p %{http_code}\n" --max-time 30 "http://127.0.0.1:3000$p"; done
for u in $(systemctl list-unit-files 'powerpeople-*.timer' --no-legend | awk '{print $1}'); do echo "$u $(systemctl is-enabled "$u") $(systemctl is-active "$u")"; done | diff ~/lohnrestructure-timers.before - && echo 'TIMERS UNCHANGED'
```

Expect `active`, `200` three times and `TIMERS UNCHANGED` (the Zvoove discovery timer still enabled and active). Never call a job route by hand. Then `rm -rf ~/pp-build-lohnrestructure` (it holds the environment file).

**6. Post-deployment functional verification** (reading only unless stated; Mannheim operations continue untouched):

- Lohn account: dashboard card reads "Nachreichung offen"; the page shows "Hochgeladen" above "Noch nicht hochgeladen" with counts; no
  "Aktualisiert"; Archiv has no Aufbewahrung box (a notice only if legacy rows exist; its number equals preview section 3);
  Erledigt no longer lists anyone from preview section 2.
- Office account: sidebar and page read "Nachreichung offen"; dashboard has no "Zuletzt exportiert"; Belehrungen overview has
  Geschickt, Offen, Abgegeben and the Übertragungsfehler tab; an employee page still offers "Belehrung senden".
- Ordinary Office account: "Erledigt" / "Nicht erforderlich" still not offered (Administrator only).
- Optional write check, with the owner's approval and a test applicant only: resolve one outstanding requirement as Lohn.
- After the first daily archive run: `verify.sql` block 8 counts equal the earlier counts plus only the applicants due by their
  own clock; `select job, mode, evaluated, archived, routed, failed from applicant_lifecycle_job_runs order by started_at desc limit 4`
  shows `failed = 0`; settings unchanged.

## Rollback

**Never use `docs/applicant-lifecycle-v2-rollback.sql` or `docs/rollout-lcm-01-reminder2-hold/rollback.sql` after this release.** Both
replace `internal_applicants_due_for_auto_archive` with an older body and would silently undo the Lohn archive rule (and
reopen archiving of applicants with open work). Only this folder's `rollback.sql` is compatible.

Application first (never to `dd4ac97` or earlier: that would reopen the SEC-01-HF defect; use the merge commit of PR #192,
`2f4e674`, or its successor on `main` that precedes this release), then `rollback.sql`. The script restores the five
replaced functions verbatim from their original migrations, drops the new functions and the trigger and changes no
applicant data; the additive columns, the settings row and any audit rows Lohn wrote stay. The file's header lists the
effects (automatic archiving returns to the previous rule, in which open Office work does not block; consider
`auto_archive_enabled = 'false'` while rolled back, an owner decision). Tested locally: it runs, in a transaction that was
rolled back, against the migrated schema.

## Limits, stated plainly

- **Older rollback scripts are stale after this release.** `docs/applicant-lifecycle-v2-rollback.sql` and
  `docs/rollout-lcm-01-reminder2-hold/rollback.sql` replace `internal_applicants_due_for_auto_archive` with an older body and
  would silently undo the Lohn archive rule. Use this folder's `rollback.sql` instead.
- The Reminder 2 archive hold is still evaluated but can no longer change the outcome (the outstanding Infektionsschutz
  document it protects already blocks archiving). Harmless; the hold function stays.
- `skipped_in_flight` of the archive job is now almost always 0 because selection excludes in-flight applicants.
- `internal_office_lifecycle_preview` now reports the job's own selection (new key `excluded_not_due_lohn_rule`).
- Belehrungen overview (Task 8): the Exportiert box and table are gone from the Office overview (Administrator view is the same
  page). The only place with row selection and "Belehrung senden" in bulk was that table, so bulk manual invitations are no
  longer reachable there; the per-applicant invitation panel, automatic invitations, Übertragungsfehler and all export data are
  unchanged. A stale `?view=exportiert` link shows Geschickt.

- "Noch nicht hochgeladen" lists only applicants Lohn has already processed (a Lohn completion exists). Applicants waiting for
  the first Lohn review keep the Exportiert queue as before.
- An applicant that was in Erledigt and has a missing required document moves to "Noch nicht hochgeladen". That is the intended
  correction; the preview shows how many.
- Direct URLs of the Lohn applicant page for an archived applicant keep working (detail, receipts, Belehrungen documents use
  the older state function on purpose: Belehrungen are out of scope). The active tables, counters and the archive rule do
  not use it.
- The reason text stored on archives created by the job is the existing "Automatisch archiviert: keine Office-Aktivität",
  because the job body belongs to the manual-resolution session's migration. The source and timestamps are what the rule uses.
- Find-in-table on Nachreichung offen highlights names of the Hochgeladen table; the second table is searched through the
  page's search field.
- Test evidence: see the PR description.
