# Belehrungen dashboard & monitoring

Office: `/office/belehrungen`. Lohn (read-only): `/lohn/belehrungen`. Migration:
`20261120170000_belehrungen_dashboard_monitoring.sql`.

## Exportiert

"Exportiert" lists applicants **awaiting their first provider-accepted invitation**: confirmed zvoove export and a
current Belehrung cycle that is missing or still `pending`. The moment the email provider accepts an invitation
(`office_finalize_belehrung_send`, or Office confirms an `unknown` send as delivered) the cycle becomes `invited`
and the applicant leaves Exportiert (list and count) and appears in Geschickt. Failed, unknown and in-flight
attempts never change the cycle, so those applicants stay in Exportiert and stay actionable (re-invitation,
resolving an unknown send). A corrected email address revokes the invitation and returns the cycle to `pending`:
the applicant is back in Exportiert. The applicant's export status elsewhere is untouched, and the main Office
applicant "Exportiert" filter is a different list that this change does not alter.

Geschickt / Noch offen / Abgegeben are unchanged. The invitation history is never filtered.

## Monitoring tabs (Office and Lohn, read-only)

| Tab | One row per | Source |
| --- | --- | --- |
| Einladungen | invitation (newest first) | `belehrung_invitations` + latest `belehrung_invitation_sends` |
| Wartet auf Mitarbeiter | applicant | submitted cycle + `pending` OSH records + zvoove link still a candidate / unresolved |
| OSH-Fehler | OSH export record | `failed`, `reconciliation_required`, missing/unapproved mapping, changed identity |

Wording: a provider acceptance is shown as "vom E-Mail-Anbieter angenommen (Zustellung nicht bestätigt)". Only a
manual Office confirmation of an unknown send is called "als zugestellt bestätigt".

OSH-Fehler reasons (priority order): `reconciliation_required`, `mapping_missing`, `mapping_invalid` (a mapping row
without its approval event), `identity_changed` (the employee id of the last claim no longer matches the applicant's
zvoove link), `export_failed`. Rows carry the stored closed error code and an actionable explanation. There are no
retry or write controls.

A failed monitoring loader is an explicit error state in the page, never an empty list. A failed summary or card list
throws to the route error boundary (unchanged behaviour).

## Database

All list/summary logic lives in `internal_belehrung_dashboard_*` functions that no API role can execute. Office RPCs
(`office_get_belehrungen_summary`, `office_list_belehrungen`) keep their names and the caller-supplied branch.
Lohn RPCs (`lohn_get_belehrungen_summary`, `lohn_list_belehrungen`) take only the Lohn user id, resolve the branch
from `lohn_users` and fail closed (`42501`) otherwise. Nothing writes. No email address, token or provider message
id is returned.

## Known limitations and expected states

- **Cached zvoove status.** "Wartet auf Mitarbeiter" reads `zvoove_links.resource_type` as cached in PowerPeople.
  The dashboard never calls zvoove. The cache is created as `candidate` when a candidate is imported and is
  rewritten only by `zvoove_export_reconcile_link_resource`, which runs inside an Office-triggered zvoove export
  when the live identity lookup finds the resource changed. No timer refreshes it, and the zvoove discovery timer
  only lists new candidates and does not touch existing links. A candidate converted to an employee therefore
  stays in this tab until that applicant is exported again, or until the OSH export job (when it is enabled)
  looks the record up live and writes its OSH records, which removes it from the tab. The tab is a monitoring
  aid, not proof of the live zvoove state.
- **`mapping_missing` means no approved row in `belehrung_osh_mappings` for that training.** The dashboard checks
  the same table and the same approval condition as the export (`getValidatedOshMapping`: a row with an approval
  event). Whether production has approved mappings must be read from production (`osh-mapping.mjs status`);
  this document does not assume either state. An unapproved legacy row is `mapping_invalid`.
- **Exportiert follows the current cycle.** An applicant leaves Exportiert only when the current cycle is
  `invited` or later. A new `pending` renewal cycle, or an email correction that revokes the invitation, puts the
  applicant back under Exportiert. Failed, unknown and in-flight sends never change the cycle.
- **Provider acceptance is not delivery.** "Vom E-Mail-Anbieter angenommen" means the provider accepted the
  message. Only an Office confirmation of an unknown send is shown as delivered.
- **Package 3 `block_reason` and "Gesperrt".** A pending or failed OSH record that Package 3 holds back
  (`belehrung_osh_exports.block_reason` set) is listed in OSH-Fehler as **Gesperrt**, separate from a plain
  failure, with a short German sentence for each known reason. It is one row per record: a record that is blocked
  and also failed is shown once, as Gesperrt (the block is the actionable cause). Precedence: reconciliation
  required, no or invalid mapping, changed identity, then blocked, then failed. The block sentence is shown on
  every listed row that carries a reason, whatever its problem reason. A blocked record is no longer "waiting
  for the employee", so it does not count under Wartet auf Mitarbeiter; an applicant with another, unblocked
  pending training still does. The counts use the same rule as the lists. Before Package 3's migration
  (`20261120150000`) is deployed the field is empty and nothing is blocked; the migration reads the column through
  the row's JSON form, so it applies with or without it. The vocabulary is four identity codes; an unknown value
  shows a generic sentence. Raw codes are never displayed.
- **Wartet auf Mitarbeiter** carries the hint "Mitarbeiterstatus laut letzter zvoove-Synchronisierung."
