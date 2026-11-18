# Belehrung completion PDF: recorded identity (BEL-P3 hardening)

The completion PDF names the employee by Personalnummer, read from `zvoove_links` when the PDF is rendered. The document is
immutable evidence, but the link is not: a candidate-id Personalnummer can later become a payroll number, a link can be corrected.
Anything that later attaches the PDF to a zvoove record must therefore be able to prove that the identity it resolved is the
identity the PDF states. This change records that identity with the document and provides the interface to check it.
It does **not** send anything to zvoove.

## What is recorded

`belehrung_completion_documents` (migration `20261119110000_belehrung_completion_identity.sql`):

| Column | Meaning |
|---|---|
| `rendered_personalnummer` | the exact value printed into the PDF (trimmed, non-empty). Not granted to any role; readable only inside the RPCs below |
| `rendered_personalnummer_source` | `external_payroll_employee_number` or `candidate_id` (the `zvoove_links.personalnummer_source` of the same row) |
| `identity_basis` | `open` (not finalized), `recorded` (finalized with identity), `legacy_unrecorded` (finalized before this change) |

The printed value and the recorded value come from one function (`renderedIdentity`), so they cannot differ. The renderer refuses to
produce a document without a usable Personalnummer (no "Keine Angabe" variant exists any more). The PDF layout and wording are unchanged,
so `COMPLETION_GENERATOR_VERSION` stays `belehrung-completion-pdf/1`.

Unchanged and still immutable once finalized: bytes, SHA-256, size, generator version, storage path (and now the identity). The trigger
forbids every update of a finalized row, including a backfill.

## Versioned finalize (fails closed)

* `finalize_belehrung_completion_document(uuid, uuid, text, text, integer, text)` is kept with the same signature but now always raises
  `P0005`. A build that still calls it fails closed (recorded as `finalize_failed`, object removed, retried later) instead of storing a
  document without identity.
* `finalize_belehrung_completion_document_v2(…, p_rendered_personalnummer, p_rendered_personalnummer_source)` records the identity.
* The guard trigger refuses a transition to `finalized` unless `identity_basis = 'recorded'`, and a before-insert trigger refuses any row
  that is not a fresh pending one. No path, direct SQL included, can create a finalized row without identity.

Deployment order: migrate, then deploy the application. An old application against the new database cannot finalize (closed failure,
retried). A new application against the old database fails the same way (`v2` missing). Neither stores anything wrong.

## Missing identity: `identity_unavailable`

If the applicant has no Personalnummer when the document is generated, the attempt fails with the closed code `identity_unavailable`.
Nothing is rendered or uploaded. The sweep does not retry such a document until a zvoove link exists (so there is no retry loop); after
that the normal bounded backoff applies. The Office retry always works. Office sees "wartet auf die Zuordnung einer Personalnummer aus
zvoove" instead of a generic failure. The Belehrungen Office/Lohn scope is built from the zvoove link, so an applicant without a link is
not listed at all; the state becomes visible as soon as the link exists.

## Export interface (service role only)

No names, no Personalnummer values, no storage paths are returned.

| Function | Returns |
|---|---|
| `get_belehrung_completion_export_ref(document_id)` | document/submission/applicant ids, status, dates, `pdf_sha256`, `byte_size`, `generator_version`, `identity_basis`, `rendered_personalnummer_source`, and `identity_state` (advisory) |
| `check_belehrung_completion_identity(document_id, verified_personalnummer, verified_source)` | one word: `match`, `transition_evidence_required`, `mismatch`, `no_link`, `not_recorded`, `not_finalized`, `not_found` |
| `get_belehrung_completion_storage_ref(document_id)` | storage path, SHA-256, size (finalized only; used only inside the completion module) |

TypeScript: `lib/belehrungen/completion/export-interface.ts` (`getCompletionExportRef`, `checkCompletionIdentity`,
`loadVerifiedCompletionBytes`).

`match` needs three-way equality: what the PDF states, what the caller's resolver verified, and the applicant's current link, each with its
source. Equal digits under another convention are never treated as the same identity. Only `match` permits anything.

**Candidate id to payroll number.** If the PDF was rendered under `candidate_id` and the link now holds a payroll number, the answer is
`transition_evidence_required`: a plausible, legitimate transition, but never permission by itself. Nothing in this change records
evidence, identity history or a re-issue. Those need a separate, designed process; until then such a document is simply not exportable.
It stays intact and visible to Office and Lohn.

## Legacy documents

A document finalized before this migration keeps `identity_basis = 'legacy_unrecorded'` forever. It still works for Office and Lohn
(read, download, retry state) and is not exportable (`not_recorded`). The migration changes no byte, hash, size, version or path of any
existing row and prints the number of legacy rows as a notice. Read-only check before applying it anywhere:

```sql
select status, count(*) from public.belehrung_completion_documents group by 1 order by 1;
```

## Export file name

`completionExportFilename(submittedAt, pdfSha256)` = `Belehrungsnachweis_<Berlin date>_<first 8 hex of SHA-256>.pdf`, derived from the
stored document, never stored, no personal data. Different documents of one day have different bytes and therefore different names. It is
a label, never a key (the full SHA-256 is). The Office/Lohn download name `Belehrungsnachweis_<date>.pdf` is unchanged. Storage paths are
unique per attempt and written with `upsert: false`, so no file name can overwrite anything.
