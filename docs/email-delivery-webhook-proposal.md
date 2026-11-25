# Proposal: Resend delivery status webhook (not implemented)

Status: proposal only. No branch, migration, public endpoint or webhook subscription exists. Needs explicit approval before any of it.

## Goal
Show Office a truthful delivery state per email and surface permanent failures, without storing content or links. Today the app only knows "the provider accepted it".

## States
`queued` (app decided to send) -> `sent_to_provider` -> `accepted` (provider returned a message id) -> `delivered` (recipient's mail server accepted) | `delayed` | `bounced` | `complained` | `suppressed` | `failed`. `delivered` means the receiving server accepted the message. It is not evidence of inbox placement. Open and click events are not required and not subscribed.

## Design points
- **Signed verification:** verify the signature headers (Svix scheme used by Resend) against the raw request body with the webhook signing secret, reject stale timestamps, constant-time compare; unsigned or invalid requests get 401 and no processing. The secret lives only in the server environment.
- **Deduplication:** store the webhook event id (unique); a repeated delivery is acknowledged and ignored.
- **Out-of-order events:** keep an event rank per message (accepted < delayed < delivered < bounced/complained) plus provider timestamps; never move a terminal state backwards; late `delivered` after `bounced` is recorded but does not override.
- **Correlation:** by Resend message id, which the app already receives and, for several flows, already persists. A new table keyed by message id would also hold email type, template version and the app correlation id (both already set as provider tag and log field).
- **Data minimization and retention:** store message id, email type, template version, state, timestamps, sanitized bounce category. No recipient address copy beyond what the owning record already has, no subject, body, link or token. Retention proposal: 90 days for events, state kept as long as the owning record.
- **Office view:** a status chip and a "Zustellung fehlgeschlagen" list on the existing applicant detail and invitation/reminder views, with the sanitized reason (invalid address, mailbox full, blocked), scoped by existing branch rules.
- **Permanent failures:** shown to Office as an action item (correct the address, contact the applicant by another channel). Mandatory communications are never silently suppressed: a bounced address is flagged, not hidden.
- **Retries and policy:** the webhook never triggers a send. Existing reminder schedules, eligibility, idempotency and the claim/finalize state machines stay as they are. Any automatic resend after a bounce, or a suppression list that skips sending, is a business-rule change needing separate approval.
- **Endpoint:** a dedicated route with no session, rate limited, body size capped, logging limited to event type and message id.

## Needs from the owner
Approval to add a migration and a public route, the signing secret, retention decision, and Office UI wording.
