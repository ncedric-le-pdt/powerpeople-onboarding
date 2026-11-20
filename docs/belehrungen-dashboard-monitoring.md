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

- **Cached zvoove status.** "Wartet auf Mitarbeiter" reads `zvoove_links.resource_type` as last cached by the
  existing zvoove sync. It does not call zvoove. An applicant who was converted to an employee in zvoove stays in
  this tab until the next sync refreshes the link; conversely a stale `employee` value hides a record that is not
  actually resolvable. The tab is therefore a monitoring aid, not proof of the live zvoove state.
- **`mapping_missing` is the expected state until mappings are approved.** Production has no approved OSH catalog
  mappings yet, so every pending OSH record is listed under OSH-Fehler with reason `mapping_missing`. This is
  correct, not a defect: the records cannot be exported until an operator approves a mapping (BEL-P4 approval
  flow). The tab count will fall as mappings are approved.
- **Exportiert follows the current cycle.** An applicant leaves Exportiert only when the current cycle is
  `invited` or later. A new `pending` renewal cycle, or an email correction that revokes the invitation, puts the
  applicant back under Exportiert. Failed, unknown and in-flight sends never change the cycle.
- **Provider acceptance is not delivery.** "Vom E-Mail-Anbieter angenommen" means the provider accepted the
  message. Only an Office confirmation of an unknown send is shown as delivered.
- **Package 3 `block_reason`** (OSH manual controls) is not shown in OSH-Fehler; surfacing it is a follow-up once
  that package is merged.
