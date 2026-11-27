# Attribution of "Erledigt" and "Nicht erforderlich" (part of M1)

## Schema

On `applicant_document_requirement_completions` and `applicant_document_requirement_waivers`:

| Column | Content |
|---|---|
| `completed_by` / `waived_by` (existing) | actor id; set to `null` if the Auth user is deleted (unchanged) |
| `completed_at` / `waived_at` (existing) | database time of the action |
| `actor_role` (new) | `admin`, or `office` only while the separately approved restore script is in force |
| `actor_name` (new) | the account's name at the time of the action |
| `branch` (new) | the acting branch, equal to the applicant's branch at that moment |

A check constraint allows either all three new columns empty (historical rows) or all three filled and valid. No default, no backfill, no existing row rewritten.

## Write path

Only `office_complete_document_requirement` and `office_set_document_not_required` write these tables. Each, in one transaction:

1. locks the account row (`for share`), so a deactivation either committed first and is seen, or waits;
2. refuses an inactive account or a mismatched branch (`P0002`) and any non-Administrator (`42501`);
3. checks that the requirement belongs to the applicant and the branch;
4. inserts the action with `actor_role` and `actor_name` read from `office_users` and the branch compared in step 3.

The caller supplies an actor id and a branch, both taken by the server from the verified session. It cannot supply a role or a name. The database trusts the server for the id (see `security-notes.md`).

## Access and retention

- No grant changes. No browser role can read either table. The application key cannot insert, update or delete them; its existing `select` on the waiver table also covers the new columns, and the application reads only `requirement_id`.
- Rows are deleted with their requirement or applicant, as before. The staff name is retained for that lifetime, also after the account is deleted (approved).
- A repeated "Nicht erforderlich" or "Erledigt" is a no-op; the first attribution stays.
- No user interface shows the new columns.

## Tests

`office-admin-role.test.ts` ("attribution of the two document actions"): actor, role, name, time and branch; snapshot after rename, deactivation and account deletion; deletion with the applicant; historical rows and partial attribution; no read or write by other roles; a deactivation in progress. `office-authorization-guard.test.ts` pins the lock and the insert.

The broader audit ledger (M2) was not approved and is not implemented. Other Office actions still record at most a user id.
