# Known issue: Office Verlauf can stay stale after a workflow transition

**Status:** documented, not fixed (a product-side fix needs separate approval). Found while investigating a recurring
E2E failure of `tests/e2e/office-applicant-workflow.spec.ts` ("full lifecycle").

## Behaviour
On the Office applicant page, a successful workflow transition updates the Prüfstatus badge and its buttons at once
(`components/office/workflow-status-controls.tsx` shows the state the Server Action returned, which the database has
already committed). The **Verlauf** list next to it is server-rendered and only updates when the router applies the
`router.refresh()` that follows the transition. In production builds that refresh was observed to intermittently never
apply (commit `00cc6c6` records the same effect for the badge and documents, and worked around it for those only). Until
the page is reloaded, the Verlauf can therefore show an older prefix of the history while the badge already shows the
final state.

## Evidence
- The transition RPC (`office_transition_applicant_workflow`) updates the status and inserts the history event in one
  function, so the history is persisted together with the status.
- CI artifacts of failing E2E attempts show the badge "Exportbereit" with only 1, 2 or 3 of the 6 Verlauf entries, in
  order, and the entry count did not change during the 8 s assertion window.

## Impact
Display only: no data is lost or wrong. An Office user sees a stale history until they reload.

## Options for a later product fix (not part of this change)
1. Render the Verlauf from client state as well (append the returned event, like the badge already does).
2. Return the new history events from the Server Action and merge them by event id.
3. Find and fix why the router drops the refresh in production builds (this would fix the same effect everywhere).

## Test mitigation
The lifecycle spec reloads the page before asserting the history, so it reads the persisted history instead of
depending on that refresh.
