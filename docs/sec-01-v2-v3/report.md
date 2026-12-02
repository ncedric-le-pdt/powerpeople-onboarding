# SEC-01 V2 (dependencies) and V3 (uploads and ZIP), 2026-12-01

Branch `PP.Cedric/sec-01-v2-v3-security-ffa1d5`, synchronised with `main` including SEC-01-HF (`2f4e674`, PR #192). The
Lohn session fix is untouched: `git diff origin/main -- lib/lohn` is empty. Nothing merged, deployed or changed in
production. No production system was contacted.

## 1. Production findings and mitigation

| Priority | Finding | Mitigation |
|---|---|---|
| **1** | V1 (Lohn cookie user id), owned by SEC-01-HF | Ship SEC-01-HF first |
| **2** | `next` 16.2.11: Server Action denial of service (GHSA-p3m5-59mp-jv5r). The app exposes Server Actions to anonymous visitors (`/start`, recovery), so the precondition is met. The advisory names no workaround | Deploy this branch soon. A per-address nginx `limit_req` on POST only reduces it |
| 3 | `/_next/image` is exposed and runs the vulnerable image libraries (GHSA-2xp9-vwfh-vxw4, GHSA-2464-fhr4-w9xw, GHSA-7qx7-33qx-rqx2) | Not urgent on its own, see below. Fixed by this branch. Optional until then: `location = /_next/image { return 404; }` (the logo disappears until the deploy) |

On priority 3: with no `remotePatterns`, the optimiser fetches only this application's own paths, and it sends no
cookies (`next/dist/server/image-optimizer.js`, `fetchInternalImage`). All route handlers require a session or a
secret, and the public files are the app's own. No way was found for an outsider to feed it their own bytes. This is
from reading the code; no exploit was attempted.

The other direct path into the image library is the staff-triggered Zvoove export (`sharp` on applicant files). On
`main` it passes the bytes to `sharp` before checking the format, so an applicant file of another format (SVG, HEIF,
TIFF) reaches that decoder. This branch checks the signature first.

## 2. V2: advisories

Before: 9 in production dependencies, 23 in total. After: `npm audit` reports 0.

| Package | From → to | Reachable in this application |
|---|---|---|
| `next` | 16.2.11 → 16.4.6 | Server Action DoS: **yes**. Image optimiser: exposed, no attacker input found. `next/og`, `use cache`/Cache Components, Edge runtime, `remotePatterns`, Pages Router, root catch-all: not used. Windows RCE: Linux host. Response injection (GHSA-pc58): no route handler found that forwards an upstream response |
| `sharp` | 0.34.5 → 0.35.6 | **Yes**, staff-triggered export of applicant files (libvips 8.18.8, libheif 1.23.7, librsvg 2.63.4) |
| `zod` | 4.4.3 → 4.6.7 | Needs an unbounded array from outside. Not traced per schema |
| `postcss`, `nanoid` 3, `source-map-js`, `brace-expansion` | patched via lock file | Build tooling or fixed inputs; no applicant input |
| `uuid` under `exceljs` | 8.3.2 → 11.1.1 (npm `overrides`) | No: `exceljs` calls only `v4`, the flaw is in v3/v5/v6 |
| `vitest`, `vite`, `undici`, ESLint chain | patched | Development only |

`npm audit fix --force` was not used (it proposed downgrading `exceljs` to 3.4.0).

`images.unoptimized: true` switches the optimiser off. The only `next/image` source is the 130 KB logo.

## 3. V3: uploads and ZIP

| Area | Change |
|---|---|
| Content | Confirming an upload or replacement now reads the stored object and checks signature, structure and image dimensions (`lib/uploads/file-content.ts`). A refused file stays unconfirmed |
| Limits | Existing size limit (9 MB default, 10 MB hard cap) unchanged. New: **50 megapixels** (lowered from 120 after measuring, see below), 30,000 px per edge; the same pixel limit bounds `sharp` |
| Names | Sanitised when stored, and again when written to a ZIP or sent to zvoove, so older rows are covered (`lib/uploads/safe-filename.ts`) |
| ZIP | One path component per document; applicant folder names cleaned and bounded; collisions detected ignoring case and Unicode form |
| Overwrite | Local Storage refuses a second PUT to a used signed URL, with and without `x-upsert` (tested) |

The application reads no ZIP file from outside, so archive safety concerns only the downloads it creates.

### Behaviour changes

- A renamed file (for example a PNG called `.jpg`, or a HEIC called `.jpg`) is refused; it was accepted before.
- A PDF without `%%EOF`, or with anything but blank bytes before `%PDF-` (for example a printer job header), is refused.
- Stored names can differ from the chosen name when it held reserved characters or a wrong extension.

### Not covered

- **Files uploaded before this change were never checked.** Office and Lohn still open them. Recommended: a read-only
  scan of the bucket with the same check, before or right after deployment (needs approval).
- No malware scan. A well-formed PDF with scripts or attachments, or a file that is valid as two formats, passes.
- Picture data is not decoded at upload; a correct structure with corrupt pixels passes.
- PDF decompression bombs are not bounded in the staff-triggered `pdf-lib` merge.
- A batch export is built in memory with no limit on total size.
- No rate limit on upload preparation; refused and abandoned objects stay in Storage.
- Production Storage may run another version than the local one. Check the overwrite refusal there with a synthetic
  applicant (needs approval).

### Existing documents and ZIP safety

Download URLs and Office/Lohn views read stored rows and objects as before; nothing in the confirm path touches
already-confirmed files, and the ZIP and Zvoove paths sanitise names at write time, so old rows with odd names still
export. Verified by the document browser specs (Office download and review) and `tests/unit/office/export-zip-safety.test.ts`:
hostile names produce one safe entry each, none dropped, every entry unique ignoring case (13 documents in, 13 out).

### Image limit and memory (4 GB server)

A flat 120 MP picture is under 1 MB, so the file-size cap does not bound decoding; the pixel limit does. Measured
(sharp 0.35.6, the export's own pipeline, peak process memory):

| Image | one at a time | four at once |
|---|---|---|
| 120 MP JPEG | 151 MB | 370 MB |
| 120 MP PNG | 260 MB | 713 MB |
| 120 MP interlaced PNG (worst case) | 595 MB | 1,647 MB |
| 50 MP interlaced PNG, Linux, four at once | | 825 to 950 MB (Debian 11 and 12, arm64 and x64) |

120 MP was too generous: one hostile PNG cost ~0.6 GB and a few at once could exhaust a 4 GB host that also runs
the database and the application. The limit is now 50 MP. It still covers an A4 scan at 600 dpi (35 MP) and a 48 MP
phone photo; with the 9 MB cap, real photographs are far below it. Concurrency: image processing is sequential inside
one export; only separate exports (staff action and the timer) can overlap. That bounds realistic peak to one to two
images, about 250 to 500 MB in the worst accepted case. Not added: a global image-processing semaphore (residual risk).

### Legitimate files

`tests/unit/uploads/file-content-real-files.test.ts` runs the check over files as real writers produce them: baseline,
progressive, mozjpeg, greyscale and CMYK JPEG; EXIF orientation and ICC; JPEG with a second picture appended (phone
depth map); interlaced, palette, alpha, greyscale and 16-bit PNG; PDFs from pdf-lib, macOS Quartz (`sips`,
`cupsfilter`), incremental updates, CRLF and NUL padding after `%%EOF`, BOM or blank lines before the header, PDF 1.3.
All accepted. Only a print-job header before `%PDF-` is refused. Not tested: files from physical scanners and phones
(none available); the rules follow the formats' specifications.

### German messages

Three rejection texts (content type, damaged, too many pixels), each says what is wrong and how to fix it (save or
photograph the document again, reduce the picture). A browser test uploads a disguised file and checks the text, that
nothing is listed, and that a real file can be uploaded afterwards.

## 4. Verification (local, macOS, isolated Supabase)

| Check | Result |
|---|---|
| `npm ci`, `npm audit` | clean install, 0 vulnerabilities |
| `tsc --noEmit`; lint | passed; 0 errors, 2 warnings (one new rule hint in `admin-branch-channel.ts` from the ESLint upgrade, one existing unused import) |
| Unit and component tests | 6155 passed (366 files) |
| Integration, parallel | 3069 passed, 21 failed in 10 files, 5 skipped |
| Those 10 files, serial, fresh database | 227 passed. The shared database makes the parallel run unreliable; the full suite was not rerun serially |
| Browser suite on a production build, one worker | 562 passed, 4 failed: `recovery.spec.ts` reads the mailbox port from `config.toml` (54324), which another session's process held |
| `recovery.spec.ts` rerun against the isolated mailbox | 22 passed (port changed for the run only, then restored) |
| Running build | `/_next/image` 404; logo served directly; start page renders without console errors |

Final synchronised commit, local: `tsc` clean, lint 0 errors / 2 warnings, 6155 unit and component tests, audit 0,
upload integration test 6 of 6, document browser specs (`documents`, `office-document-review`, `document-sides`) 48 of 48.
Linux: `npm ci`, the sharp smoke test and 1,120 upload/export unit tests pass in Debian 12 (glibc 2.36, arm64); the
sharp smoke test passes on Debian 11 (glibc 2.31) and 12, arm64 and x64.

Not verified: real zvoove calls (mocked), real e-mail, the production host's glibc and Node.

## 5. Deployment notes (not performed; full plan in `deployment-plan.md`, scan in `scan-plan.md`)

No migration, no configuration or timer change. `npm ci` and a build are required (new native `sharp` binaries for the
server's platform); `sharp` 0.35 needs glibc 2.28 or later on Linux: not checked on the server. Rollback is the previous
build.
