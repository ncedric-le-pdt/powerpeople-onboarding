# The nine applicant functions of the 28.09. production note

Analysis from source and a local database only. Production was not checked.

## What is known

A note dated 2026-09-28 records nine `SECURITY DEFINER` functions executable by `anon`/`authenticated` in production (none on a fresh database), with the API reachable only on `127.0.0.1:8000` and `/rest/v1` answering 404 publicly. It names four. **The other five are not recorded**; section S2 of `production-commands.md` lists whatever is executable today.

In the migration source, every one of the four is revoked from `public`, `anon` and `authenticated` and granted to `service_role`. So any browser-role access in production is drift, not design. How it arose is unknown.

## Design intent

The applicant journey never calls the database from the browser. The server checks the applicant's resume cookie or recovery token and then calls these functions with the application key. None of the four is a token-authorized public endpoint: none verifies a session, token or `auth.uid()` of its caller.

## The four named functions, if a browser role can execute them

| Function | Intentional public access | Caller check inside | Data exposed | Change possible | Needed to abuse it | Severity if reachable |
|---|---|---|---|---|---|---|
| `create_applicant_recovery_token(email, token_hash, expires)` | no | none; takes the token hash from the caller | returns applicant id and whether the e-mail is registered | stores a recovery token chosen by the caller and consumes the applicant's own open ones | an applicant's e-mail address | **critical**: with the raw token the caller knows, the public recovery page would sign them in as that applicant |
| `update_bank_details(applicant_id, ...)` | no | applicant must be `in_progress` | none returned | replaces IBAN, account holder and tax data | applicant id (the function above returns it) | **high** |
| `update_address(applicant_id, ...)` | no | applicant must be `in_progress` | none returned | replaces address and phone | applicant id | **high** |
| `complete_documents_step(applicant_id)` | no | applicant must be `in_progress` | none | advances the step counter and activity time | applicant id | low |

**Proven on a local database** (2026-11-26, one transaction, rolled back, synthetic applicant): after granting `anon` execute on the first function and on `update_address`, an anonymous call stored a recovery token with a value chosen by the caller and returned the applicant id; the anonymous caller then changed the address; the chosen token was accepted by `consume_applicant_recovery_token`, the step the application runs when a recovery link is submitted. On a clean database `anon` has no such grant. Nothing was attempted against production.

## Which may already be closed

A function dropped and re-created by a later migration gets that migration's explicit revokes. `update_bank_details` was re-created by migrations after 28.09., so it is probably closed **if** the revokes took effect in production. `create_applicant_recovery_token` and `update_address` have not been re-created since, and `create or replace` keeps existing grants, so **assume they are unchanged until the check shows otherwise**.

## Reading the check results

For each row of section S2:

| Columns | Meaning |
|---|---|
| `set_updated_at`, `trigger` | expected, harmless |
| `security_definer` + `writes` + not `checks_caller` | unauthorized change possible: security finding |
| `security_definer` that only reads, not `checks_caller`, returning rows or ids | data exposure: security finding |
| `trigger` | cannot be called through the API |
| `checks caller` | read the body before judging |

Exposure also depends on part A2. A local-only API limits abuse to someone who can already reach the server, but does not make the grant intended.

## Remediation (not executed, needs separate approval)

One migration that revokes `execute` from `public, anon, authenticated` on each listed function and corrects the default privileges. It is independent of ADM-01 and should not wait for it if part A2 shows the API is reachable from outside.
