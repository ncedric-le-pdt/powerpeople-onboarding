# Belehrungen -> zvoove OSH: mapping approval, export and scheduler

Scope: how the two Belehrungen (Sicherheitsbelehrung, Folgebelehrung Infektionsschutz) get from a
completed submission to the employee's OSH records in zvoove, and what must be true before a single record
is written. Everything below is **off by default**. Nothing here is activated by merging or deploying.

## What is sent

`POST /temp-staffing-de/v1/employees/{id}/osh` with a one-element array
`{ oshType, key, validFrom, validTo }` per training: `validFrom` is the pass date (Berlin calendar day of
the stage's `passed_at`), `validTo` the renewal date of that training, both taken from the immutable
submission. No file, no notes, no reminder flag. zvoove has no DELETE for OSH records and no idempotency key,
so a wrong record cannot be taken back: that is why the gates below exist.

## Gates (all must hold, in this order)

1. `BELEHRUNGEN_OSH_EXPORT_ENABLED=true` in the application environment. Unset = the job reads nothing from and
   sends nothing to zvoove.
2. An **approved mapping** for the training in `belehrung_osh_mappings`. The table is empty; no key is
   hardcoded, assumed or defaulted anywhere. A row without an approval event is ignored.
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
  persist. `POST` has never been run. No DELETE is documented.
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
3. **Renewal interval per training (statute checked 2026-11-18).** § 43 Abs. 4 IfSG
   (https://www.gesetze-im-internet.de/ifsg/__43.html): the employer instructs the persons doing the activities of
   § 42 Abs. 1 Satz 1 or 2 after they start and then **every two years**, and must document participation. So the
   Folgebelehrung (zvoove Health / 2.1) renews after **24 months**, not 12. The Sicherheitsbelehrung is "jährlich"
   according to the zvoove catalog name (Safety / 4): 12 months; the business owner confirms that and its
   legal basis. The code still uses ONE 12-month interval for both (`belehrung_settings.renewal_interval_months`,
   unreviewed), computed when a stage is passed. Writing dates before this is split would give Health / 2.1 a
   `validTo` one year too early (and make the reminders and the renewal job fire a year early), so date
   synchronization must stay off until the interval is per training. Needed: two settings (or a per-training
   column), set by a reviewed migration, used by the grading function, with the existing per-stage
   `renewal_due_on` and the immutable submission carrying the right dates.
4. **POST has never run.** Whether zvoove accepts the exact body, persists `notes` on POST, or refuses a duplicate
   is unknown. The first write needs an explicit approval and a dedicated test employee, with a backup and a
   read-back like the earlier PUT test.
5. A typo cannot be approved: the approval step re-reads the live catalog and refuses a (type, key) that is not there with the same name.

## Scheduler

`deploy/systemd/powerpeople-belehrung-osh-export.{service,timer}`, installed by hand (see
`deploy/systemd/README-belehrung-osh-export.md`): every 15 minutes it POSTs to the loopback route with
`BELEHRUNGEN_OSH_CRON_SECRET`. Installing it does not enable writes; with the gate off it answers
`{"enabled":false}`. It is not part of the zvoove discovery scheduler.

## Tests

Unit (mapping approval, operator route, export service retry/uncertain/duplicate/missing-mapping paths, systemd
units) and database integration tests (audit immutability, approval function, state machine). No test talks to
the real zvoove: no sandbox exists and none of the writes has ever been run against production.
