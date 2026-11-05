# Informationen anfordern (Informationsanfragen)

Office asks an applicant a question, the applicant answers through a personal
link without logging in, Office reads the answer and resolves the request by
hand.

## Flow

1. Office clicks **Informationen anfordern** on the applicant (Prüfstatus card
   or the **Informationsanfragen** section) and writes a message (1 to 2000
   characters).
2. One database transaction stores the request, claims a delivery attempt and,
   when the Prüfstatus is `new` or `supplied`, performs the existing transition
   to `missing_info_requested` (the message becomes the Rückfragegrund). Any
   other Prüfstatus (`missing_info_requested`, `export_ready`, `exported`) is
   left unchanged.
3. The application emails the message and a link `/rueckfrage/<token>` to the
   applicant's email address (`applicants.email`) through Resend, using
   `NEXT_PUBLIC_APP_URL` and `RECOVERY_EMAIL_FROM` like every other email.
4. The applicant opens the link (no login). The page shows the Office message
   and a text area (1 to 5000 characters). Opening the link only reads.
5. The answer is stored once with its timestamp. A second submit (double click,
   retry, second tab) changes nothing and reports "already answered".
6. Office sees request, answer and status in the detail page and, until the
   request is resolved, as **Antwort auf Informationsanfrage** in Aktualisierung.
7. Office reviews the answer and marks the request **Als erledigt markieren**.

## Status

Derived, never stored: `awaiting` (no answer), `answered` (answered, Office has
not reviewed), `resolved` (Office resolved). An answer never resolves a request
and never changes the Prüfstatus. Resolving requires an answer. History is kept:
an applicant can have any number of requests.

Delivery status is separate: `pending` (an attempt is in flight), `sent` (the
provider accepted the email; this does not prove inbox delivery), `failed`
(confirmed not sent), `unknown` (the email may exist, for example a timeout, a
provider 5xx, or a claim that was never finalized for more than 10 minutes).
Only a finalize call after a confirmed provider acceptance records `sent`.

## Data

- `applicant_information_requests`: message, recipient snapshot, SHA-256 hash of
  the token (the raw token only exists in the email), expiry (14 days), delivery
  summary, answer and `answered_at`, `resolved_at` / `resolved_by`.
- `applicant_information_request_deliveries`: one row per email attempt.
- RLS enabled, no policy, no grant to any API role. Every read and write is a
  `SECURITY DEFINER` function executable by `service_role` only; Office
  functions take the Office user and branch from the verified session and answer
  `P0002` for anything outside that branch. The token hash is never returned.

## Reliability

- A request key per opened dialog (kept across failed submits) makes a repeated
  submit one request and one email.
- Resend gets an idempotency key derived from the delivery id.
- **E-Mail erneut senden** is possible only while the request is unanswered and
  the delivery is `failed` or `unknown`. It issues a new token; links from
  earlier attempts stop working. A confirmed failure closes the link at once.
- If the provider accepts the email but recording that fails, the request stays
  `pending`, is shown as `unknown` after 10 minutes, and is never shown as sent.
- Nothing logs tokens, hashes, messages, answers or addresses; only fixed
  operation names and error codes.

## Aktualisierungen

`office_get_document_update_queue` gained a column `information_responses`
(answered, unresolved requests). Such an applicant is listed (once, with any
document rows) and counts as needing review. The document Nachreichung part of
the function is unchanged. Aktualisierung has no unread flag; "processed" for an
answer means the request is resolved.

## Operations

Forward-only migration `20261106090000_applicant_information_requests.sql`,
applied manually on production. It drops and recreates
`office_get_document_update_queue` (new return column); run it in a
maintenance-free moment, the swap is a single transaction.
