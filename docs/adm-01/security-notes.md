# ADM-01 security notes

## 1. What protects Administrator accounts

Privileges on `public.office_users` after M1 (table owner: `postgres`):

| Role | Can |
|---|---|
| `anon` | nothing |
| `authenticated` | read `id, full_name, branch, role` of its own active row |
| `service_role` (application secret key) | read all columns; insert and update `id, full_name, branch`; no delete, no write on `role` or `deactivated_at` |
| `postgres`, `supabase_admin` | everything |
| members of `pg_write_all_data` | write all columns by privilege (no such member is created by this project) |

The trigger `guard_office_admin_rows` refuses every insert, update or delete that involves an `admin` row unless the writer is `postgres` or `supabase_admin`. It is needed because the column privileges alone would let the application key rename an Administrator row, change its branch, or re-point it to another login by updating `id`.

## 2. What it does not protect against

| Holder | Can still |
|---|---|
| Database owner or superuser (`postgres`, `supabase_admin`), including anyone who can `docker exec` into the database container | everything, including disabling the trigger |
| Application secret key, via the Auth Admin API | change an Administrator's password or e-mail and sign in as them; delete the Auth user, which removes the row through the foreign key |
| Application secret key, via database functions | call any function with an Administrator's user id as actor. The database trusts the actor id the server passes |
| Holder of the JWT signing secret | issue a token for any user id |
| Application secret key, on ordinary Office accounts (unchanged from before M1) | create Office accounts, change their branch, or re-point their `id` |

So the trigger prevents role escalation and tampering through ordinary data writes. It is not a defence against a leaked secret key. Protect that key, and treat a leak as a compromise of every staff account.

## 3. Session behaviour

- Role, branch and deactivation are read from the database on every request. Nothing about them is taken from token claims.
- Deactivation takes effect on the next request: the own-row policy hides the row and every privileged function refuses the id.
- An already issued token is still accepted by Auth until it expires (up to `GOTRUE_JWT_EXP`). It grants nothing in the application or in the database, because no browser role can execute any application function or read any other table.
- **Requests already in progress.** Deactivation is not retroactive, and it does not interrupt work that has started:
  - "Erledigt" and "Nicht erforderlich" lock the account row. An action either completes before the deactivation commits or is refused.
  - Other database functions check the account when they run, without a lock. One that passed its check just before the deactivation committed can still finish.
  - A request that performs several steps does not re-check every step. After a claim was taken, the external transfer to zvoove, the e-mail send and their settlement (`office_finalize_*`, `zvoove_export_finalize_attempt`, result recording, the manual OSH audit row) can still complete.
  - Every later request is refused.
- Pages use `getSession()` for display scoping. After a sign-out elsewhere, an unexpired token can still render pages on client navigation until it expires. This predates ADM-01 and does not apply to deactivation.

## 4. Operations that rely on the server session alone

These functions receive no acting account, so the database cannot revalidate who is asking. It compares the record's branch with the branch passed by the server; the server verifies the account on every request.

- Mutations: `office_retry_belehrung_completion_export`, `office_retry_document_rejection_notification`, `office_record_document_reminder` (records an e-mail already sent), and the manual OSH export (authorized by `office_authorize_belehrung_osh_exports`, then written by the export job functions). Receipt generation retry is checked in application code.
- Reads: the `office_get_*` and `office_list_*` functions except those that take a user id, and document downloads (application code).

All of these predate ADM-01. Adding an acting-account parameter to the mutations is possible follow-up work. No privileged mutation introduced by ADM-01 lacks a database check.

## 5. Observed outside ADM-01

On a fresh local database, default privileges give `anon` and `authenticated` the `TRUNCATE` privilege on many existing tables. Row security does not cover `TRUNCATE`. The HTTP API offers no truncate operation, so it needs a direct SQL session as one of those roles. M1 removes it from `office_users` only. Check section S5 of the production output.

Another branch's applicant on the ZIP export route is refused with HTTP 500 rather than a 4xx, because the workflow lookup throws on "not found". No data is returned. Unchanged by ADM-01.

## 6. Open items

- No second factor for Administrators (deferred by decision).
- Production grants are unverified (`production-commands.md`, part A1).

## 7. Production network exposure (part A2, run and reported by the owner, 2026-11-26)

| Component | Listens on |
|---|---|
| Supabase gateway | `127.0.0.1:8000` |
| PostgreSQL | `127.0.0.1:5432`, `[::1]:5432` |
| Pooler | `127.0.0.1:6543`, `127.0.0.1:5433` |
| PostgREST | Docker network only; anon role `anon`, schemas `public, graphql_public` |
| Next.js | `127.0.0.1:3000` |

The active virtual host forwards `/` to the application and `/storage/v1/` to the gateway; no REST proxy or public database listener was identified. This supports that nothing outside the server, Vercel included, can reach the database or its API through the inspected configuration. No listener on 8443 was returned (the same command covered it). This says nothing about grants: a wrong grant remains usable by anything that can reach the loopback gateway or the Docker network.
