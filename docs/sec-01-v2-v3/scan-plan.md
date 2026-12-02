# Scan of already-stored uploads: resource-bounded, read-only plan

**Status: prepared, not executed.** Nothing here has been run against production. Running it needs the owner's approval.

## Why

Uploads confirmed before this change were only checked for size and declared type. The new content check
(`lib/uploads/file-content.ts`) applies to new uploads only. This scan answers one question with aggregate numbers:
how many stored files would the new check refuse, and of which kind. It decides whether anything needs follow-up. It
changes no document and no status.

## Tool

`scripts/sec-01-v3/scan-stored-uploads.mjs`, tested in `tests/unit/sec-01-v3-scan.test.ts`. It imports the production
check itself, so the verdicts equal what a new upload would get.

## Safety properties (each is covered by a test)

| Property | How |
|---|---|
| Read-only | Only `select` on `applicant_documents` and `storage.download`. The script never calls insert, update, delete, upload or rpc |
| Aggregate output only | Prints counts by MIME type, size band, verdict, rejection reason and document type. No applicant, file name, path or row id appears in any output |
| Dry run first | Without `--download` it counts rows and fetches nothing |
| Cannot hit the wrong system | `--confirm-host` must equal the host of `SUPABASE_INTERNAL_URL` exactly |
| One object in memory at a time | Sequential, at most 10 MB (the upload cap) held at once; larger objects are counted, not fetched. No image or PDF decoding happens: the check reads headers and structure only |
| Bounded per run | `--limit` (default 200, hard maximum 5,000), a byte budget (default 500 MB), 250 ms pause after every object |
| Resumable | Keyset cursor on the row id in a local file with mode 600. The cursor never reaches the output |
| Superseded versions skipped | Included only with `--include-superseded` |

## Resource estimate

Bytes read are at most `rows × file size`. At the 9 MB default cap and 200 rows that is under 1.8 GB worst case, but the
500 MB byte budget stops a run first, so a run is at most 500 MB of Storage reads, with a peak of one object in memory
(about 10 MB) plus Node's own ~60 MB. At 250 ms per object, plus the transfer, 200 files take about 1 to 3 minutes. The
real file count is not known; step 1 prints it.

## Procedure (when approved)

1. Run on the application server, as the application user, off peak, outside the daily timer windows.
2. `--confirm-host <host>` dry run. Record the row count and the size bands.
3. `--download --limit 50`. Check that memory stays flat (`ps`) and the output holds no identifying values.
4. Repeat with the default limit until the output says `"complete": true`. Add up the batches.
5. Keep the aggregate output in the ticket. Delete the cursor file.

Stop at once if the database or Storage latency rises, or if any run reports `objectMissingOrUnreadable` above a few
percent (that would be a separate storage problem).

## Reading the result

| Field | Meaning | Follow-up |
|---|---|---|
| `verdicts.rejected` with `type_mismatch` | Stored file is not the declared type | Separate ticket: an Office review of those document types, by count first |
| `rejectionReasons.damaged` | Truncated or unstructured file | Office already sees unreadable files when they open them. Compare the count with the known rejects |
| `imagesAbovePixelLimit` | Would exceed the 50 MP limit | These are the files the Zvoove export could not process |
| `sizeMismatch` | Stored size differs from the recorded size | Storage integrity question, not an upload question |
| `unsafeStoredFilename` | Stored name would be changed by the new sanitiser | Already handled: exports sanitise at write time |

The scan never repairs, deletes or hides a document. Any action on a flagged class is a decision for later, with the
counts in hand and without listing individual applicants.
