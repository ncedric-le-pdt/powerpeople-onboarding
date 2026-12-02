# SEC-01 V2 (dependencies) and V3 (uploads and ZIP), 2026-12-01

Branch `PP.Cedric/sec-01-v2-v3-security-ffa1d5`, based on `main` = `dd4ac97`. Nothing merged, deployed or changed in
production. No production system was contacted. SEC-01-HF (`PP.Cedric/sec-01-hf-lohn-session`) changes
`lib/lohn/session.ts` and its own tests and docs; no file is changed by both branches.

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
| Limits | Existing size limit (9 MB default, 10 MB hard cap) unchanged. New: 120 megapixels, 30,000 px per edge; the same pixel limit bounds `sharp` |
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

## 4. Verification (local, macOS, isolated Supabase)

| Check | Result |
|---|---|
| `npm ci`, `npm audit` | clean install, 0 vulnerabilities |
| `tsc --noEmit`; lint | passed; 0 errors, 2 warnings (one new rule hint in `admin-branch-channel.ts` from the ESLint upgrade, one existing unused import) |
| Unit and component tests | 6114 passed |
| Integration, parallel | 3069 passed, 21 failed in 10 files, 5 skipped |
| Those 10 files, serial, fresh database | 227 passed. The shared database makes the parallel run unreliable; the full suite was not rerun serially |
| Browser suite on a production build, one worker | 562 passed, 4 failed: `recovery.spec.ts` reads the mailbox port from `config.toml` (54324), which another session's process held |
| `recovery.spec.ts` rerun against the isolated mailbox | 22 passed (port changed for the run only, then restored) |
| Running build | `/_next/image` 404; logo served directly; start page renders without console errors |

Not verified: Linux build and `sharp` binaries (CI covers this), real zvoove calls (mocked), real e-mail.

## 5. Deployment notes (not performed)

No migration, no configuration or timer change. `npm ci` and a build are required (new native `sharp` binaries for the
server's platform); `sharp` 0.35 needs glibc 2.28 or later on Linux: not checked on the server. Rollback is the previous
build.
