# Belehrungen -> zvoove OSH: mapping approval, export and scheduler

Scope: how the two Belehrungen (Sicherheitsbelehrung, Folgebelehrung Infektionsschutz) get from a
completed submission to the employee's OSH records in zvoove, and what must be true before a single record
is written. Everything below is **off by default in the code**: merging or deploying activates nothing.
Production state (see "Production state" below): the export gate is enabled, the timer is active and two mappings are
approved.

## What is sent

`POST /temp-staffing-de/v1/employees/{id}/osh` with a one-element array
`{ oshType, key, validFrom, validTo }` per training: `validFrom` is the pass date (Berlin calendar day of
the stage's `passed_at`), `validTo` the renewal date of that training, both taken from the immutable
submission. No file, no notes, no reminder flag. zvoove has no DELETE for OSH records and no idempotency key,
so a wrong record cannot be taken back: that is why the gates below exist.

## Gates (all must hold, in this order)

1. `BELEHRUNGEN_OSH_EXPORT_ENABLED=true` in the application environment. Unset = the job reads nothing from and
   sends nothing to zvoove.
2. An **approved mapping** for the training in `belehrung_osh_mappings`. The table is empty on a fresh
   installation; no key is hardcoded, assumed or defaulted anywhere. Production has two approved mappings. A row without an approval event is ignored.
3. The person is an employee in zvoove. A person who is still a candidate waits.
4. Duplicate and uncertainty rules (see the job's header): the employee's records for the period are read
   first and an identical record is adopted instead of written; an uncertain write is reconciled only on an
   exact match and otherwise stays `reconciliation_required`, never re-sent.

## Mapping approval (operator, two explicit steps)

Run on the application server, against the loopback app. Needs `BELEHRUNGEN_OSH_OPERATOR_SECRET` (set in
`.env.local`, app restarted). `status` and `catalog` only read (`catalog` reads the live zvoove catalog:
a read-only GET that needs the owner's go-ahead like any production read). `propose`, `approve` and `revoke`
write only to PowerPeople's own audit and mapping tables, **never to zvoove**.

```bash
node scripts/belehrungen/osh-mapping.mjs status
node scripts/belehrungen/osh-mapping.mjs catalog --type safety
node scripts/belehrungen/osh-mapping.mjs catalog --type health
# read the catalog and decide which entry means which Belehrung. Do not take a key from memory.
node scripts/belehrungen/osh-mapping.mjs propose --training sicherheit --type safety --key <key> --by "<name>"
# prints the proposal id and the exact approval sentence, e.g.
#   Ich genehmige die Zuordnung sicherheit -> safety <key> (<catalog name>)
node scripts/belehrungen/osh-mapping.mjs approve --proposal <id> --by "<approver>" --statement "<that sentence>"
```

`approve` re-reads the catalog (the entry must still exist with the same name), checks the proposal is the
newest one of its training, and refuses unless the sentence matches character for character. A mapping that is
already active is never replaced silently: `revoke --training <t> --by <name> --reason <why>` first (this
stops that training's export at once; records already exported are unaffected).

### Audit record

Every step is an immutable row in `belehrung_osh_mapping_events` (no update, delete or truncate): type, training,
OSH type, key, the catalog's own entry name and its sha256, actor name, time (database clock), the approval
sentence, and for a revocation the reason. The mapping row points at its approval event. The approver is the
name the operator supplies: the internal route has no individual login, so this is a tamper-evident record of the
decision, not an identity check.

### Findings of the earlier live investigation (13 Nov 2026, test employee 100006887)

Reported by the owner from a manual investigation against production zvoove; the repository cannot reproduce
it (no sandbox exists), so treat it as evidence supplied by the owner, not as a test result.

- `GET /v1/employees/{id}/osh` -> 200 with four existing records. `PUT` -> 200; a PUT carrying one record kept
  the others; `reminder` true -> false persisted and was restored. `notes` sent by PUT answered 200 but did not
  persist. `POST` had not been run at the time of this investigation (the export job has since POSTed; see "Production state"). No DELETE is documented.
- Catalog (names as read by the owner): **Safety / 4** "jährliche Sicherheitsbelehrung (Grundunterweisung)";
  **Health / 2.1** "Folgebelehrung § 43 Abs. 4"; **Health / 3** "Belehrung Infektionsschutz".

What the OpenAPI document (`temp-staffing-germany.json`) adds:

| | GET | POST | PUT |
|---|---|---|---|
| Body | `validOn` (date, default today) | array of `{oshType, key (max 10), validFrom, validTo?, reminder?, notes (max 50)?, files?}` | array of the same plus `id` (notes without max length) |
| Result | records valid on `validOn` | 201, `int[]` of the new ids | 200 |
| Semantics | **only records valid on that date**: expired or future records are not returned by default | creates; nothing documents a uniqueness rule or a duplicate refusal | updates by `id`; nothing documents whether an omitted field is cleared, or whether records missing from the array are kept (the owner's test says they were) |

Consequences already built in: the export reads with `validOn` = the period's own start date before every
POST; it sends no notes and no files; a PUT is never used by the export.

Candidate mapping (each is a **candidate for the approval flow above, not a seeded or assumed mapping**):

| Training | Candidate | Fit |
|---|---|---|
| Sicherheitsbelehrung (Grundunterweisung) | Safety / 4 | The catalog name matches the training's name and its "jährliche" cadence. |
| Folgebelehrung Infektionsschutz | Health / 2.1 "Folgebelehrung § 43 Abs. 4" | Matches the recurring employer instruction of § 43 Abs. 4 IfSG (the repeat Belehrung our video covers). |
| *(not exported)* | Health / 3 "Belehrung Infektionsschutz" | The initial Infektionsschutz-Belehrung (the one applicants upload as a document today). This export must NOT write it: do not propose Health / 3 for the Folgebelehrung. |

Before approving, the operator reads the live catalog (`catalog --type health`), and the owner confirms with the
people who maintain the employee records which key their Folgebelehrung actually uses.

### Still ambiguous (do not approve or enable writes before these are answered)

1. **New record (POST) or update (PUT) at renewal.** The documents do not decide it. `validFrom`/`validTo` and the
   "valid on a date" read suggest a history of records per instruction, which points to POST. But the old
   record's `reminder` flag would keep reminding after the renewal unless it is switched off, and the export
   deliberately never PUTs. Needed: the shape of the four existing records of the test employee (keys, validFrom,
   validTo, reminder only; no personal data): does the same key appear several times with different dates (history)
   or once (updated in place)? Until then the export only POSTs, never replaces, and never touches an older record.
2. **`reminder` on the new record.** The export sends none. Whether zvoove should remind HR about the new record
   is a business decision.
3. **Renewal interval: decided, not open (owner, 2026-11-18).** PowerPeople renews BOTH trainings every
   **12 months**, deliberately stricter than the statutory minimum for the Folgebelehrung (§ 43 Abs. 4 IfSG: after
   starting the activity and then every two years, https://www.gesetze-im-internet.de/ifsg/__43.html). One setting
   (`belehrung_settings.renewal_interval_months`, 12) is the single server-side source: the grading function stores
   `renewal_due_on` per stage, the submission copies it, and the export's `validTo`, the renewal job, the proof PDF
   and the Office views all read those stored dates, so they agree. Tests assert 12 months for both trainings.
   Remaining step: the interval's *review* is still not recorded (`renewal_interval_reviewed_at` is empty), which
   the renewal automation requires; recording it is a data change, separate from the interval itself.
4. **POST has run, once per record, in production (2026-11-19/20).** Six records for three employees were created
   by the worker and read back with GET on 2026-11-20: correct type, key, name, `validFrom` and `validTo`, no
   notes, no reminder, no duplicates. Not yet known: whether zvoove refuses a duplicate or an overlapping period
   (the worker never sends one: it reads first and adopts an identical record). The Safety record's `id` was `1`
   for all three employees while the Health ids were large and distinct: the Safety id is a number per employee
   (a position in that employee's list), not a global id. It is stored as returned and only ever used together
   with the employee id.
5. A typo cannot be approved: the approval step re-reads the live catalog and refuses a (type, key) that is not there with the same name.

## Scheduler

`deploy/systemd/powerpeople-belehrung-osh-export.{service,timer}`, installed by hand (see
`deploy/systemd/README-belehrung-osh-export.md`): every **10 minutes** it POSTs to the loopback route with
`BELEHRUNGEN_OSH_CRON_SECRET`. Installing it does not enable writes; with the gate off it answers
`{"enabled":false}`. It is not part of the zvoove discovery scheduler. Five minutes is a recurring fallback, not
a promise that every export finishes within ten minutes.

### What one run does

1. Queue: every submitted training gets one ledger row (`belehrung_osh_exports`, unique per submission and
   training). The completion itself never depends on zvoove: the row is created by the job from the immutable
   submission, so a zvoove outage cannot lose or delay the completion, only the transfer.
2. Examine up to 50 rows, fairly (never-examined first, then least recently examined, then oldest) and write for
   at most 25 of them. A row that waits (still a candidate, identity blocked, no approved mapping, link
   unreadable) is marked as examined and moves behind the rest, so waiting rows cannot starve an employee further
   back in the queue and a large backlog is worked off over several runs.
3. For each row: approved mapping, live identity (see below), claim (atomic, one worker per row), pre-read of the
   employee's OSH records, POST (or adopt an identical record), record the zvoove id. One row that fails or throws
   never stops the others.
4. Reconciliation sweep of rows whose write outcome was uncertain (read-only toward zvoove).

Limits and their basis (measured from the production host on 2026-11-20, read-only: median GET 62 ms for the
candidate lookup, 88 ms for the employee lookup, 189 ms for the OSH list): a write attempt costs about 1 s
including the database, a waiting row about 0.2 s. A full run is therefore about 25 s, at most about one zvoove
request per second. No new row is started after 100 s and the HTTP call is cut off after 170 s, so a slow zvoove
cannot make a run overlap the next one; overlap is anyway prevented by systemd (one instance of a oneshot unit)
and by the database claim. Capacity: 25 write attempts per run, 300 per hour (150 applicants with two trainings).

### Candidate that becomes an employee (no second export needed)

The job does not trust the cached `zvoove_links.resource_type`. On every pass it asks zvoove (the existing
resolver): the candidate record first, the employee record only after a genuine 404, and the result counts only
if the stored Personalnummer verifies. For a link whose Personalnummer comes from the candidate id, the same-id
match alone does not prove that the new employee record belongs to this person, so the employee's own payroll
number must equal the Personalnummer. Absent = "identity not verified", different = "identity mismatch": no write,
the reason is stored and Office sees it; the block lifts by itself as soon as zvoove shows a matching record.
A verified employee is written. The cached link (`zvoove_links.resource_type`) is deliberately **not** updated
by this job: the receipt and document exports start their identity lookup from it, and a cached `employee`
would make them try the employee record first, which can send an Einreichungsnachweis to the employee file route
instead of the candidate PE Kontakt while the original candidate record is still readable. Only those exports'
own claim-fenced reconcile changes it. Consequence: Office views that read the cached type (for example "Wartet
auf Mitarbeiter") can lag until the OSH export row turns `exported`, which for a verified employee happens within
one run. The Belehrungsnachweis (completion PDF) export keeps its own rule: candidate PE Kontakt only, blocked
after conversion; OSH dates and PDFs stay separate. A test fails if any OSH module starts writing the link.

### Retry

A `failed` row (zvoove certainly stored nothing) is retried with backoff: 5 min, 15 min, 1 h, 3 h, 6 h, at most 6
automatic attempts (about 10 hours). After that it stays `failed`, is shown as exhausted, and only a person can
retry it (manual controls). An uncertain outcome is never retried: it becomes `reconciliation_required` and
resolves only when exactly one identical record exists in zvoove.

**Record identity is by attributes, never by id.** zvoove's OSH record `id` is not unique: the Safety records of
different employees all report `id` 1 (verified read-only in production, 2026-11-21), and nothing guarantees a new
record a new id. After an ambiguous POST the worker therefore re-reads the verified employee's OSH records for the
period's own date and looks for an EXACT record (same type, key, validFrom and validTo). Because the pre-write read
proved that no exact and no same-slot record existed, exactly one exact record afterwards is the export (its id is
only stored). Several exact records, a same-slot record with another validTo, no exact record after the bounded
read-backs, or a failing read-back all end at `reconciliation_required`. The reconciliation only reads; it can never
send a second POST. Implementation: `reconcileOshAfterAmbiguousWrite` in `lib/zvoove/outbound/osh-export-service.ts`.

### Immediate processing

Right after a completion the portal action starts one small, bounded run (5 write attempts, 10 rows, 30 s) after
the response. It uses the same ledger, claim and rules. If it is skipped, fails, or the person is still a
candidate, the timer does the work.

### Renewal: POST or PUT (finding, not implemented)

The OpenAPI document describes each OSH entry as a dated record (`validFrom`, `validTo`, `reminder`) and the list
as "valid on a date". The production read-back confirms that a POST creates one new dated record per training and
leaves the other records alone. A PUT identifies a record by `id` and rewrites it, which would erase the proof of
the earlier instruction. For a renewal, POST of a new record with the new `validFrom` is the consistent choice and
is what the worker already does (a different `validFrom` is a different slot). Not verified, therefore no renewal
write is implemented: whether zvoove accepts overlapping periods (a renewal passed before the old `validTo`) and
how the Safety per-employee ids behave when a second Safety record exists. The renewal interval stays 12 months.

## Tests

Unit (mapping approval, operator route, export service retry/uncertain/duplicate/missing-mapping paths, systemd
units) and database integration tests (audit immutability, approval function, state machine). No test talks to
the real zvoove: no sandbox exists. The automated tests never write to production; the only production writes are
the job exports listed under "Production state".

## Production state

As of 2026-11-20, from the latest production investigation reported by the owner. Only the mappings were
independently read back by this repository's author (`osh-mapping.mjs status`, read-only, same day).

Established by the latest investigation:

- `BELEHRUNGEN_OSH_EXPORT_ENABLED` is enabled and the timer runs every 15 minutes (the version-controlled unit now says 10 minutes, the owner's target after the Package 3 rollout; the installed unit changes only when the new file is installed on the server).
- Two mappings are approved and none was revoked: Sicherheit -> safety / 4, Folgebelehrung -> health / 2.1
  (approved 2026-11-19, audit events recorded). This was read back from production.
- The job has completed six POST exports with HTTP 201 across three employees. The job only ever POSTs
  (`zvoovePostJson`); it contains no PUT. The earlier 13 Nov PUT test on the test employee was a separate manual
  investigation.
- Candidate-to-employee reconciliation operates automatically: a pending record of an applicant who has become an
  employee in zvoove is resolved by the job's live lookup and exported (the cached `zvoove_links.resource_type`
  is not what decides it).

Not yet verified:

- Not all six remote OSH records have been independently read back with GET. Earlier, the owner visually confirmed
  two records in zvoove (one per training); this is not a read-back of the other four. An HTTP 201 shows zvoove
  accepted the write, not that each stored record matches the intended dates.
