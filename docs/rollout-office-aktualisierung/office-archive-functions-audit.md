# Audit: the `office_*` archive functions (no revocation, no migration)

Local schema built from all migrations of this branch; grants read with `has_function_privilege`. Nothing in
production was touched. Dependency check: `pg_proc.prosrc` search for the names plus a repository search
(`app`, `lib`, `components`, `scripts`, `deploy`, `tests`).

| Function | Grants (service_role / authenticated / anon) | Application callers | Database dependents | Decision |
|---|---|---|---|---|
| `office_archive_applicant` | yes / no / no | `lib/office/archive-service.ts` (`archiveApplicantAsOffice`, Office manual archive of not-exported applicants) | none | **needed** (redefined in `20261128120000`: refuses exported applicants) |
| `office_get_archive_states` | yes / no / no | `lib/office/archive-service.ts` (`getArchiveState`, read-only archive note on the Office detail page) | `lohn_get_archived_applicant_detail` | **needed** |
| `office_list_archived_applicants` | yes / no / no | none | `lohn_list_archived_applicants`, `lohn_get_archived_applicant_detail` | **needed** (the Lohn wrappers delegate to it) |
| `office_get_archive_overview` | yes / no / no | none | `lohn_get_archive_overview` | **needed** (Lohn wrapper delegates) |
| `office_restore_applicant` | yes / no / no | none (removed from Office) | none | **obsolete in the application** |
| `office_resolve_retention_review` | yes / no / no | none (removed from Office) | none | **obsolete in the application** |

All six are `SECURITY DEFINER`, executable by `service_role` only (never `anon`/`authenticated`), so no browser or
Office session can call them directly; Office reaches only `office_archive_applicant` (through its Server Action) and
`office_get_archive_states` (detail page).

Only tests still use the two obsolete functions, as fixtures: `applicant-archive`, `applicant-auto-archive`,
`applicant-lifecycle-v2`, `applicant-lifecycle-v2-release-safety`, `archive-deletion-review`, `archive-retention-review`,
`lohn-archive-views`, `office-activity-archive-lifecycle` (integration) and `archive-removed-from-office` (unit, asserts
they are not called).

## Post-rollout cleanup proposal (separate PR, needs explicit approval, not part of this change)

1. After the rollout is verified in production and has run for an agreed period, switch the test fixtures that call
   `office_restore_applicant` / `office_resolve_retention_review` to `lohn_restore_applicant` /
   `lohn_resolve_retention_review` (or the `internal_*` helpers).
2. Migration `revoke execute on function public.office_restore_applicant(uuid, uuid, public.branch_enum) from service_role;`
   and the same for `office_resolve_retention_review(uuid, uuid, public.branch_enum, text)`. A later migration may drop
   them once nothing references them. Keep the other four.
3. Rollback: `grant execute ... to service_role` for the two functions (bodies stay in the migration history).
4. Preconditions to verify first: `select proname from pg_proc where prosrc ~ 'office_(restore_applicant|resolve_retention_review)'`
   returns nothing in production, and no external job/script (outside this repository) calls them.
