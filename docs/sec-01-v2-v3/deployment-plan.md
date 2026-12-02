# SEC-01 V2/V3: proposed deployment plan (not executed, needs approval at each step)

## Order

1. **SEC-01-HF first, on its own** (PR #192, `2f4e674`), following `docs/sec-01-hf/rollout.md`. This branch does not
   change Lohn. Do not start step 2 until HF is live and observed.
2. This PR, only after HF.

## Before deployment (read-only, no approval beyond the usual)

- Run `scripts/sec-01-v3/linux-compat-check.sh --host` on the server: glibc >= 2.28, glibc (not musl), Node version, sharp
  smoke test in a temp directory. Stop if it fails.
- Confirm free memory (`free -m`) and that the build can run beside the live application. Otherwise build off peak.
- Take a note of the current build directory for rollback.

## Deployment (no migration, no configuration, no timer change)

1. Merge PR (after CI is green on the merge commit and approval).
2. On the server: fetch, `npm ci`, `next build` into a new build directory, as for earlier releases (`npm ci` fetches
   the Linux sharp binaries).
3. Restart the application process the usual way. Timers are not touched.
4. Smoke checks, read only: start page and `/` render; `/_next/image` answers 404 and the logo shows; an Office user opens an
   applicant and downloads a document; one single and one batch ZIP export of a test applicant open correctly; log shows no
   new errors for ten minutes.
5. Applicant upload check with a real small PDF and PNG by an Office colleague on a synthetic applicant **only if approved**
   (not authorised now).

## Rollback

Previous build directory and the previous `node_modules` (or `npm ci` of the old lockfile). No database change to undo.
Refused uploads leave no applicant data behind: the row is released and the applicant sees a message.

## After deployment

- Owner decides about the stored-file scan (`docs/sec-01-v2-v3/scan-plan.md`); dry run first.
- Optional nginx rule for `/_next/image` is unnecessary once the new build runs (optimiser disabled).

## Watch for after release

- Applicants reporting "Der Inhalt der Datei passt nicht zum Dateityp" or "beschädigt": count by cause. A rise from
  one scanner model would mean its PDFs need an exception (header or `%%EOF` rules).
- Memory during Zvoove exports (`ps`, peak RSS).
