# Belehrungen completion PDF: where in zvoove can it go? (investigation record)

**Status: no destination verified; nothing implemented; no document is uploaded.** Facts below come from the OpenAPI
document and from owner-authorized, GET-only production reads of employee 100006887 on 2026-11-18 (run on the server by
the coordinator session; key never shown; reports redacted: no names, subjects, contents or file names).

## Verified by the reads

| Request | Result |
|---|---|
| `GET /temp-staffing-de/v1/employees/{id}/contacts` | 200, 17 records. Fields: `id`, `subject`, `createdAt`, `completed`, `dispatcher`, `direction`, `card`, `articleId`, `content`. **No type, category or file field.** All subjects are free text (no short codes). |
| `GET /temp-staffing-de/v1/candidates/{id}/contacts/overview` | **404** for this number: the candidate endpoints do not accept this employee id. A matching number would not prove identity anyway. |
| `GET /temp-staffing-de/v5/employees/{id}/documents` | 200. **`PageNumber` is zero-based** (omitted = 0, default `PageSize` 40). A first attempt with `PageNumber=1&PageSize=50` returned an empty `data` while `totalRecords` was 47: that was the second page, not an API fault. Page 0 holds records with `contactId` + `contactDbId` (on every record), `fileName`, `employeeId` (echoes the request), `billingMonth`/`billingYear`, `createdAt`, `documentGroupName`/`documentGroupId`/`documentGroupDbId` (nullable). Groups seen on page 0: Lohnabrechnungen, abgelaufene Unterlagen, Änderungsvereinbarung, none. No Belehrung or Infektionsschutz group among those 40; the other 7 records were not inspected. |

## What follows

- A file in the employee document list is **a file attached to a contact** (`contactId` + `contactDbId`). The list is a
  view of those files and the only category signal is the *document group*.
- Nothing shows a "PE" contact type for an employee: the employee contacts list carries no type, and the candidate
  endpoint (where `contactTypeId` exists) answers 404 for this id. The existing receipt export's assumption that a
  converted employee's PE Kontakt stays reachable through the candidate endpoints is therefore **unconfirmed** (for
  this employee it fails with 404).
- Documented employee upload: `POST /temp-staffing-de/v1/employees/{id}/files` (multipart `File`; optional
  `Description`, `DocumentCategoryId`, `ValidFrom`, `ValidTo`, `CreatedAt`, `Operator`), response `contactId` +
  `contactDbId`. It creates a file on a contact and it appears in the document list. Whether it is the right home for
  the proof is open.

## Still unverified (each needs a decision or a further authorized read; no write test without explicit approval)

1. Which document group / `DocumentCategoryId` the Belehrung proof belongs to, and whether it must be created in zvoove
   (the groups of the 40 inspected records do not include one).
2. What contact the upload creates and how that contact is classified (no type is readable for employees).
3. Candidate-versus-employee linking for converted employees (the candidate endpoint returned 404).
4. The remaining 7 document records (page 1 at size 40) have not been looked at.

## Consequence for existing code

`lib/zvoove/outbound/employee-document-adapter.ts` reads the employee document list **without any paging
parameter**: it sees only the first 40 records. For an employee with more than 40 documents (the test employee has 47)
the before/after comparison it uses to reconcile an uncertain upload cannot see everything. Any employee-side export
that relies on it (and any future Belehrung PDF export) must page from `PageNumber=0` through `metadata.totalPages`.
This is not changed here.
